import { createHmac, hkdfSync, pbkdf2Sync, randomBytes, randomInt } from "node:crypto";
import {
  DESK_IDLE_DEFAULT_MINUTES,
  DESK_PIN_ITERATIONS,
  type DeskOperators,
  type DeskSettings,
  type DeskTeam,
  permissionsFor,
  type StaffPermissions,
} from "@sob/contracts";
import { type Database, deskPin, deskSettings, staffPortrait, staffProfile, user } from "@sob/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { authorizeStaffAdmin, requireRole } from "../../auth/policy";
import { loadPrincipal, type Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { openText, sealText } from "../../outbound";
import type { Tx } from "../../tx";

type Db = Database | Tx;

/** PBKDF2-SHA256 of a PIN; the desktop app checks it the same way when offline. */
export function pinVerifier(pin: string, salt: string, iterations = DESK_PIN_ITERATIONS) {
  return pbkdf2Sync(pin, Buffer.from(salt, "base64"), iterations, 32, "sha256").toString("base64");
}

export async function readDeskSettings(db: Db): Promise<DeskSettings> {
  const [row] = await db.select().from(deskSettings);
  return {
    enabled: row?.enabled ?? false,
    idleMinutes: row?.idleMinutes ?? DESK_IDLE_DEFAULT_MINUTES,
  };
}

/** Owner only: front-desk mode and how long the app waits before locking. */
export async function saveDeskSettings(
  db: Database,
  secret: string,
  input: DeskSettings,
  principal: Principal,
) {
  requireRole(principal, "owner");
  await db.transaction(async (tx) => {
    await tx
      .insert(deskSettings)
      .values({ id: true, ...input })
      .onConflictDoUpdate({
        target: deskSettings.id,
        set: { ...input, updatedAt: new Date() },
      });
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "desk.settings",
      entity: "desk_settings",
      metadata: input,
    });
  });
  return deskTeam(db, secret, principal);
}

async function members(db: Db) {
  return db
    .select({
      staffId: staffProfile.id,
      displayName: staffProfile.displayName,
      userId: staffProfile.userId,
      role: user.role,
      accessPreset: staffProfile.accessPreset,
      portraitVersion: staffPortrait.version,
      salt: deskPin.salt,
      hash: deskPin.hash,
      iterations: deskPin.iterations,
    })
    .from(staffProfile)
    .leftJoin(user, eq(user.id, staffProfile.userId))
    .leftJoin(deskPin, eq(deskPin.staffId, staffProfile.id))
    .leftJoin(
      staffPortrait,
      and(eq(staffPortrait.staffId, staffProfile.id), eq(staffPortrait.published, true)),
    )
    .where(and(eq(staffProfile.active, true), isNull(staffProfile.deletedAt)))
    .orderBy(asc(staffProfile.displayName), asc(staffProfile.id));
}

const withAccount = (role: string | null) => role === "owner" || role === "staff";

export async function deskTeam(
  db: Database,
  secret: string,
  principal: Principal,
): Promise<DeskTeam> {
  authorizeStaffAdmin(principal);
  await ensureDeskPins(db, secret);
  const rows = await members(db);
  return {
    ...(await readDeskSettings(db)),
    members: rows.map((row) => ({
      staffId: row.staffId,
      displayName: row.displayName,
      hasAccount: withAccount(row.role),
      hasPin: row.hash !== null,
    })),
  };
}

const PIN_PURPOSE = { salt: "sob.desk-pin", info: "pin" };
const lookupKey = (secret: string) =>
  Buffer.from(hkdfSync("sha256", secret, "sob.desk-pin", "lookup", 32));
const pinLookup = (secret: string, pin: string) =>
  createHmac("sha256", lookupKey(secret)).update(pin).digest("base64");

/** Easy to guess from the keypad; never handed out at random. */
const OBVIOUS = new Set(["0000", "1234", "4321", "1212", "2580", "0852", "1004", "2000"]);
const obvious = (pin: string) => OBVIOUS.has(pin) || /^(\d)\1{3}$/.test(pin);

function pinRow(secret: string, pin: string) {
  const salt = randomBytes(16).toString("base64");
  return {
    sealed: sealText(secret, PIN_PURPOSE, pin),
    lookup: pinLookup(secret, pin),
    salt,
    hash: pinVerifier(pin, salt),
    iterations: DESK_PIN_ITERATIONS,
    updatedAt: new Date(),
  };
}

async function lockPins(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('sob.desk-pin', 0))`);
}

async function randomFreePin(tx: Tx, secret: string) {
  const taken = new Set(
    (await tx.select({ lookup: deskPin.lookup }).from(deskPin)).map((r) => r.lookup),
  );
  for (let attempt = 0; attempt < 200; attempt++) {
    const pin = String(randomInt(0, 10_000)).padStart(4, "0");
    if (!obvious(pin) && !taken.has(pinLookup(secret, pin))) return pin;
  }
  throw new DomainError("invalid_state", "No free PIN is left");
}

/** Everyone on the team gets a PIN of their own as soon as they exist. */
export async function ensureDeskPins(db: Database, secret: string) {
  const missing = await db
    .select({ id: staffProfile.id })
    .from(staffProfile)
    .leftJoin(deskPin, eq(deskPin.staffId, staffProfile.id))
    .where(
      and(isNull(deskPin.staffId), eq(staffProfile.active, true), isNull(staffProfile.deletedAt)),
    );
  if (!missing.length) return;
  await db.transaction(async (tx) => {
    await lockPins(tx);
    for (const { id } of missing) {
      const pin = await randomFreePin(tx, secret);
      await tx
        .insert(deskPin)
        .values({ staffId: id, ...pinRow(secret, pin) })
        .onConflictDoNothing();
    }
  });
}

async function requireMember(tx: Tx, staffId: string, principal: Principal) {
  const [row] = await tx
    .select({ role: user.role })
    .from(staffProfile)
    .leftJoin(user, eq(user.id, staffProfile.userId))
    .where(
      and(
        eq(staffProfile.id, staffId),
        eq(staffProfile.active, true),
        isNull(staffProfile.deletedAt),
      ),
    );
  if (!row) throw new DomainError("not_found", "Staff member not found");
  if (row.role === "owner" && principal.role !== "owner")
    throw new DomainError("forbidden", "Only the owner can see or change the owner's PIN");
}

/** Changes a professional's PIN to `pin`, or to a new random one. The PIN must be free. */
export async function setDeskPin(
  db: Database,
  secret: string,
  staffId: string,
  pin: string | undefined,
  principal: Principal,
) {
  authorizeStaffAdmin(principal);
  await db.transaction(async (tx) => {
    await requireMember(tx, staffId, principal);
    await lockPins(tx);
    const next = pin ?? (await randomFreePin(tx, secret));
    const [holder] = await tx
      .select({ staffId: deskPin.staffId })
      .from(deskPin)
      .where(eq(deskPin.lookup, pinLookup(secret, next)));
    if (holder && holder.staffId !== staffId)
      throw new DomainError("validation_error", "Another person already uses this PIN");
    const values = pinRow(secret, next);
    await tx
      .insert(deskPin)
      .values({ staffId, ...values })
      .onConflictDoUpdate({ target: deskPin.staffId, set: values });
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "desk.pin_set",
      entity: "staff",
      entityId: staffId,
      metadata: { chosen: pin !== undefined },
    });
  });
  return deskTeam(db, secret, principal);
}

/**
 * Web front desk: who typed this PIN, when they may act from this session. The browser never
 * receives the verifiers; guessing is limited per account by the route.
 */
export async function unlockDesk(db: Database, secret: string, session: Principal, pin: string) {
  requireRole(session, "owner", "staff");
  const [row] = await db
    .select({ staffId: deskPin.staffId, displayName: staffProfile.displayName })
    .from(deskPin)
    .innerJoin(staffProfile, eq(staffProfile.id, deskPin.staffId))
    .where(eq(deskPin.lookup, pinLookup(secret, pin)));
  if (!row || !(await resolveOperator(db, session, row.staffId)))
    throw new DomainError("validation_error", "Wrong PIN");
  return row;
}

/** Reads a PIN out so a manager can hand it over. Recorded in the audit log. */
export async function revealDeskPin(
  db: Database,
  secret: string,
  staffId: string,
  principal: Principal,
) {
  authorizeStaffAdmin(principal);
  return db.transaction(async (tx) => {
    await requireMember(tx, staffId, principal);
    const [row] = await tx.select().from(deskPin).where(eq(deskPin.staffId, staffId));
    if (!row) throw new DomainError("not_found", "This person has no PIN yet");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "desk.pin_reveal",
      entity: "staff",
      entityId: staffId,
    });
    return { pin: openText(secret, PIN_PURPOSE, row.sealed) };
  });
}

const permissionsOf = (who: {
  role: Principal["role"];
  accessPreset?: Principal["accessPreset"];
}) => permissionsFor(who.role, who.accessPreset ?? null);

/** A device can only act as someone who may do no more than its own account. */
function within(device: StaffPermissions, operator: StaffPermissions) {
  return (Object.keys(operator) as (keyof StaffPermissions)[]).every(
    (key) => !operator[key] || device[key],
  );
}

/** For a front-desk device: who can unlock it and how to check their PIN offline. */
export async function deskOperators(
  db: Database,
  secret: string,
  device: Principal,
): Promise<DeskOperators> {
  requireRole(device, "owner", "staff");
  const settings = await readDeskSettings(db);
  if (!settings.enabled) return { ...settings, operators: [] };
  await ensureDeskPins(db, secret);
  const allowed = permissionsOf(device);
  const rows = await members(db);
  return {
    ...settings,
    operators: rows.flatMap((row) =>
      row.salt !== null &&
      row.hash !== null &&
      row.iterations !== null &&
      (row.role === "owner" || row.role === "staff") &&
      within(allowed, permissionsOf({ role: row.role, accessPreset: row.accessPreset }))
        ? [
            {
              staffId: row.staffId,
              displayName: row.displayName,
              ...(row.portraitVersion ? { portraitVersion: row.portraitVersion } : {}),
              salt: row.salt,
              hash: row.hash,
              iterations: row.iterations,
            },
          ]
        : [],
    ),
  };
}

/**
 * The professional a front-desk device says unlocked it, as a principal: their permissions and
 * their name on every change. `null` when front-desk mode is off, they have no PIN any more or
 * they could do more than the device's own account.
 */
export async function resolveOperator(
  db: Db,
  device: Principal,
  staffId: string,
): Promise<Principal | null> {
  if (!/^[\da-f-]{36}$/i.test(staffId)) return null;
  if (!(await readDeskSettings(db)).enabled) return null;
  const [row] = await db
    .select({ userId: staffProfile.userId })
    .from(staffProfile)
    .innerJoin(deskPin, eq(deskPin.staffId, staffProfile.id))
    .where(
      and(
        eq(staffProfile.id, staffId),
        eq(staffProfile.active, true),
        isNull(staffProfile.deletedAt),
      ),
    );
  if (!row?.userId) return null;
  if (row.userId === device.userId) return device;
  const operator = await loadPrincipal(db, row.userId);
  if (!operator || operator.role === "client") return null;
  return within(permissionsOf(device), permissionsOf(operator)) ? operator : null;
}
