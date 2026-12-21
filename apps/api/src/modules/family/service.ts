import {
  type AppointmentAttendee,
  FAMILY_MEMBERS_MAX,
  type FamilyMembers,
  type SaveFamilyMember,
} from "@sob/contracts";
import { clientFamilyMember, clientProfile, type Database } from "@sob/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";

/**
 * Family members and friends a client books for. They belong to the household of the client's
 * root record, so merging two records joins their lists. Archiving hides a person from new
 * bookings while past appointments keep the name they were booked with.
 */
export interface FamilyDeps {
  db: Database;
  now: () => Date;
}

type Db = Database | Tx;

async function householdRoot(db: Db, clientId: string) {
  const [row] = await db.execute<{ root: string | null }>(
    sql`select profile.id as root from client_profile profile
        where profile.id = client_root_id(${clientId}::uuid) and profile.deleted_at is null`,
  );
  return row?.root ?? null;
}

const inHousehold = (root: string) =>
  sql`client_root_id(${clientFamilyMember.clientId}) = ${root}::uuid`;

async function members(db: Db, root: string): Promise<FamilyMembers> {
  const rows = await db
    .select({
      id: clientFamilyMember.id,
      name: clientFamilyMember.name,
      relationship: clientFamilyMember.relationship,
    })
    .from(clientFamilyMember)
    .where(and(inHousehold(root), isNull(clientFamilyMember.archivedAt)))
    .orderBy(asc(clientFamilyMember.createdAt), asc(clientFamilyMember.id));
  return { members: rows };
}

/**
 * The attendee of a new appointment: an active family member of the booking client.
 * Anyone else's member, or an archived one, is reported as missing.
 */
export async function resolveAttendee(
  db: Db,
  clientId: string,
  attendeeId: string | undefined,
): Promise<AppointmentAttendee | null> {
  if (!attendeeId) return null;
  const root = await householdRoot(db, clientId);
  const [row] = root
    ? await db
        .select({ id: clientFamilyMember.id, name: clientFamilyMember.name })
        .from(clientFamilyMember)
        .where(
          and(
            eq(clientFamilyMember.id, attendeeId),
            inHousehold(root),
            isNull(clientFamilyMember.archivedAt),
          ),
        )
    : [];
  if (!row) throw new DomainError("not_found", "Family member not found");
  return row;
}

async function create(
  deps: FamilyDeps,
  p: Principal,
  root: string,
  input: SaveFamilyMember,
): Promise<FamilyMembers> {
  return deps.db.transaction(async (tx) => {
    const [household] = await tx
      .select({ id: clientProfile.id })
      .from(clientProfile)
      .where(
        and(
          eq(clientProfile.id, root),
          isNull(clientProfile.mergedIntoId),
          isNull(clientProfile.deletedAt),
        ),
      )
      .for("update");
    if (!household)
      throw new DomainError(
        "version_conflict",
        "The household changed. Reload the client profile.",
      );
    const current = await members(tx, root);
    if (current.members.length >= FAMILY_MEMBERS_MAX)
      throw new DomainError(
        "validation_error",
        `A client can save up to ${FAMILY_MEMBERS_MAX} people to book for`,
      );
    const [row] = await tx
      .insert(clientFamilyMember)
      .values({ clientId: root, name: input.name, relationship: input.relationship })
      .returning({ id: clientFamilyMember.id });
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "client_family.create",
      entity: "client_family_member",
      entityId: row?.id ?? null,
      metadata: { clientId: root, relationship: input.relationship },
    });
    return members(tx, root);
  });
}

async function change(
  deps: FamilyDeps,
  p: Principal,
  root: string,
  id: string,
  input: SaveFamilyMember | null,
): Promise<FamilyMembers> {
  return deps.db.transaction(async (tx) => {
    const now = deps.now();
    const [row] = await tx
      .update(clientFamilyMember)
      .set(input ? { ...input, updatedAt: now } : { archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(clientFamilyMember.id, id),
          inHousehold(root),
          isNull(clientFamilyMember.archivedAt),
        ),
      )
      .returning({ id: clientFamilyMember.id });
    if (!row) throw new DomainError("not_found", "Family member not found");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: input ? "client_family.update" : "client_family.archive",
      entity: "client_family_member",
      entityId: id,
      metadata: { clientId: root, ...(input ? { relationship: input.relationship } : {}) },
    });
    return members(tx, root);
  });
}

/* Client side ------------------------------------------------------------------------------ */

async function ownRoot(db: Db, p: Principal) {
  if (p.role !== "client" || !p.clientId)
    throw new DomainError("forbidden", "Only clients keep a list of people to book for");
  const root = await householdRoot(db, p.clientId);
  if (!root) throw new DomainError("not_found", "Client record not found");
  return root;
}

export async function ownFamily(deps: FamilyDeps, p: Principal) {
  return members(deps.db, await ownRoot(deps.db, p));
}
export async function addOwnFamily(deps: FamilyDeps, p: Principal, input: SaveFamilyMember) {
  return create(deps, p, await ownRoot(deps.db, p), input);
}
export async function updateOwnFamily(
  deps: FamilyDeps,
  p: Principal,
  id: string,
  input: SaveFamilyMember,
) {
  return change(deps, p, await ownRoot(deps.db, p), id, input);
}
export async function archiveOwnFamily(deps: FamilyDeps, p: Principal, id: string) {
  return change(deps, p, await ownRoot(deps.db, p), id, null);
}

/* Salon side ------------------------------------------------------------------------------- */

async function clientRoot(db: Db, clientId: string) {
  const root = await householdRoot(db, clientId);
  if (!root) throw new DomainError("not_found", "Client not found");
  return root;
}

export async function clientFamily(deps: FamilyDeps, p: Principal, clientId: string) {
  requirePermission(p, "clients");
  return members(deps.db, await clientRoot(deps.db, clientId));
}
export async function addClientFamily(
  deps: FamilyDeps,
  p: Principal,
  clientId: string,
  input: SaveFamilyMember,
) {
  requirePermission(p, "editClients");
  return create(deps, p, await clientRoot(deps.db, clientId), input);
}
export async function updateClientFamily(
  deps: FamilyDeps,
  p: Principal,
  clientId: string,
  id: string,
  input: SaveFamilyMember,
) {
  requirePermission(p, "editClients");
  return change(deps, p, await clientRoot(deps.db, clientId), id, input);
}
export async function archiveClientFamily(
  deps: FamilyDeps,
  p: Principal,
  clientId: string,
  id: string,
) {
  requirePermission(p, "editClients");
  return change(deps, p, await clientRoot(deps.db, clientId), id, null);
}
