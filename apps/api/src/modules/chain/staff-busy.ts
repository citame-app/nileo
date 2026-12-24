import { CHAIN_STAFF_BUSY_LIMIT, type ChainStaffBusy } from "@sob/contracts";
import { type Database, staffProfile, staffReservation, user } from "@sob/db";
import { and, asc, eq, gt, isNull, lt } from "drizzle-orm";
import { DomainError } from "../../errors";

/**
 * When a professional who also works in another centre of the chain is busy here. Only this
 * centre's own bookings count: busy times copied from elsewhere are left out, so two centres
 * never echo each other's times back.
 */
export async function staffBusy(
  db: Database,
  query: { email: string; from: string; to: string },
): Promise<ChainStaffBusy> {
  const [staff] = await db
    .select({ id: staffProfile.id })
    .from(staffProfile)
    .innerJoin(user, eq(user.id, staffProfile.userId))
    .where(and(eq(user.email, query.email.trim().toLowerCase()), isNull(staffProfile.deletedAt)));
  if (!staff) throw new DomainError("not_found", "No professional with this email in this centre");
  const rows = await db
    .select({ startsAt: staffReservation.startsAt, endsAt: staffReservation.endsAt })
    .from(staffReservation)
    .where(
      and(
        eq(staffReservation.staffId, staff.id),
        eq(staffReservation.active, true),
        lt(staffReservation.startsAt, new Date(query.to)),
        gt(staffReservation.endsAt, new Date(query.from)),
      ),
    )
    .orderBy(asc(staffReservation.startsAt), asc(staffReservation.endsAt));
  // Back-to-back and overlapping services become one busy time.
  const merged: { startsAt: Date; endsAt: Date }[] = [];
  for (const row of rows) {
    const last = merged.at(-1);
    if (last && row.startsAt <= last.endsAt) {
      if (row.endsAt > last.endsAt) last.endsAt = row.endsAt;
    } else merged.push({ ...row });
  }
  return {
    busy: merged.slice(0, CHAIN_STAFF_BUSY_LIMIT).map((block) => ({
      startsAt: block.startsAt.toISOString(),
      endsAt: block.endsAt.toISOString(),
    })),
  };
}
