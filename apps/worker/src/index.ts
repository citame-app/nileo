import { DurableObject } from "cloudflare:workers";
import { fiscalPlatform } from "../../api/src/modules/fiscal/context";
import { headSeq } from "../../api/src/modules/sync/pull";
import { type Bindings, centres, settings } from "./centres";
import { createWorkerDb } from "./database";
import { activateFiscalJournal, fiscalBindings, fiscalJobs } from "./fiscal";
import { activateGeneration, assertGeneration } from "./generation";
import {
  installInvariants,
  validateCommit,
  setTransactionSetting,
  flushConstraints,
} from "./invariants";
import { createSalonJobs } from "./jobs";
import { operatorRequest } from "./operator";
import { initializeSalon } from "./salon";
import { installSchema } from "./schema";
import { installState, purgeExpired } from "./state";
import { openTransferGuard } from "./transfer";
export { default } from "./edge";

type Runtime = Awaited<ReturnType<typeof initializeSalon>> & {
  jobs: ReturnType<typeof createSalonJobs>;
};
const unavailable = () =>
  new Response(null, {
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": "30" },
  });

export class Salon extends DurableObject<Bindings> {
  readonly #centre;
  readonly #values;
  readonly #transferLocked;
  #runtime?: Runtime;
  #requests = 0;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    const selected = centres(env.NILEO_CENTRES).find(({ id }) =>
      env.SALONS.idFromName(id).equals(ctx.id),
    );
    if (!selected) throw new Error("Centre unavailable");
    this.#centre = selected;
    this.#values = settings(env, selected);
    const { storage } = ctx;
    this.#transferLocked = storage.transactionSync(() => {
      installSchema(storage.sql);
      installState(storage.sql);
      const locked = openTransferGuard(storage.sql);
      if (selected.mode === "active" && !locked()) installInvariants(storage.sql);
      return locked;
    });
  }

  async #open() {
    const { storage } = this.ctx;
    const fiscal = fiscalJobs();
    assertGeneration(storage.sql, this.#centre.generation);
    const db = createWorkerDb<typeof storage.sql>(storage, validateCommit, {
      setTransactionSetting,
      flushConstraints,
    });
    const salon = await initializeSalon(this.ctx, this.#centre, this.#values, db, this.env);
    if (fiscal.localSigning) await activateFiscalJournal({ db, storage }, this.#centre.generation);
    const jobs = createSalonJobs({
      storage,
      db,
      fiscal,
      chainLocal: salon.chainLocal,
      config: salon.config,
      providers: salon.providers,
      delivery: salon.delivery,
    });
    await jobs.schedule();
    storage.transactionSync(() => activateGeneration(storage.sql, this.#centre.generation));
    return { ...salon, jobs };
  }

  async #ready() {
    return (
      this.#runtime ??
      this.ctx.blockConcurrencyWhile(async () => {
        try {
          return (this.#runtime ??= await this.#open());
        } catch (error) {
          console.error("Salon initialization failed", {
            centre: this.#centre.id,
            error: error instanceof Error ? error.name : "unknown",
          });
          return undefined;
        }
      })
    );
  }

  override async fetch(request: Request) {
    const { storage } = this.ctx;
    if (new URL(request.url).origin !== this.#centre.origin)
      return new Response(null, { status: 404 });
    if (this.#centre.mode === "maintenance")
      return operatorRequest(storage, request, this.#centre, this.#values.TRANSFER_TOKEN);
    if (this.#transferLocked()) return unavailable();
    return fiscalPlatform.run(fiscalBindings(this.env, this.#centre, this.#values), async () => {
      const runtime = await this.#ready();
      if (!runtime) return unavailable();
      const { app, jobs } = runtime;
      if (this.#requests++ % 128 === 0) purgeExpired(storage.sql);
      const write =
        !["GET", "HEAD", "OPTIONS"].includes(request.method) ||
        new URL(request.url).pathname.startsWith("/api/auth/");
      if (write) await jobs.beforeWrite();
      try {
        return await app.fetch(request);
      } finally {
        if (write) {
          // beforeWrite armed recovery. A rearm failure cannot undo an already committed sale.
          try {
            await jobs.schedule();
          } catch {
            console.error("Could not reschedule salon jobs", { centre: this.#centre.id });
          }
        }
      }
    });
  }

  override async alarm() {
    const { sql } = this.ctx.storage;
    if (this.#centre.mode !== "active" || this.#transferLocked()) return;
    return fiscalPlatform.run(fiscalBindings(this.env, this.#centre, this.#values), async () => {
      const runtime = await this.#ready();
      if (!runtime) throw new Error("Salon unavailable");
      const { jobs, hub, db } = runtime;
      purgeExpired(sql);
      await jobs.alarm();
      await hub.publish(await headSeq(db));
    });
  }

  override webSocketError(socket: WebSocket) {
    if (socket.readyState < WebSocket.CLOSING) socket.close(1011, "Reconnect");
  }

  override webSocketMessage(socket: WebSocket) {
    socket.close(1008, "Read-only sync stream");
  }
}
