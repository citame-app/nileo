import { registerCsvStream } from "../../api/src/csv";
import { csvStream } from "./csv";
import { salonSettings, type Database } from "@sob/db";
import { createApp } from "../../api/src/app";
import { bootstrapOwner, ownerFromEnv } from "../../api/src/auth/accounts";
import { createAuth } from "../../api/src/auth/auth";
import { ensureOAuthSeeds } from "../../api/src/oauth/clients";
import { DomainError } from "../../api/src/errors";
import type { WhatsAppWrites } from "../../api/src/notifications/whatsapp/service";
import { createProviders } from "../../api/src/notifications/providers";
import { createLogger } from "../../api/src/observability/logger";
import { appConfig, centres, type Bindings, type Centre } from "./centres";
import type { Fetch } from "../../api/src/outbound";
import { salonHub } from "./hub";
import { sqliteState } from "./state";

function serializeWhatsAppWrites(): WhatsAppWrites {
  let pending: Promise<void> | undefined;
  return async (kind, write) => {
    if (kind === "sender" && pending)
      throw new DomainError("invalid_state", "Ya hay una conexión en curso.");
    while (pending) await pending;
    const lock = Promise.withResolvers<void>();
    pending = lock.promise;
    try {
      return await write();
    } finally {
      pending = undefined;
      lock.resolve();
    }
  };
}

// Keep the signed integration request intact. Only the configured peer's
// chain endpoints can use a DO stub. External centres still go through DNS.
function chainTransport(env: Bindings, self: Centre) {
  const peers = new Map(centres(env.NILEO_CENTRES).map((item) => [item.origin, item]));
  return (origin: string): Fetch | undefined => {
    const peer = peers.get(origin);
    if (!peer) return;
    return async (url, init) => {
      const target = new URL(url);
      if (
        peer.mode !== "active" ||
        peer.id === self.id ||
        target.origin !== peer.origin ||
        !target.pathname.startsWith("/api/integrations/v1/chain/")
      )
        return new Response(null, { status: 503 });
      target.pathname = target.pathname.slice(4);
      return env.SALONS.get(env.SALONS.idFromName(peer.id)).fetch(new Request(target, init));
    };
  };
}

export async function initializeSalon(
  ctx: DurableObjectState,
  centre: Centre,
  values: Record<string, string>,
  db: Database,
  env: Bindings,
) {
  const config = appConfig(centre, values);
  registerCsvStream(db, csvStream(ctx.storage.sql));
  const providers = createProviders(config.notifications);
  const hub = salonHub(ctx, centre.generation);
  const deps = {
    db,
    config,
    whatsappWrites: serializeWhatsAppWrites(),
    chainLocal: chainTransport(env, centre),
    valkey: { state: sqliteState(ctx.storage.sql), hub },
    emailProvider: providers.email,
    logger: createLogger({ write: (line) => console.log(line) }),
  };
  await ensureOAuthSeeds(db, config);
  const auth = createAuth(deps);
  await auth.$context;
  const { sql } = ctx.storage;
  if (!sql.exec("SELECT 1 FROM user WHERE role = 'owner' LIMIT 1").toArray().length) {
    if (sql.exec("SELECT 1 FROM user LIMIT 1").toArray().length)
      throw new Error("Cannot provision an existing centre without an owner");
    const owner = ownerFromEnv(values);
    const timezone = values.SALON_TIMEZONE ?? "Europe/Madrid";
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    await db.transaction(async (tx) => {
      await tx
        .insert(salonSettings)
        .values({ id: 1, name: values.SALON_NAME ?? "Nileo", timezone })
        .onConflictDoNothing();
      await bootstrapOwner({ db: tx, auth }, owner);
    });
  }
  const app = createApp(deps, auth);
  await app.ready();
  return { app, hub, providers, config, db, chainLocal: deps.chainLocal };
}
