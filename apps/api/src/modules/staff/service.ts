import type { Staff } from "@sob/contracts";
import { type Database, serviceStaff, staffPortrait, staffProfile } from "@sob/db";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { DomainError } from "../../errors";

/** The team offered to clients: active professionals who take online bookings. */
export async function listStaff(db: Database): Promise<Staff[]> {
  const members = await db
    .select({
      id: staffProfile.id,
      displayName: staffProfile.displayName,
      jobTitle: staffProfile.jobTitle,
      bio: staffProfile.bio,
      portraitVersion: staffPortrait.version,
    })
    .from(staffProfile)
    .leftJoin(
      staffPortrait,
      and(eq(staffPortrait.staffId, staffProfile.id), eq(staffPortrait.published, true)),
    )
    .where(
      and(
        eq(staffProfile.active, true),
        eq(staffProfile.onlineBookable, true),
        isNull(staffProfile.deletedAt),
      ),
    )
    .orderBy(asc(staffProfile.displayName));

  const links = await db
    .select({ staffId: serviceStaff.staffId, serviceId: serviceStaff.serviceId })
    .from(serviceStaff)
    .where(isNull(serviceStaff.deletedAt));

  return members.map(({ portraitVersion, jobTitle, bio, ...member }) => ({
    ...member,
    ...(jobTitle ? { jobTitle } : {}),
    ...(bio ? { bio } : {}),
    ...(portraitVersion ? { portraitVersion } : {}),
    serviceIds: links.filter((l) => l.staffId === member.id).map((l) => l.serviceId),
  }));
}

export async function assertStaffExists(
  db: Pick<Database, "select">,
  staffId: string,
): Promise<void> {
  const [row] = await db
    .select({ id: staffProfile.id })
    .from(staffProfile)
    .where(
      and(
        eq(staffProfile.id, staffId),
        eq(staffProfile.active, true),
        isNull(staffProfile.deletedAt),
      ),
    );
  if (!row) throw new DomainError("not_found", `Staff member ${staffId} not found`);
}

/** The given professionals who take online bookings, in the same order. */
export async function onlineBookableStaff(
  db: Pick<Database, "select">,
  staffIds: readonly string[],
): Promise<string[]> {
  if (!staffIds.length) return [];
  const rows = await db
    .select({ id: staffProfile.id })
    .from(staffProfile)
    .where(and(inArray(staffProfile.id, [...staffIds]), eq(staffProfile.onlineBookable, true)));
  const allowed = new Set(rows.map((row) => row.id));
  return staffIds.filter((id) => allowed.has(id));
}

/** Clients may only book professionals who take online bookings. */
export async function assertOnlineBookable(db: Pick<Database, "select">, staffId: string) {
  if (!(await onlineBookableStaff(db, [staffId])).length)
    throw new DomainError("not_found", "This professional does not take online bookings");
}

/** Active professional assignments for the requested services. */
export async function activeServiceAssignments(
  db: Pick<Database, "select">,
  serviceIds: readonly string[],
) {
  if (!serviceIds.length) return [];
  return db
    .select({ staffId: serviceStaff.staffId, serviceId: serviceStaff.serviceId })
    .from(serviceStaff)
    .innerJoin(staffProfile, eq(staffProfile.id, serviceStaff.staffId))
    .where(
      and(
        inArray(serviceStaff.serviceId, serviceIds),
        isNull(serviceStaff.deletedAt),
        eq(staffProfile.active, true),
        isNull(staffProfile.deletedAt),
      ),
    );
}

/** Ids of active staff who perform every one of the given services. */
export async function staffQualifiedFor(
  db: Pick<Database, "select">,
  serviceIds: string[],
): Promise<string[]> {
  const rows = await activeServiceAssignments(db, serviceIds);
  const counts = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = counts.get(row.staffId) ?? new Set<string>();
    set.add(row.serviceId);
    counts.set(row.staffId, set);
  }
  const needed = new Set(serviceIds).size;
  return [...counts].filter(([, set]) => set.size === needed).map(([id]) => id);
}
