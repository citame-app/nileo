/**
 * Pure availability computation. No I/O, no clock access: everything it needs is passed
 * in, which keeps it trivially testable and reusable from REST and MCP.
 *
 * Local-time handling uses the built-in `Temporal` API (Bun 1.4+). Working hours are
 * wall-clock times in the salon timezone; they are resolved to absolute instants for the
 * requested date, so DST transitions are handled by the timezone database rather than by
 * hand-rolled offset math.
 */

import { type DatedWorkingHours, hoursForDate } from "./dated-hours";
import { createStaffCapacityCalendar, type WorkWindow, withTravel } from "./work-windows";

const MS_PER_MINUTE = 60_000;

export interface TimeRange {
  start: Date;
  end: Date;
}

/** Recurring weekly range in salon-local wall-clock time. `weekday`: 0 = Sunday ... 6 = Saturday. */
export interface WorkingRange {
  weekday: number;
  /** `HH:MM` or `HH:MM:SS`, as returned by Postgres `time`. */
  start: string;
  end: string;
}

export interface StaffAvailabilityInput {
  staffId: string;
  capacity?: number;
  workingHours: WorkingRange[];
  datedWorkingHours?: DatedWorkingHours[];
  timeOff: TimeRange[];
  /** Blocking appointments (cancelled ones excluded by the caller); `end` includes buffers. */
  appointments: TimeRange[];
}

export interface AvailabilityInput {
  /** Salon-local calendar date, `YYYY-MM-DD`. */
  date: string;
  /** IANA timezone of the salon. */
  timeZone: string;
  granularityMinutes: number;
  minNoticeMinutes: number;
  maxDaysAhead: number;
  now: Date;
  /** Total minutes to block, see `totalBlockMinutes`. */
  blockMinutes: number;
  workWindows?: WorkWindow[];
  /** Home visits: travel blocked before and after; slots still start at the arrival time. */
  travelMinutes?: number;
  /**
   * "Evitar huecos entre citas": only offer slots that touch another appointment, time off or
   * the start or end of a working range, so online bookings do not leave short gaps.
   */
  avoidGaps?: boolean;
  staff: StaffAvailabilityInput[];
}

export interface ComputedSlot {
  staffId: string;
  startsAt: Date;
  endsAt: Date;
}

/**
 * Block length for a multi-service booking: every service contributes its duration plus
 * its own buffer (cleanup time after that service).
 */
export function totalBlockMinutes(
  services: { durationMinutes: number; bufferMinutes: number }[],
): number {
  return services.reduce((sum, s) => sum + s.durationMinutes + s.bufferMinutes, 0);
}

function overlaps(startMs: number, endMs: number, ranges: TimeRange[]): boolean {
  return ranges.some((r) => startMs < r.end.getTime() && endMs > r.start.getTime());
}

function parseTime(value: string): Temporal.PlainTime {
  const [hour = "0", minute = "0", second = "0"] = value.split(":");
  return new Temporal.PlainTime(Number(hour), Number(minute), Number(second));
}

/** Resolves a wall-clock range on a salon-local date to absolute instants (epoch ms). */
export function resolveWorkingRange(
  date: Temporal.PlainDate,
  timeZone: string,
  range: { start: string; end: string },
): { startMs: number; endMs: number } {
  return {
    startMs: date.toZonedDateTime({ timeZone, plainTime: parseTime(range.start) })
      .epochMilliseconds,
    endMs: date.toZonedDateTime({ timeZone, plainTime: parseTime(range.end) }).epochMilliseconds,
  };
}

/** Instants a gap-free slot may start or end at: the range edges and every busy edge inside it. */
export function gapEdges(rangeStart: number, rangeEnd: number, busy: TimeRange[]): Set<number> {
  const edges = new Set([rangeStart, rangeEnd]);
  for (const range of busy) {
    for (const edge of [range.start.getTime(), range.end.getTime()])
      if (edge >= rangeStart && edge <= rangeEnd) edges.add(edge);
  }
  return edges;
}

export function computeAvailability(input: AvailabilityInput): ComputedSlot[] {
  const { timeZone, granularityMinutes, blockMinutes } = input;
  const date = Temporal.PlainDate.from(input.date);

  const today = Temporal.Instant.fromEpochMilliseconds(input.now.getTime())
    .toZonedDateTimeISO(timeZone)
    .toPlainDate();
  const daysAhead = today.until(date, { largestUnit: "days" }).days;
  if (daysAhead < 0 || daysAhead > input.maxDaysAhead) return [];

  const weekday = date.dayOfWeek % 7; // Temporal: 1 = Monday ... 7 = Sunday
  const earliestMs = input.now.getTime() + input.minNoticeMinutes * MS_PER_MINUTE;
  const stepMs = granularityMinutes * MS_PER_MINUTE;
  const blockMs = blockMinutes * MS_PER_MINUTE;
  const travelMs = (input.travelMinutes ?? 0) * MS_PER_MINUTE;

  const slots: ComputedSlot[] = [];
  for (const member of input.staff) {
    const calendar = createStaffCapacityCalendar(
      member.capacity ?? 1,
      member.appointments.map((r) => ({ start: r.start.getTime(), end: r.end.getTime() })),
    );
    const work = withTravel(
      input.workWindows ?? [{ offsetMinutes: 0, endOffsetMinutes: blockMinutes }],
      input.travelMinutes ?? 0,
    );
    for (const hours of hoursForDate(date, member.workingHours, member.datedWorkingHours)) {
      if (hours.weekday !== weekday) continue;
      const { startMs: rangeStart, endMs: rangeEnd } = resolveWorkingRange(date, timeZone, hours);

      const starts: number[] = [];
      for (let start = rangeStart; start + blockMs + travelMs <= rangeEnd; start += stepMs)
        starts.push(start);
      const edges = input.avoidGaps
        ? gapEdges(rangeStart, rangeEnd, [...member.appointments, ...member.timeOff])
        : null;
      if (edges) {
        // Off-grid edges (an appointment ending at 10:25) still get their adjacent slot.
        for (const edge of edges) starts.push(edge + travelMs, edge - blockMs - travelMs);
      }
      for (const start of new Set(starts)) {
        const end = start + blockMs;
        if (start - travelMs < earliestMs || start - travelMs < rangeStart) continue;
        if (end + travelMs > rangeEnd) continue;
        if (edges && !edges.has(start - travelMs) && !edges.has(end + travelMs)) continue;
        if (
          overlaps(start - travelMs, end + travelMs, member.timeOff) ||
          !calendar(
            work.map((w) => ({
              start: start + w.offsetMinutes * 60000,
              end: start + w.endOffsetMinutes * 60000,
            })),
          )
        ) {
          continue;
        }
        slots.push({
          staffId: member.staffId,
          startsAt: new Date(start),
          endsAt: new Date(end),
        });
      }
    }
  }

  const unique = new Map(slots.map((slot) => [`${slot.staffId}@${slot.startsAt.getTime()}`, slot]));
  return [...unique.values()].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.staffId.localeCompare(b.staffId),
  );
}
