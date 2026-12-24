import type { AvailabilityQuery, AvailabilityResponse } from "@sob/contracts";
import { type Database, staffProfile, timeOff, workingHours } from "@sob/db";
import { and, eq, gt, inArray, isNull, lt } from "drizzle-orm";
import type { Tx } from "../../tx";
import { assertHomeServices, quoteHomeVisit } from "../home-visits/service";
import type { TimedService } from "../resources/reservations";
import { filterResourceAvailability } from "../resources/reservations";
import { resolveFixedCombination } from "../services/combination-booking";
import { getBookableServices } from "../services/service";
import { getSalonSettings } from "../settings/service";
import { asDatedHours, loadShiftRows } from "../staff/date-hours";
import { assertStaffExists, onlineBookableStaff, staffQualifiedFor } from "../staff/service";
import { computeAvailability, totalBlockMinutes } from "./compute";
import { staffOccupied } from "./staff-reservations";
import { serviceWorkWindows } from "./work-windows";

/** Finds bookable slots. Advisory only: the database exclusion constraint is authoritative. */
export async function findAvailability(
  db: Database | Tx,
  query: AvailabilityQuery,
  now: Date,
  options: {
    excludeAppointmentId?: string;
    services?: TimedService[];
    staffIds?: string[];
    publicOnlyFixed?: boolean;
    /** Clients and partners only see professionals who take online bookings. */
    onlineOnly?: boolean;
    granularityMinutes?: number;
    /** Travel of an existing home visit being rescheduled. */
    travelMinutes?: number;
    /** A client books online: the salon's "avoid gaps" option applies. */
    online?: boolean;
  } = {},
): Promise<AvailabilityResponse> {
  const settings = await getSalonSettings(db);
  const fixed = query.combinationId
    ? await resolveFixedCombination(
        db,
        query.combinationId,
        query.serviceIds,
        undefined,
        options.publicOnlyFixed,
      )
    : undefined;
  const services =
    options.services ?? fixed?.services ?? (await getBookableServices(db, query.serviceIds));
  if (query.staffId) await assertStaffExists(db, query.staffId);
  let travelMinutes = options.travelMinutes ?? 0;
  if (query.postcode) {
    await assertHomeServices(
      db,
      services.map((s) => s.id),
    );
    travelMinutes = (await quoteHomeVisit(db, query.postcode)).travelMinutes;
  }
  const travelMs = travelMinutes * 60_000;

  let staffIds =
    options.staffIds ??
    fixed?.staffIds ??
    (await staffQualifiedFor(
      db,
      services.map((s) => s.id),
    ));
  if (query.staffId) staffIds = staffIds.filter((id) => id === query.staffId);
  if (options.onlineOnly) staffIds = await onlineBookableStaff(db, staffIds);

  const base = { date: query.date, timezone: settings.timezone };
  if (staffIds.length === 0) return { ...base, slots: [] };

  const dayStart = Temporal.PlainDate.from(query.date).toZonedDateTime(settings.timezone);
  const windowStart = new Date(dayStart.epochMilliseconds);
  const windowEnd = new Date(dayStart.add({ days: 1 }).epochMilliseconds);

  const [hours, offs, busy, members, dated] = await Promise.all([
    db
      .select()
      .from(workingHours)
      .where(and(inArray(workingHours.staffId, staffIds), isNull(workingHours.deletedAt))),
    db
      .select()
      .from(timeOff)
      .where(
        and(
          inArray(timeOff.staffId, staffIds),
          isNull(timeOff.deletedAt),
          lt(timeOff.startsAt, new Date(windowEnd.getTime() + travelMs)),
          gt(timeOff.endsAt, new Date(windowStart.getTime() - travelMs)),
        ),
      ),
    staffOccupied(
      db,
      staffIds,
      new Date(windowStart.getTime() - travelMs),
      new Date(windowEnd.getTime() + travelMs),
      now,
      options.excludeAppointmentId,
    ),
    db
      .select({ id: staffProfile.id, capacity: staffProfile.maxConcurrent })
      .from(staffProfile)
      .where(
        and(
          inArray(staffProfile.id, staffIds),
          eq(staffProfile.active, true),
          isNull(staffProfile.deletedAt),
        ),
      ),
    loadShiftRows(db, staffIds, query.date, query.date),
  ]);

  const computed = computeAvailability({
    date: query.date,
    timeZone: settings.timezone,
    granularityMinutes:
      options.granularityMinutes ??
      services[0]?.bookingIntervalMinutes ??
      settings.slotGranularityMinutes,
    minNoticeMinutes: settings.minNoticeMinutes,
    maxDaysAhead: settings.maxDaysAhead,
    now,
    blockMinutes: totalBlockMinutes(services),
    workWindows: serviceWorkWindows(services),
    travelMinutes,
    avoidGaps: options.online === true && settings.avoidBookingGaps,
    staff: members.map(({ id: staffId, capacity }) => ({
      staffId,
      capacity,
      datedWorkingHours: asDatedHours(dated, staffId),
      workingHours: hours
        .filter((h) => h.staffId === staffId)
        .map((h) => ({ weekday: h.weekday, start: h.startTime, end: h.endTime })),
      timeOff: offs
        .filter((o) => o.staffId === staffId)
        .map((o) => ({ start: o.startsAt, end: o.endsAt })),
      appointments: busy
        .filter((a) => a.staffId === staffId)
        .map((a) => ({ start: a.startsAt, end: a.endsAt })),
    })),
  });

  const slots = await filterResourceAvailability(
    db,
    services,
    computed,
    now,
    options.excludeAppointmentId,
  );
  return {
    ...base,
    slots: slots.map((s) => ({
      staffId: s.staffId,
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
    })),
  };
}
