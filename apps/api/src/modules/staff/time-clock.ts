import {
  permissionsFor,
  type TimeClockCorrection,
  type TimeClockCreate,
  type TimeClockEntry,
  type TimeClockList,
  type TimeClockPunch,
  type TimeClockQuery,
  type TimeClockStatus,
} from "@sob/contracts";
import { type Database, pgErrorCode, staffProfile, staffTimeEntry } from "@sob/db";
import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import type { Principal } from "../../auth/principal";
import { streamCsv } from "../../csv";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { reportDateScope } from "../reports/service";
import { getSalonSettings } from "../settings/service";
import { requireStaff } from "./admin";

const PAGE_SIZE = 25;
const DAY_MS = 24 * 3_600_000;
type Row = typeof staffTimeEntry.$inferSelect;

const minutes = (from: Date, to: Date) => Math.floor((to.getTime() - from.getTime()) / 60_000);
const view = (
  row: Row,
  staffName: string,
  durationMinutes = row.endedAt ? minutes(row.startedAt, row.endedAt) : null,
): TimeClockEntry => ({
  id: row.id,
  staffId: row.staffId,
  staffName,
  startedAt: row.startedAt.toISOString(),
  endedAt: row.endedAt?.toISOString() ?? null,
  minutes: durationMinutes,
  source: row.source,
  note: row.note,
  correction: row.correction,
  version: row.version,
});

/** Owners and managers see and correct everyone's records. */
export const canManageTimeClock = (p: Principal) =>
  p.role !== "client" && permissionsFor(p.role, p.accessPreset).editSchedules;

function requireTeam(p: Principal) {
  if (p.role === "client") throw new DomainError("forbidden", "Only the team keeps a time record");
}
function requireManager(p: Principal) {
  if (!canManageTimeClock(p))
    throw new DomainError("forbidden", "Your access profile cannot correct time records");
}
function ownStaff(p: Principal) {
  requireTeam(p);
  if (!p.staffId)
    throw new DomainError("invalid_state", "This account has no professional profile to clock in");
  return p.staffId;
}
function mapError(error: unknown): never {
  const code = pgErrorCode(error);
  if (code === "23505")
    throw new DomainError("invalid_state", "This professional already has an open entry");
  if (code === "23P01")
    throw new DomainError("invalid_state", "The entry overlaps another one of this professional");
  if (code === "23514")
    throw new DomainError("validation_error", "An entry must end after it starts, within 24 hours");
  throw error;
}

async function staffName(db: Database | Tx, staffId: string) {
  return (await requireStaff(db, staffId)).displayName;
}

/** Salon-local midnight before `now`, as an instant. */
function startOfDay(now: Date, timezone: string) {
  return new Date(
    Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timezone).startOfDay()
      .epochMilliseconds,
  );
}

export async function timeClockStatus(
  db: Database,
  p: Principal,
  now: Date,
): Promise<TimeClockStatus> {
  requireTeam(p);
  const { timezone } = await getSalonSettings(db);
  const canManage = canManageTimeClock(p);
  if (!p.staffId) return { staffId: null, open: null, todayMinutes: 0, timezone, canManage };
  const midnight = startOfDay(now, timezone);
  const rows = await db
    .select({ entry: staffTimeEntry, name: staffProfile.displayName })
    .from(staffTimeEntry)
    .innerJoin(staffProfile, eq(staffProfile.id, staffTimeEntry.staffId))
    .where(
      and(
        eq(staffTimeEntry.staffId, p.staffId),
        sql`coalesce(${staffTimeEntry.endedAt}, 'infinity'::timestamptz) > ${midnight.toISOString()}::timestamptz`,
      ),
    );
  let todayMinutes = 0;
  let open: TimeClockEntry | null = null;
  for (const { entry, name } of rows) {
    const from = new Date(Math.max(entry.startedAt.getTime(), midnight.getTime()));
    const to = entry.endedAt ?? now;
    if (to > from) todayMinutes += minutes(from, to);
    if (!entry.endedAt) open = view(entry, name);
  }
  return { staffId: p.staffId, open, todayMinutes, timezone, canManage };
}

export async function clockIn(db: Database, p: Principal, input: TimeClockPunch, now: Date) {
  const staffId = ownStaff(p);
  try {
    return await db.transaction(async (tx) => {
      const name = await staffName(tx, staffId);
      const [row] = await tx
        .insert(staffTimeEntry)
        .values({
          staffId,
          startedAt: now,
          source: input.source,
          note: input.note || null,
          createdBy: p.userId,
        })
        .returning();
      if (!row) throw new Error("Missing time entry after clock-in");
      await recordAudit(tx, {
        actorUserId: p.userId,
        action: "time_clock.clock_in",
        entity: "staff_time_entry",
        entityId: row.id,
        metadata: { staffId, source: input.source },
      });
      return view(row, name);
    });
  } catch (error) {
    if (pgErrorCode(error) === "23505")
      throw new DomainError("invalid_state", "You are already clocked in");
    mapError(error);
  }
}

export async function clockOut(db: Database, p: Principal, input: TimeClockPunch, now: Date) {
  const staffId = ownStaff(p);
  return db.transaction(async (tx) => {
    const name = await staffName(tx, staffId);
    const [open] = await tx
      .select()
      .from(staffTimeEntry)
      .where(and(eq(staffTimeEntry.staffId, staffId), isNull(staffTimeEntry.endedAt)))
      .for("update");
    if (!open) throw new DomainError("invalid_state", "You are not clocked in");
    if (now.getTime() <= open.startedAt.getTime())
      throw new DomainError("invalid_state", "Wait a moment before clocking out");
    if (now.getTime() - open.startedAt.getTime() > DAY_MS)
      throw new DomainError(
        "invalid_state",
        "This entry has been open for more than 24 hours; ask a manager to correct it",
      );
    const [row] = await tx
      .update(staffTimeEntry)
      .set({
        endedAt: now,
        note: input.note ? input.note : open.note,
        version: open.version + 1,
        updatedAt: now,
      })
      .where(eq(staffTimeEntry.id, open.id))
      .returning();
    if (!row) throw new Error("Missing time entry after clock-out");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "time_clock.clock_out",
      entity: "staff_time_entry",
      entityId: row.id,
      metadata: { staffId, source: input.source },
    });
    return view(row, name);
  });
}

/** Staff without the manager permission only see their own record. */
function scopedQuery<Q extends { staffId?: string }>(p: Principal, query: Q): Q {
  requireTeam(p);
  if (canManageTimeClock(p)) return query;
  const staffId = ownStaff(p);
  if (query.staffId && query.staffId !== staffId)
    throw new DomainError("forbidden", "You can only see your own time record");
  return { ...query, staffId };
}

async function periodScope(tx: Database | Tx, query: TimeClockQuery) {
  const { timezone, fromAt, toAt } = await reportDateScope(tx, query);
  const where = and(
    gte(staffTimeEntry.startedAt, new Date(fromAt)),
    lt(staffTimeEntry.startedAt, new Date(toAt)),
    query.staffId ? eq(staffTimeEntry.staffId, query.staffId) : undefined,
  );
  return { timezone, where };
}

const entryMinutes = sql<number | null>`
  floor(extract(epoch from ${staffTimeEntry.endedAt} - ${staffTimeEntry.startedAt}) / 60)::int
`;
const entryFields = {
  entry: staffTimeEntry,
  name: staffProfile.displayName,
  minutes: entryMinutes,
};

export function listTimeClock(
  db: Database,
  p: Principal,
  input: TimeClockQuery,
): Promise<TimeClockList> {
  const query = scopedQuery(p, input);
  return db.transaction(
    async (tx) => {
      const { timezone, where } = await periodScope(tx, query);
      const totals = await tx
        .select({
          staffId: staffTimeEntry.staffId,
          staffName: staffProfile.displayName,
          minutes: sql<number>`coalesce(sum(${entryMinutes}), 0)::int`,
          days: sql<number>`count(distinct (${staffTimeEntry.startedAt} at time zone ${timezone})::date)::int`,
          open: sql<number>`(count(*) filter (where ${staffTimeEntry.endedAt} is null))::int`,
          entries: sql<number>`count(*)::int`,
        })
        .from(staffTimeEntry)
        .innerJoin(staffProfile, eq(staffProfile.id, staffTimeEntry.staffId))
        .where(where)
        .groupBy(staffTimeEntry.staffId, staffProfile.displayName)
        .orderBy(staffProfile.displayName, staffTimeEntry.staffId);
      const total = totals.reduce((sum, row) => sum + Number(row.entries), 0);
      const page = Math.min(query.page, Math.max(1, Math.ceil(total / PAGE_SIZE)));
      const rows = await tx
        .select(entryFields)
        .from(staffTimeEntry)
        .innerJoin(staffProfile, eq(staffProfile.id, staffTimeEntry.staffId))
        .where(where)
        .orderBy(desc(staffTimeEntry.startedAt), desc(staffTimeEntry.id))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE);
      return {
        from: query.from,
        to: query.to,
        timezone,
        entries: rows.map(({ entry, name, minutes }) => view(entry, name, minutes)),
        totals: totals.map(({ entries: _, ...row }) => ({
          ...row,
          minutes: Number(row.minutes),
          days: Number(row.days),
          open: Number(row.open),
        })),
        total,
        page,
        pageSize: PAGE_SIZE,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function createTimeEntry(
  db: Database,
  p: Principal,
  input: TimeClockCreate,
  now: Date,
) {
  requireManager(p);
  if (Date.parse(input.endedAt) > now.getTime())
    throw new DomainError("validation_error", "A manual entry cannot end in the future");
  try {
    return await db.transaction(async (tx) => {
      const name = await staffName(tx, input.staffId);
      const [row] = await tx
        .insert(staffTimeEntry)
        .values({
          staffId: input.staffId,
          startedAt: new Date(input.startedAt),
          endedAt: new Date(input.endedAt),
          source: "manual",
          correction: input.reason,
          createdBy: p.userId,
        })
        .returning();
      if (!row) throw new Error("Missing manual time entry");
      await recordAudit(tx, {
        actorUserId: p.userId,
        action: "time_clock.manual_entry",
        entity: "staff_time_entry",
        entityId: row.id,
        metadata: {
          staffId: row.staffId,
          startedAt: input.startedAt,
          endedAt: input.endedAt,
          reason: input.reason,
        },
      });
      return view(row, name);
    });
  } catch (error) {
    mapError(error);
  }
}

export async function correctTimeEntry(
  db: Database,
  p: Principal,
  id: string,
  input: TimeClockCorrection,
  now: Date,
) {
  requireManager(p);
  if (input.endedAt && Date.parse(input.endedAt) > now.getTime())
    throw new DomainError("validation_error", "A corrected entry cannot end in the future");
  if (Date.parse(input.startedAt) > now.getTime())
    throw new DomainError("validation_error", "A corrected entry cannot start in the future");
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(staffTimeEntry)
        .where(eq(staffTimeEntry.id, id))
        .for("update");
      if (!current) throw new DomainError("not_found", "Time entry not found");
      if (current.version !== input.version)
        throw new DomainError("version_conflict", "The entry changed; reload before correcting");
      const name = await staffName(tx, current.staffId);
      const [row] = await tx
        .update(staffTimeEntry)
        .set({
          startedAt: new Date(input.startedAt),
          endedAt: input.endedAt ? new Date(input.endedAt) : null,
          correction: input.reason,
          version: current.version + 1,
          updatedAt: now,
        })
        .where(eq(staffTimeEntry.id, id))
        .returning();
      if (!row) throw new Error("Missing time entry after correction");
      await recordAudit(tx, {
        actorUserId: p.userId,
        action: "time_clock.corrected",
        entity: "staff_time_entry",
        entityId: id,
        metadata: {
          staffId: current.staffId,
          before: {
            startedAt: current.startedAt.toISOString(),
            endedAt: current.endedAt?.toISOString() ?? null,
          },
          after: { startedAt: input.startedAt, endedAt: input.endedAt },
          reason: input.reason,
        },
      });
      return view(row, name);
    });
  } catch (error) {
    mapError(error);
  }
}

type CsvRow = { entry: Row; name: string; minutes: number | null; startedAtUtc: string };
export function timeClockCsv(db: Database, p: Principal, input: TimeClockQuery, headOnly: boolean) {
  const query = scopedQuery(p, input);
  let timezone = "UTC";
  const local = (date: Date | null) =>
    date
      ? Temporal.Instant.fromEpochMilliseconds(date.getTime())
          .toZonedDateTimeISO(timezone)
          .toPlainDateTime()
          .toString({ smallestUnit: "minute" })
          .replace("T", " ")
      : "";
  return streamCsv<CsvRow>(db, {
    filename: `time-record-${query.from}-${query.to}.csv`,
    headOnly,
    columns: [
      "professional",
      "started",
      "ended",
      "minutes",
      "source",
      "note",
      "correction",
      "entry_id",
    ],
    readBatch: async (tx, cursor, limit) => {
      const scope = await periodScope(tx, query);
      timezone = scope.timezone;
      return tx
        .select({
          ...entryFields,
          startedAtUtc: sql<string>`to_char(${staffTimeEntry.startedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(staffTimeEntry)
        .innerJoin(staffProfile, eq(staffProfile.id, staffTimeEntry.staffId))
        .where(
          and(
            scope.where,
            cursor
              ? sql`(${staffTimeEntry.startedAt}, ${staffTimeEntry.id}) > (${cursor.startedAtUtc}::timestamptz, ${cursor.entry.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(staffTimeEntry.startedAt, staffTimeEntry.id)
        .limit(limit);
    },
    cells: ({ entry, name, minutes }) => [
      name,
      local(entry.startedAt),
      local(entry.endedAt),
      minutes,
      entry.source,
      entry.note,
      entry.correction,
      entry.id,
    ],
  });
}
