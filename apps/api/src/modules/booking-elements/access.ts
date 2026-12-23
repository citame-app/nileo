import {
  bookingAccessUpdateSchema,
  type BookingAccessUpdate,
  type BookingAccessView,
} from "@sob/contracts";
import { bookingAccessSettings as table } from "@sob/db";
import { eq } from "drizzle-orm";
import type { AppDeps } from "../../app";
import { bookingOrigins } from "../../config";
import { DomainError } from "../../errors";
import { openText, sealText } from "../../outbound";

type Deps = Pick<AppDeps, "db" | "config">;
const purpose = (revision: number) => ({ salt: "nileo.booking-access.v1", info: String(revision) });
const invalid = () => new DomainError("validation_error", "Invalid booking access settings");
const conflict = () => new DomainError("version_conflict", "Booking access settings changed");

function resolve(deps: Deps, settings: BookingAccessUpdate) {
  const { revision, enabled, siteKey, secret, origins } = settings;
  const view: BookingAccessView = {
    serverOrigins: deps.config.bookingOrigins,
    revision,
    enabled,
    siteKey,
    hasSecret: Boolean(secret),
    origins: origins ?? deps.config.bookingOrigins,
    fromEnvironment: origins === null,
  };
  return { view, secret };
}

export async function readAccess(deps: Deps) {
  const [row] = await deps.db.select().from(table).where(eq(table.id, 1));
  if (!row) return resolve(deps, { revision: 0, enabled: false, siteKey: "", origins: null });
  try {
    const data = bookingAccessUpdateSchema.parse(
      JSON.parse(openText(deps.config.auth.secret, purpose(row.revision), row.ciphertext)),
    );
    if (data.revision !== row.revision || (data.enabled && (!data.siteKey || !data.secret)))
      throw invalid();
    return resolve(deps, data);
  } catch {
    throw new DomainError("busy", "Booking access configuration unavailable");
  }
}

export async function saveAccess(deps: Deps, input: BookingAccessUpdate, actor: string) {
  const current = await readAccess(deps);
  if (current.view.revision !== input.revision) throw conflict();
  let origins: string[] | null;
  try {
    origins = input.origins === null ? null : bookingOrigins(input.origins.join(","), true);
  } catch {
    throw invalid();
  }
  const secret =
    input.secret ?? (input.siteKey === current.view.siteKey ? current.secret : undefined);
  if (Boolean(input.siteKey) !== Boolean(secret) || (input.enabled && !secret)) throw invalid();
  const revision = input.revision + 1;
  const settings = { ...input, origins, secret, revision };
  const values = {
    revision,
    updatedBy: actor,
    ciphertext: sealText(deps.config.auth.secret, purpose(revision), JSON.stringify(settings)),
  };
  const [saved] =
    input.revision === 0
      ? await deps.db.insert(table).values(values).onConflictDoNothing().returning()
      : await deps.db
          .update(table)
          .set(values)
          .where(eq(table.revision, input.revision))
          .returning();
  if (!saved) throw conflict();
  return resolve(deps, settings).view;
}

export type Access = Awaited<ReturnType<typeof readAccess>>;
export async function checkChallenge(
  deps: AppDeps,
  access: Access,
  origin: string,
  token?: string,
) {
  if (!access.view.enabled) return;
  const denied = () => new DomainError("forbidden", "Booking challenge required");
  if (!token || !access.secret) throw denied();
  let result: unknown;
  try {
    const response = await (deps.turnstileFetch ?? fetch)(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: new URLSearchParams({ secret: access.secret, response: token }),
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      },
    );
    if (!response.ok) throw denied();
    result = await response.json();
  } catch {
    throw new DomainError("busy", "Booking challenge unavailable");
  }
  if (
    !result ||
    typeof result !== "object" ||
    !("success" in result) ||
    result.success !== true ||
    !("hostname" in result) ||
    result.hostname !== new URL(origin).hostname ||
    !("action" in result) ||
    result.action !== "nileo_booking"
  )
    throw denied();
}
