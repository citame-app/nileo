import {
  type ConnectChainCalendar,
  type ConnectExternalCalendar,
  chainStaffBusySchema,
  EXTERNAL_CALENDARS_PER_STAFF,
  type ExternalCalendar,
  type ExternalCalendarError,
  type ExternalCalendars,
} from "@sob/contracts";
import { chainCentre, type Database, externalCalendar, timeOff } from "@sob/db";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { authorizeStaffScheduleRead, authorizeTimeOffManage } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import {
  type Fetch,
  type Lookup,
  openText,
  publicHttpsUrl,
  readCapped,
  resolvesPublic,
  sealText,
  systemLookup,
} from "../../outbound";
import { lockCalendars, type Tx } from "../../tx";
import { type ChainDeps, callLinked } from "../chain/remote";
import { getSalonSettings } from "../settings/service";
import { requireStaff } from "../staff/admin";
import { parseBusy } from "./ics";

/**
 * Busy times of a staff member's own calendar, copied as read-only time off so online booking
 * skips them. Feeds are read every 15 minutes; a failed read keeps the last copy.
 */
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REFRESH_MS = 15 * 60_000;
/** Another centre of the chain is read more often: a double booking there is a real clash. */
const CHAIN_REFRESH_MS = 2 * 60_000;
/** A manual "sync now" re-reads at most once a minute. */
const MANUAL_THROTTLE_MS = 60_000;

export interface CalendarImportDeps {
  db: Database;
  secret: string;
  now: () => Date;
  fetch?: Fetch;
  /** Resolves a host name to its addresses; tests pass a fixed table. */
  lookup?: Lookup;
  /** Reads of the other centres of the chain. */
  chain?: ChainDeps;
}

class FeedError extends Error {
  constructor(readonly code: ExternalCalendarError) {
    super(code);
  }
}

/* Sealed addresses ------------------------------------------------------------------------- */

const PURPOSE = { salt: "sob.calendar", info: "external-calendar-url-v1" };
const seal = (secret: string, url: string) => sealText(secret, PURPOSE, url);
const open = (secret: string, sealed: string) => openText(secret, PURPOSE, sealed);

/* Public addresses only -------------------------------------------------------------------- */

/** `webcal://` is https in practice; anything that is not a public https address is refused. */
export function normaliseAddress(input: string) {
  const url = publicHttpsUrl(input.trim().replace(/^webcal:\/\//i, "https://"));
  if (!url) throw new DomainError("validation_error", "Use the calendar's public https address");
  return url;
}

async function assertPublic(url: URL, lookup: Lookup) {
  const verdict = await resolvesPublic(url, lookup);
  if (verdict !== "public") throw new FeedError(verdict);
}

/** Downloads a feed, re-checking every redirect so it can never reach a private address. */
async function download(deps: CalendarImportDeps, address: string) {
  const doFetch = deps.fetch ?? fetch;
  const lookup = deps.lookup ?? systemLookup;
  let url = normaliseAddress(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(url, lookup);
    let response: Response;
    try {
      response = await doFetch(url.toString(), {
        redirect: "manual",
        headers: { accept: "text/calendar, text/plain;q=0.5" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new FeedError("unreachable");
    }
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get("location");
      if (!next) throw new FeedError("unreachable");
      try {
        url = normaliseAddress(new URL(next, url).toString());
      } catch {
        throw new FeedError("not_public");
      }
      continue;
    }
    if (response.status === 401 || response.status === 403 || response.status === 404)
      throw new FeedError("rejected");
    if (!response.ok) throw new FeedError("unreachable");
    const text = await readCapped(response, MAX_BYTES);
    if (text === null) throw new FeedError("too_large");
    if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 4096))) throw new FeedError("not_calendar");
    return text;
  }
  throw new FeedError("unreachable");
}

/* Copying busy times ----------------------------------------------------------------------- */

type CalendarRow = typeof externalCalendar.$inferSelect;

function currentAttempt(row: CalendarRow) {
  return and(
    eq(externalCalendar.id, row.id),
    row.lastAttemptAt
      ? eq(externalCalendar.lastAttemptAt, row.lastAttemptAt)
      : isNull(externalCalendar.lastAttemptAt),
  );
}

async function window(deps: CalendarImportDeps) {
  const settings = await getSalonSettings(deps.db);
  const now = deps.now();
  const days = Math.min(Math.max(settings.maxDaysAhead ?? 90, 30), 400);
  return {
    timeZone: settings.timezone,
    from: new Date(now.getTime() - 86_400_000),
    to: new Date(now.getTime() + days * 86_400_000),
    now,
  };
}

/**
 * Replaces the copied busy times inside the booking window with the feed's current ones.
 * Unchanged times keep their rows, so devices only sync what really changed.
 */
async function apply(
  deps: CalendarImportDeps,
  row: CalendarRow,
  span: Awaited<ReturnType<typeof window>>,
  busy: { startsAt: Date; endsAt: Date }[],
) {
  await deps.db.transaction(async (tx) => {
    await lockCalendars(tx, [row.staffId]);
    const [still] = await tx
      .select({ id: externalCalendar.id, label: externalCalendar.label })
      .from(externalCalendar)
      .where(currentAttempt(row))
      .for("update");
    if (!still) return;
    const current = await tx
      .select({ id: timeOff.id, startsAt: timeOff.startsAt, endsAt: timeOff.endsAt })
      .from(timeOff)
      .where(
        and(
          eq(timeOff.externalCalendarId, row.id),
          isNull(timeOff.deletedAt),
          gt(timeOff.endsAt, span.from),
        ),
      );
    const keyOf = (b: { startsAt: Date; endsAt: Date }) =>
      `${b.startsAt.getTime()}:${b.endsAt.getTime()}`;
    const wanted = new Map(busy.map((b) => [keyOf(b), b]));
    const kept = new Set<string>();
    const stale: string[] = [];
    for (const existing of current) {
      const k = keyOf(existing);
      if (wanted.has(k) && !kept.has(k)) kept.add(k);
      else stale.push(existing.id);
    }
    if (stale.length)
      await tx.update(timeOff).set({ deletedAt: span.now }).where(inArray(timeOff.id, stale));
    const fresh = [...wanted].filter(([k]) => !kept.has(k)).map(([, b]) => b);
    for (let i = 0; i < fresh.length; i += 500)
      await tx.insert(timeOff).values(
        fresh.slice(i, i + 500).map((b) => ({
          staffId: row.staffId,
          startsAt: b.startsAt,
          endsAt: b.endsAt,
          reason: still.label,
          externalCalendarId: row.id,
        })),
      );
    await tx
      .update(externalCalendar)
      .set({
        lastSyncedAt: span.now,
        lastError: null,
        busyCount: wanted.size,
        updatedAt: span.now,
      })
      .where(eq(externalCalendar.id, row.id));
  });
}

/** Reads an iCal feed and copies its busy times. */
async function applyFeed(deps: CalendarImportDeps, row: CalendarRow, text: string) {
  const span = await window(deps);
  const parsed = parseBusy(text, { timeZone: span.timeZone, from: span.from, to: span.to });
  await apply(deps, row, span, parsed.busy);
  return parsed;
}

/** The professional's appointments in another centre of the chain, as busy times. */
async function chainBusy(deps: CalendarImportDeps, centreId: string, email: string) {
  if (!deps.chain) throw new FeedError("unreachable");
  const centre = await deps.db
    .select()
    .from(chainCentre)
    .where(eq(chainCentre.id, centreId))
    .then((rows) => rows[0]);
  if (!centre) throw new FeedError("rejected");
  const span = await window(deps);
  const answer = await callLinked(
    deps.chain,
    centre,
    "chain:staff",
    "staff-busy",
    chainStaffBusySchema,
    {
      query: { email, from: span.from.toISOString(), to: span.to.toISOString() },
    },
  );
  if ("error" in answer) {
    if (answer.code === "not_found") throw new FeedError("not_found");
    throw new FeedError(
      answer.error === "rejected" || answer.error === "not_shared" ? "rejected" : "unreachable",
    );
  }
  const busy = answer.data.busy.map((block) => ({
    startsAt: new Date(block.startsAt),
    endsAt: new Date(block.endsAt),
  }));
  return { span, busy };
}

async function fail(deps: CalendarImportDeps, row: CalendarRow, code: ExternalCalendarError) {
  const now = deps.now();
  await deps.db
    .update(externalCalendar)
    .set({ lastError: code, updatedAt: now })
    .where(currentAttempt(row));
}

/** Reads one feed and updates its copy; errors are recorded on the calendar, not thrown. */
export async function syncExternalCalendar(deps: CalendarImportDeps, row: CalendarRow) {
  try {
    if (row.chainCentreId) {
      const { span, busy } = await chainBusy(
        deps,
        row.chainCentreId,
        open(deps.secret, row.sealedUrl),
      );
      await apply(deps, row, span, busy);
      return null;
    }
    const text = await download(deps, open(deps.secret, row.sealedUrl));
    await applyFeed(deps, row, text);
    return null;
  } catch (error) {
    const code = error instanceof FeedError ? error.code : "unreachable";
    await fail(deps, row, code);
    return code;
  }
}

/* Staff-facing operations ------------------------------------------------------------------ */

async function describe(deps: CalendarImportDeps, staffId: string): Promise<ExternalCalendar[]> {
  const rows = await deps.db
    .select()
    .from(externalCalendar)
    .where(eq(externalCalendar.staffId, staffId))
    .orderBy(asc(externalCalendar.createdAt), asc(externalCalendar.id));
  const now = deps.now();
  const conflicts = rows.length
    ? await deps.db.execute<{ calendar_id: string; n: number }>(sql`
        select t.external_calendar_id as calendar_id, count(distinct a.id)::int as n
        from time_off t
        join appointment a on a.staff_id = t.staff_id and a.deleted_at is null
          and a.status = 'booked' and a.ends_at > ${now.toISOString()}::timestamptz
          and tstzrange(a.starts_at, a.ends_at, '[)') && tstzrange(t.starts_at, t.ends_at, '[)')
        where t.staff_id = ${staffId}::uuid and t.external_calendar_id is not null
          and t.deleted_at is null
        group by 1`)
    : [];
  const counts = new Map([...conflicts].map((c) => [c.calendar_id, Number(c.n)]));
  return rows.map((row) => ({
    id: row.id,
    staffId: row.staffId,
    label: row.label,
    host: row.host,
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
    lastError: (row.lastError as ExternalCalendarError | null) ?? null,
    busyCount: row.busyCount,
    conflicts: counts.get(row.id) ?? 0,
    chainCentreId: row.chainCentreId,
  }));
}

function canManage(p: Principal, staffId: string) {
  try {
    authorizeTimeOffManage(p, staffId);
    return true;
  } catch {
    return false;
  }
}

export async function listExternalCalendars(
  deps: CalendarImportDeps,
  p: Principal,
  staffId: string,
): Promise<ExternalCalendars> {
  authorizeStaffScheduleRead(p, staffId);
  return { calendars: await describe(deps, staffId), canManage: canManage(p, staffId) };
}

async function findOwn(deps: CalendarImportDeps, staffId: string, id: string) {
  const [row] = await deps.db
    .select()
    .from(externalCalendar)
    .where(and(eq(externalCalendar.id, id), eq(externalCalendar.staffId, staffId)));
  if (!row) throw new DomainError("not_found", "Calendar not found");
  return row;
}

const ERROR_MESSAGES: Record<ExternalCalendarError, string> = {
  unreachable: "The calendar address did not answer; check it and try again",
  not_public: "The calendar address must be public on the internet",
  not_calendar: "That address does not return a calendar in iCal format",
  too_large: "The calendar is too large to import",
  rejected: "The calendar address was refused; copy it again from your calendar",
  not_found: "That centre has no professional with this email",
};

export async function connectExternalCalendar(
  deps: CalendarImportDeps,
  p: Principal,
  staffId: string,
  input: ConnectExternalCalendar,
): Promise<ExternalCalendars> {
  authorizeTimeOffManage(p, staffId);
  await requireStaff(deps.db, staffId);
  const url = normaliseAddress(input.url);
  const [{ n } = { n: 0 }] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(externalCalendar)
    .where(and(eq(externalCalendar.staffId, staffId), isNull(externalCalendar.chainCentreId)));
  if (Number(n) >= EXTERNAL_CALENDARS_PER_STAFF)
    throw new DomainError(
      "validation_error",
      `A staff member can import up to ${EXTERNAL_CALENDARS_PER_STAFF} calendars`,
    );
  // Read it first so a wrong address is reported now instead of on the next refresh.
  let text: string;
  try {
    text = await download(deps, url.toString());
  } catch (error) {
    const code = error instanceof FeedError ? error.code : "unreachable";
    throw new DomainError("validation_error", ERROR_MESSAGES[code]);
  }
  const now = deps.now();
  const [row] = await deps.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(externalCalendar)
      .values({
        staffId,
        label: input.label,
        sealedUrl: seal(deps.secret, url.toString()),
        host: url.hostname,
        lastAttemptAt: now,
        createdBy: p.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "external_calendar.connect",
      entity: "external_calendar",
      entityId: inserted[0]?.id ?? null,
      metadata: { staffId, host: url.hostname },
    });
    return inserted;
  });
  if (!row) throw new Error("Calendar insert returned no row");
  await applyFeed(deps, row, text);
  return listExternalCalendars(deps, p, staffId);
}

export async function refreshExternalCalendar(
  deps: CalendarImportDeps,
  p: Principal,
  staffId: string,
  id: string,
): Promise<ExternalCalendars> {
  authorizeTimeOffManage(p, staffId);
  const row = await findOwn(deps, staffId, id);
  const now = deps.now();
  if (!row.lastAttemptAt || now.getTime() - row.lastAttemptAt.getTime() >= MANUAL_THROTTLE_MS) {
    const [claimed] = await deps.db
      .update(externalCalendar)
      .set({ lastAttemptAt: now })
      .where(currentAttempt(row))
      .returning();
    if (claimed) await syncExternalCalendar(deps, claimed);
  }
  return listExternalCalendars(deps, p, staffId);
}

export async function removeExternalCalendar(
  deps: CalendarImportDeps,
  p: Principal,
  staffId: string,
  id: string,
): Promise<ExternalCalendars> {
  authorizeTimeOffManage(p, staffId);
  const row = await findOwn(deps, staffId, id);
  const now = deps.now();
  await deps.db.transaction(async (tx) => {
    await lockCalendars(tx, [staffId]);
    // Upcoming copies disappear; past ones stay as ordinary time off for the record.
    await tx
      .update(timeOff)
      .set({ deletedAt: now })
      .where(
        and(
          eq(timeOff.externalCalendarId, row.id),
          isNull(timeOff.deletedAt),
          gt(timeOff.endsAt, now),
        ),
      );
    await tx.delete(externalCalendar).where(eq(externalCalendar.id, row.id));
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "external_calendar.remove",
      entity: "external_calendar",
      entityId: row.id,
      metadata: { staffId, host: row.host },
    });
  });
  return listExternalCalendars(deps, p, staffId);
}

/* Background refresh ----------------------------------------------------------------------- */

/** Claims the calendars due for a refresh (oldest attempt first) and reads them. */
export async function refreshDueCalendars(deps: CalendarImportDeps, batch = 5) {
  const now = deps.now();
  const due = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(externalCalendar)
      .where(
        or(
          isNull(externalCalendar.lastAttemptAt),
          lt(externalCalendar.lastAttemptAt, new Date(now.getTime() - REFRESH_MS)),
          and(
            isNotNull(externalCalendar.chainCentreId),
            lt(externalCalendar.lastAttemptAt, new Date(now.getTime() - CHAIN_REFRESH_MS)),
          ),
        ),
      )
      .orderBy(sql`${externalCalendar.lastAttemptAt} asc nulls first`, asc(externalCalendar.id))
      .limit(batch)
      .for("update", { skipLocked: true });
    if (!rows.length) return [];
    return tx
      .update(externalCalendar)
      .set({ lastAttemptAt: now })
      .where(
        inArray(
          externalCalendar.id,
          rows.map((row) => row.id),
        ),
      )
      .returning();
  });
  for (const row of due) await syncExternalCalendar(deps, row);
  return due.length;
}

/** Copies this professional's appointments in another centre of the chain as busy times. */
export async function connectChainCalendar(
  deps: CalendarImportDeps,
  p: Principal,
  staffId: string,
  input: ConnectChainCalendar,
): Promise<ExternalCalendars> {
  authorizeTimeOffManage(p, staffId);
  await requireStaff(deps.db, staffId);
  const [centre] = await deps.db
    .select()
    .from(chainCentre)
    .where(eq(chainCentre.id, input.centreId));
  if (!centre) throw new DomainError("not_found", "Centre not found");
  const email = input.email.trim().toLowerCase();
  let read: Awaited<ReturnType<typeof chainBusy>>;
  try {
    read = await chainBusy(deps, centre.id, email);
  } catch (error) {
    const code = error instanceof FeedError ? error.code : "unreachable";
    throw new DomainError(
      "validation_error",
      code === "rejected" ? "That centre's key does not share appointments" : ERROR_MESSAGES[code],
    );
  }
  const now = deps.now();
  const row = await deps.db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(externalCalendar)
      .values({
        staffId,
        label: centre.name.slice(0, 60),
        sealedUrl: seal(deps.secret, email),
        host: new URL(centre.url).host,
        chainCentreId: centre.id,
        lastAttemptAt: now,
        createdBy: p.userId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!inserted)
      throw new DomainError("invalid_state", "This professional is already linked to that centre");
    await recordAudit(tx, {
      actorUserId: p.userId,
      action: "external_calendar.connect_chain",
      entity: "external_calendar",
      entityId: inserted.id,
      metadata: { staffId, centreId: centre.id },
    });
    return inserted;
  });
  await apply(deps, row, read.span, read.busy);
  return listExternalCalendars(deps, p, staffId);
}

/** Before a centre leaves the chain, its upcoming copied times are removed. */
export async function releaseChainCalendars(tx: Tx, centreId: string, now: Date) {
  const rows = await tx
    .select({ id: externalCalendar.id, staffId: externalCalendar.staffId })
    .from(externalCalendar)
    .where(eq(externalCalendar.chainCentreId, centreId));
  if (!rows.length) return;
  await lockCalendars(
    tx,
    rows.map((row) => row.staffId),
  );
  await tx
    .update(timeOff)
    .set({ deletedAt: now })
    .where(
      and(
        inArray(
          timeOff.externalCalendarId,
          rows.map((row) => row.id),
        ),
        isNull(timeOff.deletedAt),
        gt(timeOff.endsAt, now),
      ),
    );
}
