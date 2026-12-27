import {
  CLIENT_AT_RISK_FACTOR,
  CLIENT_AT_RISK_MIN_VISITS,
  REPORT_AT_RISK_LIMIT,
  type ReportClientsAtRisk,
  type ReportWaitlistLead,
} from "@sob/contracts";
import type { Database } from "@sob/db";
import { sql } from "drizzle-orm";
import { identifiedClient } from "../clients/anonymous";
import { getSalonSettings } from "../settings/service";

const day = (value: Date | string) =>
  typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);

/**
 * Clients overdue for a visit: at least two completed visits (counted once per local day, by
 * directory identity), no booked appointment ahead, and more days since the last visit than
 * 1.5 × their own average interval. Waitlist leads: open entries whose client has not booked
 * anything since joining the list.
 */
export async function reportClientsAtRisk(db: Database, now: Date): Promise<ReportClientsAtRisk> {
  const { timezone } = await getSalonSettings(db);
  const asOf = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(timezone)
    .toPlainDate()
    .toString();
  const at = now.toISOString();
  return db.transaction(
    async (tx) => {
      const clients = await tx.execute<{
        client_id: string;
        name: string;
        visits: number;
        first_visit: string | Date;
        last_visit: string | Date;
        average: string | number;
        since: number;
        overdue: string | number;
        total: number;
      }>(sql`
        with visits as (
          select client_root_id(a.client_id) as client_id,
            (a.starts_at at time zone ${timezone})::date as day
          from appointment a
          where a.deleted_at is null and a.status = 'completed' and a.starts_at < ${at}::timestamptz
          group by 1, 2
        ), future as (
          select distinct client_root_id(a.client_id) as client_id from appointment a
          where a.deleted_at is null and a.status = 'booked' and a.starts_at >= ${at}::timestamptz
        ), scored as (
          select v.client_id, count(*)::int as visits, min(v.day) as first_visit,
            max(v.day) as last_visit,
            (max(v.day) - min(v.day))::numeric / (count(*) - 1) as average,
            (${asOf}::date - max(v.day))::int as since
          from visits v
          where not exists (select 1 from future f where f.client_id = v.client_id)
          group by v.client_id
          having count(*) >= ${CLIENT_AT_RISK_MIN_VISITS}
        )
        select s.client_id, cp.name, s.visits, s.first_visit::text as first_visit,
          s.last_visit::text as last_visit, round(s.average, 1) as average, s.since,
          ceil(s.since - s.average * ${CLIENT_AT_RISK_FACTOR}) as overdue,
          count(*) over ()::int as total
        from scored s join client_profile cp on cp.id = s.client_id
        where cp.deleted_at is null and ${identifiedClient(sql`cp.contact_details`)}
          and s.since > s.average * ${CLIENT_AT_RISK_FACTOR}
        order by s.since - s.average * ${CLIENT_AT_RISK_FACTOR} desc, cp.name, s.client_id
        limit ${REPORT_AT_RISK_LIMIT}
      `);
      const leads = await tx.execute<{
        id: string;
        client_id: string;
        name: string;
        service_names: string[];
        from_date: string | Date;
        to_date: string | Date;
        state: ReportWaitlistLead["state"];
        created_at: string | Date;
        total: number;
      }>(sql`
        select w.id, cp.id as client_id, cp.name, w.service_names, w.from_date::text as from_date,
          w.to_date::text as to_date, w.state, w.created_at, count(*) over ()::int as total
        from waitlist_entry w
        join client_profile cp on cp.id = client_root_id(w.client_id)
        where w.state in ('waiting', 'offered', 'expired', 'unavailable') and cp.deleted_at is null
          and not exists (
            select 1 from appointment a
            where a.client_id in (select client_identity_ids(cp.id))
              and a.deleted_at is null and a.status <> 'cancelled' and a.created_at > w.created_at
          )
        order by w.created_at desc, w.id
        limit ${REPORT_AT_RISK_LIMIT}
      `);
      return {
        asOf,
        factor: CLIENT_AT_RISK_FACTOR,
        minVisits: CLIENT_AT_RISK_MIN_VISITS,
        clients: clients.map((row) => ({
          clientId: row.client_id,
          name: row.name,
          visits: row.visits,
          firstVisit: day(row.first_visit),
          lastVisit: day(row.last_visit),
          averageIntervalDays: Number(row.average),
          daysSinceLastVisit: row.since,
          overdueDays: Math.max(0, Number(row.overdue)),
        })),
        clientsTotal: clients[0]?.total ?? 0,
        waitlist: leads.map((row) => ({
          entryId: row.id,
          clientId: row.client_id,
          name: row.name,
          serviceNames: row.service_names,
          fromDate: day(row.from_date),
          toDate: day(row.to_date),
          state: row.state,
          createdAt: new Date(row.created_at).toISOString(),
        })),
        waitlistTotal: leads[0]?.total ?? 0,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
