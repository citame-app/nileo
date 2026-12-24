/**
 * Client care record: profile (body type, skin and hair), notes pinned on the 3D body and IPL
 * sessions. Reads follow the client's linked identity like private photos; new data is written on
 * the surviving profile. REST edits check the version the team member last read; Desktop sync
 * replays are last-writer-wins per item, an older edit being dropped without a conflict.
 */
import {
  type BodyMark,
  type BodyMarkInput,
  bodyMarkInputSchema,
  CARE_LIMITS,
  type CareProfile,
  type CareProfileInput,
  type ClientCare,
  careProfileInputSchema,
  DEFAULT_CARE_PROFILE,
  type IplSession,
  type IplSessionInput,
  iplSessionInputSchema,
  permissionsFor,
} from "@sob/contracts";
import {
  appointment,
  clientBodyMark,
  clientCareProfile,
  clientIplSession,
  clientProfile,
  type Database,
} from "@sob/db";
import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { clientRoot, lockClientRoot } from "../../client-identity";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";

type Connection = Database | Tx;

/** How a write is checked: REST against the version read, sync by edit time. */
export type CareWrite =
  | { mode: "checked"; at: Date; expectedUpdatedAt: string | null | undefined }
  | { mode: "latest"; at: Date };

const iso = (value: Date) => value.toISOString();
const identity = (id: string) => sql`in(select client_identity_ids(${id}::uuid))`;

type ProfileRow = typeof clientCareProfile.$inferSelect;
type MarkRow = typeof clientBodyMark.$inferSelect;
type SessionRow = typeof clientIplSession.$inferSelect;

function profileView(row: ProfileRow | undefined): CareProfile {
  if (!row) return DEFAULT_CARE_PROFILE;
  return {
    bodyType: row.bodyType as CareProfile["bodyType"],
    fitzpatrick: row.fitzpatrick,
    hairColor: row.hairColor as CareProfile["hairColor"],
    alerts: row.alerts,
    updatedAt: iso(row.updatedAt),
  };
}

function markView(row: MarkRow): BodyMark {
  return {
    id: row.id,
    region: row.region as BodyMark["region"],
    x: row.x,
    y: row.y,
    z: row.z,
    kind: row.kind as BodyMark["kind"],
    label: row.label,
    note: row.note,
    avoidIpl: row.avoidIpl,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function sessionView(row: SessionRow): IplSession {
  return {
    id: row.id,
    appointmentId: row.appointmentId,
    performedOn: row.performedOn,
    region: row.region as IplSession["region"],
    fitzpatrick: row.fitzpatrick,
    hairColor: row.hairColor as IplSession["hairColor"],
    filterNm: row.filterNm,
    fluence: row.fluenceTenths === null ? null : row.fluenceTenths / 10,
    pulseMs: row.pulseTenths === null ? null : row.pulseTenths / 10,
    shots: row.shots,
    reaction: row.reaction as IplSession["reaction"],
    nextWeeks: row.nextWeeks,
    notes: row.notes,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

const sortSessions = (a: IplSession, b: IplSession) =>
  b.performedOn.localeCompare(a.performedOn) || b.createdAt.localeCompare(a.createdAt);

/** The care record shown for a client, across their linked profiles. */
export async function readClientCare(
  db: Connection,
  id: string,
  p: Principal,
): Promise<ClientCare & { canEdit: boolean }> {
  requirePermission(p, "clients");
  const root = await clientRoot(db, id);
  const [profiles, marks, sessions] = await Promise.all([
    db
      .select()
      .from(clientCareProfile)
      .where(sql`${clientCareProfile.clientId} ${identity(root.id)}`)
      .orderBy(
        desc(sql`${clientCareProfile.clientId} = ${root.id}::uuid`),
        desc(clientCareProfile.updatedAt),
      ),
    db
      .select()
      .from(clientBodyMark)
      .where(
        and(sql`${clientBodyMark.clientId} ${identity(root.id)}`, isNull(clientBodyMark.deletedAt)),
      )
      .orderBy(asc(clientBodyMark.createdAt), asc(clientBodyMark.id)),
    db
      .select()
      .from(clientIplSession)
      .where(
        and(
          sql`${clientIplSession.clientId} ${identity(root.id)}`,
          isNull(clientIplSession.deletedAt),
        ),
      ),
  ]);
  return {
    clientId: root.id,
    profile: profileView(profiles[0]),
    marks: marks.map(markView),
    sessions: sessions.map(sessionView).sort(sortSessions),
    canEdit: permissionsFor(p.role, p.accessPreset).editClients,
  };
}

/**
 * The care documents synced to Desktop, one per stored client id (Desktop joins linked profiles
 * itself). Missing or deleted clients are absent, which the pull announces as a tombstone.
 */
export async function careDocuments(
  db: Connection,
  ids: string[],
): Promise<Map<string, ClientCare>> {
  const out = new Map<string, ClientCare>();
  if (ids.length === 0) return out;
  const live = await db
    .select({ id: clientProfile.id })
    .from(clientProfile)
    .where(and(inArray(clientProfile.id, ids), isNull(clientProfile.deletedAt)));
  const liveIds = live.map((row) => row.id);
  if (liveIds.length === 0) return out;
  const [profiles, marks, sessions] = await Promise.all([
    db.select().from(clientCareProfile).where(inArray(clientCareProfile.clientId, liveIds)),
    db
      .select()
      .from(clientBodyMark)
      .where(and(inArray(clientBodyMark.clientId, liveIds), isNull(clientBodyMark.deletedAt)))
      .orderBy(asc(clientBodyMark.createdAt), asc(clientBodyMark.id)),
    db
      .select()
      .from(clientIplSession)
      .where(and(inArray(clientIplSession.clientId, liveIds), isNull(clientIplSession.deletedAt))),
  ]);
  for (const clientId of liveIds) {
    out.set(clientId, {
      clientId,
      profile: profileView(profiles.find((row) => row.clientId === clientId)),
      marks: marks.filter((row) => row.clientId === clientId).map(markView),
      sessions: sessions
        .filter((row) => row.clientId === clientId)
        .map(sessionView)
        .sort(sortSessions),
    });
  }
  return out;
}

const stale = () =>
  new DomainError("version_conflict", "This care record changed; review the current version");

/**
 * The time recorded for a write. Versions are timestamps, so a checked edit always moves past the
 * version it replaces, even within the same millisecond.
 */
function stamp(write: CareWrite, row: { updatedAt: Date } | undefined): Date {
  if (!row || write.at.getTime() > row.updatedAt.getTime()) return write.at;
  return new Date(row.updatedAt.getTime() + 1);
}

/** Whether `write` may replace a row last changed at `updatedAt` (sync drops older edits). */
function accepts(write: CareWrite, row: { updatedAt: Date } | undefined): boolean {
  if (write.mode === "latest") return !row || write.at.getTime() > row.updatedAt.getTime();
  const expected = write.expectedUpdatedAt ?? null;
  if ((row ? iso(row.updatedAt) : null) !== expected) throw stale();
  return true;
}

/**
 * Locks the client and returns the profile new data belongs to. REST callers must open the
 * surviving profile; Desktop replays made before a link are redirected to it.
 */
async function writableRoot(tx: Tx, id: string, write: CareWrite, p: Principal) {
  requirePermission(p, "editClients");
  const root = await lockClientRoot(tx, id);
  if (root.id !== id && write.mode === "checked")
    throw new DomainError("client_merged", "Open the surviving profile to change the care record");
  return root;
}

async function audit(tx: Tx, p: Principal, action: string, clientId: string, itemId?: string) {
  await recordAudit(tx, {
    actorUserId: p.userId,
    action,
    entity: "client",
    entityId: clientId,
    metadata: itemId ? { itemId } : {},
  });
}

export async function saveCareProfile(
  db: Database | Tx,
  id: string,
  input: Omit<CareProfileInput, "expectedUpdatedAt">,
  p: Principal,
  write: CareWrite,
): Promise<void> {
  const data = careProfileInputSchema.parse(input);
  await db.transaction(async (tx) => {
    const root = await writableRoot(tx, id, write, p);
    const [current] = await tx
      .select()
      .from(clientCareProfile)
      .where(eq(clientCareProfile.clientId, root.id))
      .for("update");
    if (!accepts(write, current)) return;
    const values = {
      bodyType: data.bodyType,
      fitzpatrick: data.fitzpatrick,
      hairColor: data.hairColor,
      alerts: data.alerts,
      updatedBy: p.userId,
      updatedAt: stamp(write, current),
    };
    await tx
      .insert(clientCareProfile)
      .values({ clientId: root.id, createdAt: write.at, ...values })
      .onConflictDoUpdate({ target: clientCareProfile.clientId, set: values });
    await audit(tx, p, "client.care.profile", root.id);
  });
}

/** Finds an item of the client's linked identity, locked; another client's id is refused. */
function lockedItem<T extends { clientId: string }>(
  rows: T[],
  identityIds: string[],
): T | undefined {
  const [row] = rows;
  if (row && !identityIds.includes(row.clientId))
    throw new DomainError("invalid_state", "This identifier belongs to another client");
  return row;
}

async function identityIds(tx: Tx, rootId: string) {
  const rows = await tx
    .select({ id: clientProfile.id })
    .from(clientProfile)
    .where(sql`${clientProfile.id} ${identity(rootId)}`);
  return rows.map((row) => row.id);
}

export async function saveBodyMark(
  db: Database | Tx,
  id: string,
  markId: string,
  input: Omit<BodyMarkInput, "expectedUpdatedAt">,
  p: Principal,
  write: CareWrite,
): Promise<void> {
  const data = bodyMarkInputSchema.parse(input);
  await db.transaction(async (tx) => {
    const root = await writableRoot(tx, id, write, p);
    const ids = await identityIds(tx, root.id);
    const current = lockedItem(
      await tx.select().from(clientBodyMark).where(eq(clientBodyMark.id, markId)).for("update"),
      ids,
    );
    if (!accepts(write, current)) return;
    if (!current || current.deletedAt) {
      const [active] = await tx
        .select({ value: count() })
        .from(clientBodyMark)
        .where(and(inArray(clientBodyMark.clientId, ids), isNull(clientBodyMark.deletedAt)));
      if ((active?.value ?? 0) >= CARE_LIMITS.marksPerClient)
        throw new DomainError(
          "storage_limit",
          "This client already has the maximum number of body notes",
        );
    }
    const values = {
      region: data.region,
      x: data.x,
      y: data.y,
      z: data.z,
      kind: data.kind,
      label: data.label,
      note: data.note,
      avoidIpl: data.avoidIpl,
      updatedBy: p.userId,
      updatedAt: stamp(write, current),
      deletedAt: null,
    };
    if (current) await tx.update(clientBodyMark).set(values).where(eq(clientBodyMark.id, markId));
    else
      await tx.insert(clientBodyMark).values({
        id: markId,
        clientId: root.id,
        createdBy: p.userId,
        createdAt: write.at,
        ...values,
      });
    await audit(tx, p, "client.care.mark_save", root.id, markId);
  });
}

export async function removeBodyMark(
  db: Database | Tx,
  id: string,
  markId: string,
  p: Principal,
  write: CareWrite,
): Promise<void> {
  await db.transaction(async (tx) => {
    const root = await writableRoot(tx, id, write, p);
    const current = lockedItem(
      await tx.select().from(clientBodyMark).where(eq(clientBodyMark.id, markId)).for("update"),
      await identityIds(tx, root.id),
    );
    // Removing twice, or something never received, is harmless.
    if (!current || current.deletedAt || !accepts(write, current)) return;
    await tx
      .update(clientBodyMark)
      .set({ deletedAt: write.at, updatedAt: stamp(write, current), updatedBy: p.userId })
      .where(eq(clientBodyMark.id, markId));
    await audit(tx, p, "client.care.mark_delete", root.id, markId);
  });
}

export async function saveIplSession(
  db: Database | Tx,
  id: string,
  sessionId: string,
  input: Omit<IplSessionInput, "expectedUpdatedAt">,
  p: Principal,
  write: CareWrite,
): Promise<void> {
  const data = iplSessionInputSchema.parse(input);
  await db.transaction(async (tx) => {
    const root = await writableRoot(tx, id, write, p);
    const ids = await identityIds(tx, root.id);
    const current = lockedItem(
      await tx
        .select()
        .from(clientIplSession)
        .where(eq(clientIplSession.id, sessionId))
        .for("update"),
      ids,
    );
    if (!accepts(write, current)) return;
    if (data.appointmentId) {
      const [visit] = await tx
        .select({ id: appointment.id })
        .from(appointment)
        .where(and(eq(appointment.id, data.appointmentId), inArray(appointment.clientId, ids)));
      if (!visit)
        throw new DomainError("invalid_state", "The appointment belongs to another client");
    }
    if (!current || current.deletedAt) {
      const [active] = await tx
        .select({ value: count() })
        .from(clientIplSession)
        .where(and(inArray(clientIplSession.clientId, ids), isNull(clientIplSession.deletedAt)));
      if ((active?.value ?? 0) >= CARE_LIMITS.sessionsPerClient)
        throw new DomainError(
          "storage_limit",
          "This client already has the maximum number of IPL sessions",
        );
    }
    const values = {
      appointmentId: data.appointmentId,
      performedOn: data.performedOn,
      region: data.region,
      fitzpatrick: data.fitzpatrick,
      hairColor: data.hairColor,
      filterNm: data.filterNm,
      fluenceTenths: data.fluence === null ? null : Math.round(data.fluence * 10),
      pulseTenths: data.pulseMs === null ? null : Math.round(data.pulseMs * 10),
      shots: data.shots,
      reaction: data.reaction,
      nextWeeks: data.nextWeeks,
      notes: data.notes,
      updatedBy: p.userId,
      updatedAt: stamp(write, current),
      deletedAt: null,
    };
    if (current)
      await tx.update(clientIplSession).set(values).where(eq(clientIplSession.id, sessionId));
    else
      await tx.insert(clientIplSession).values({
        id: sessionId,
        clientId: root.id,
        createdBy: p.userId,
        createdAt: write.at,
        ...values,
      });
    await audit(tx, p, "client.care.ipl_save", root.id, sessionId);
  });
}

export async function removeIplSession(
  db: Database | Tx,
  id: string,
  sessionId: string,
  p: Principal,
  write: CareWrite,
): Promise<void> {
  await db.transaction(async (tx) => {
    const root = await writableRoot(tx, id, write, p);
    const current = lockedItem(
      await tx
        .select()
        .from(clientIplSession)
        .where(eq(clientIplSession.id, sessionId))
        .for("update"),
      await identityIds(tx, root.id),
    );
    if (!current || current.deletedAt || !accepts(write, current)) return;
    await tx
      .update(clientIplSession)
      .set({ deletedAt: write.at, updatedAt: stamp(write, current), updatedBy: p.userId })
      .where(eq(clientIplSession.id, sessionId));
    await audit(tx, p, "client.care.ipl_delete", root.id, sessionId);
  });
}
