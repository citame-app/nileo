import {
  CLIENT_LAPSED_DAYS_DEFAULT,
  CLIENT_SEGMENTS,
  CLIENT_SELECTION_MAX,
  type ClientFilter,
  type ClientIdsResponse,
  type ClientLifetime,
  type ClientSegment,
  type ClientSegmentCounts,
} from "@sob/contracts";
import { clientProfile, type Database } from "@sob/db";
import { and, asc, isNull, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../../tx";
import {
  checkoutReportScope,
  externallyCollectedMovement,
  netMovement,
  recordedCheckoutMovements,
} from "../commerce/report-movements";
import { getSalonSettings } from "../settings/service";
import { identifiedClient } from "./anonymous";
import { groupName } from "./groups";

type Connection = Database | Tx;
export type FilterContext = { now: Date; timeZone: string };

const DAY_MS = 86400000;
const identities = sql`(select client_identity_ids(${clientProfile.id}))`;
/** Appointments of the client under any merged identity, aliased as a. */
const clientAppointments = sql`appointment a where a.client_id in ${identities} and a.deleted_at is null`;

const localStart = (date: Temporal.PlainDate, timeZone: string) =>
  new Date(date.toZonedDateTime({ timeZone }).toInstant().epochMilliseconds);
const localToday = ({ now, timeZone }: FilterContext) =>
  Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone).toPlainDate();

/** Predicate over `client_profile` for one automatic group. */
export function segmentSql(
  segment: ClientSegment,
  context: FilterContext,
  lapsedDays = CLIENT_LAPSED_DAYS_DEFAULT,
): SQL {
  const { now } = context;
  switch (segment) {
    case "new":
      return sql`(select min(a.starts_at) from ${clientAppointments} and a.status = 'completed')
        >= ${new Date(now.getTime() - 30 * DAY_MS)}`;
    case "loyal":
      return sql`(select count(distinct coalesce(a.visit_group_id, a.id)) from ${clientAppointments}
        and a.status = 'completed' and a.starts_at <= ${now}
        and a.starts_at >= ${now}::timestamptz - interval '3 months') >= 3`;
    case "birthday": {
      const today = localToday(context);
      const days = Array.from({ length: 7 }, (_, offset) => {
        const date = today.add({ days: offset });
        return `${date.month}-${date.day}`;
      });
      return sql`(${clientProfile.contactDetails} #>> '{birthday,month}') || '-' ||
        (${clientProfile.contactDetails} #>> '{birthday,day}') in (${sql.join(
          days.map((day) => sql`${day}`),
          sql`, `,
        )})`;
    }
    case "lapsed":
      return sql`exists(select 1 from ${clientAppointments} and a.status = 'completed')
        and not exists(select 1 from ${clientAppointments} and a.status <> 'cancelled'
          and a.starts_at >= ${new Date(now.getTime() - lapsedDays * DAY_MS)})`;
    case "never_booked":
      return sql`not exists(select 1 from ${clientAppointments} and a.status <> 'cancelled')`;
    case "today": {
      const today = localToday(context);
      return sql`exists(select 1 from ${clientAppointments} and a.status <> 'cancelled'
        and a.starts_at >= ${localStart(today, context.timeZone)}
        and a.starts_at < ${localStart(today.add({ days: 1 }), context.timeZone)})`;
    }
    case "gift_card":
      return sql`exists(select 1 from gift_card g where g.buyer_client_id in ${identities}
        and g.status = 'active' and g.balance_cents > 0
        and (g.expires_at is null or g.expires_at > ${now}))`;
    case "pass":
      return sql`exists(select 1 from pass_contract p where p.client_id in ${identities}
        and p.status = 'active' and exists(select 1 from pass_period pp where pp.contract_id = p.id
          and pp.status = 'active' and (pp.ends_at is null or pp.ends_at > ${now})))`;
    case "blocked":
      return sql`${clientProfile.bookingAccess} = 'blocked'`;
  }
}

/** "Buscar por reservas": an appointment in the local date range with the chosen details. */
function bookingSql(filter: ClientFilter, context: FilterContext): SQL | undefined {
  const { bookedFrom, bookedTo, serviceId, staffId, appointmentStatus } = filter;
  if (!bookedFrom && !bookedTo && !serviceId && !staffId && !appointmentStatus) return undefined;
  const conditions = [
    appointmentStatus ? sql`a.status = ${appointmentStatus}` : sql`a.status <> 'cancelled'`,
  ];
  if (bookedFrom)
    conditions.push(
      sql`a.starts_at >= ${localStart(Temporal.PlainDate.from(bookedFrom), context.timeZone)}`,
    );
  if (bookedTo)
    conditions.push(
      sql`a.starts_at < ${localStart(
        Temporal.PlainDate.from(bookedTo).add({ days: 1 }),
        context.timeZone,
      )}`,
    );
  if (staffId) conditions.push(sql`a.staff_id = ${staffId}::uuid`);
  if (serviceId)
    conditions.push(
      sql`exists(select 1 from appointment_service s where s.appointment_id = a.id and s.service_id = ${serviceId}::uuid)`,
    );
  return sql`exists(select 1 from ${clientAppointments} and ${sql.join(conditions, sql` and `)})`;
}

/** Every condition of a directory filter, over the `client_profile` table. */
export function clientFilterConditions(
  filter: ClientFilter,
  context: FilterContext,
  search: (term: string | undefined) => SQL | undefined,
): (SQL | undefined)[] {
  return [
    isNull(clientProfile.deletedAt),
    isNull(clientProfile.mergedIntoId),
    identifiedClient(clientProfile.contactDetails),
    search(filter.search),
    filter.tag
      ? sql`exists (select 1 from unnest(${clientProfile.tags}) as client_tag(name)
          where ${groupName} = ${filter.tag})`
      : undefined,
    filter.segment ? segmentSql(filter.segment, context, filter.lapsedDays) : undefined,
    bookingSql(filter, context),
  ];
}

export async function filterContext(db: Connection, now: Date): Promise<FilterContext> {
  return { now, timeZone: (await getSalonSettings(db)).timezone };
}

export async function clientSegmentCounts(
  db: Database,
  now: Date,
  lapsedDays = CLIENT_LAPSED_DAYS_DEFAULT,
): Promise<ClientSegmentCounts> {
  const context = await filterContext(db, now);
  const columns = sql.join(
    CLIENT_SEGMENTS.map(
      (segment) =>
        sql`count(*) filter (where ${segmentSql(segment, context, lapsedDays)})::int as ${sql.identifier(segment)}`,
    ),
    sql`, `,
  );
  const [row] = await db.execute<Record<ClientSegment, number>>(
    sql`select ${columns} from ${clientProfile}
      where ${clientProfile.deletedAt} is null and ${clientProfile.mergedIntoId} is null
        and ${identifiedClient(clientProfile.contactDetails)}`,
  );
  return {
    lapsedDays,
    segments: CLIENT_SEGMENTS.map((segment) => ({
      segment,
      count: Number(row?.[segment] ?? 0),
    })),
  };
}

export async function filteredClientIds(
  db: Database,
  filter: ClientFilter,
  now: Date,
  search: (term: string | undefined) => SQL | undefined,
): Promise<ClientIdsResponse> {
  const context = await filterContext(db, now);
  const where = and(...clientFilterConditions(filter, context, search));
  const [rows, [total]] = await Promise.all([
    db
      .select({ id: clientProfile.id })
      .from(clientProfile)
      .where(where)
      .orderBy(asc(sql`lower(${clientProfile.name})`), asc(clientProfile.id))
      .limit(CLIENT_SELECTION_MAX),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(clientProfile)
      .where(where),
  ]);
  return { ids: rows.map((row) => row.id), total: Number(total?.n ?? 0) };
}

/** Completed visits and lifetime net collection, under the client's current identity. */
export async function clientLifetime(
  db: Database,
  id: string,
  includeMoney: boolean,
): Promise<ClientLifetime> {
  const [visits] = await db.execute<{ visits: number }>(sql`
    select count(distinct coalesce(a.visit_group_id, a.id))::int as visits from appointment a
    where a.client_id in (select client_identity_ids(${id}::uuid))
      and a.deleted_at is null and a.status = 'completed'`);
  if (!includeMoney) return { visits: Number(visits?.visits ?? 0), netCents: null };
  const [money] = await db.execute<{ cents: string | number | null }>(sql`
    select ${netMovement} as cents
    from (${recordedCheckoutMovements(
      "-infinity",
      "infinity",
      checkoutReportScope(undefined, id),
    )}) movements
    where ${externallyCollectedMovement}`);
  return { visits: Number(visits?.visits ?? 0), netCents: Number(money?.cents ?? 0) };
}
