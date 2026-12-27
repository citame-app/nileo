import type {
  ReportClientRanking,
  ReportClientRankingQuery,
  ReportClientRankingRow,
} from "@sob/contracts";
import type { Database } from "@sob/db";
import { sql } from "drizzle-orm";
import { streamCsv } from "../../csv";
import type { Tx } from "../../tx";
import { identifiedClient } from "../clients/anonymous";
import {
  checkoutReportScope,
  externallyCollectedMovement,
  netMovement,
  recordedCheckoutMovements,
} from "../commerce/report-movements";
import { completedClientVisitScope, visitedClientIdentity } from "./client-visits";
import { reportDateScope } from "./service";

const PAGE_SIZE = 25;

/**
 * Every client with a completed visit or a net collection in the period, under their current
 * identity after merges. Same sources as the client report's top collections.
 */
async function rankingSource(tx: Tx | Database, query: ReportClientRankingQuery) {
  const { timezone, fromAt, toAt, onlyStaff } = await reportDateScope(tx, query);
  const order =
    query.sort === "visits"
      ? sql`visits desc, net_cents desc, profile.name, profile.id`
      : sql`net_cents desc, visits desc, profile.name, profile.id`;
  return sql`
    with visits as (
      select ${visitedClientIdentity} as profile_id,
        count(distinct (a.visit_group_id, case when a.visit_group_id is null then a.id end))::int
          as visits,
        max(a.starts_at) as last_at
      from appointment a
      where ${completedClientVisitScope({ fromAt, toAt, onlyStaff })}
      group by 1
    ), by_record as (
      select client_id, ${netMovement} as cents
      from (${recordedCheckoutMovements(fromAt, toAt, checkoutReportScope(query.staffId))}) movements
      where client_id is not null and ${externallyCollectedMovement}
      group by client_id
    ), collections as (
      select client_root_id(client_id) as profile_id, sum(cents)::bigint as net_cents
      from by_record group by 1
    ), combined as (
      select coalesce(v.profile_id, c.profile_id) as profile_id,
        coalesce(v.visits, 0) as visits, coalesce(c.net_cents, 0) as net_cents, v.last_at
      from visits v full join collections c on c.profile_id = v.profile_id
    )
    select row_number() over (order by ${order})::int as rank,
      profile.id as "clientId", profile.name, combined.visits,
      combined.net_cents::bigint as "netCents",
      case when combined.visits > 0
        then round(combined.net_cents::numeric / combined.visits)::bigint end as "averageCents",
      (combined.last_at at time zone ${timezone})::date::text as "lastVisit"
    from combined join client_profile profile on profile.id = combined.profile_id
    where profile.deleted_at is null and ${identifiedClient(sql`profile.contact_details`)}
      and (combined.visits > 0 or combined.net_cents <> 0)
    order by ${order}`;
}

type RawRow = Omit<ReportClientRankingRow, "netCents" | "averageCents"> & {
  netCents: string | number;
  averageCents: string | number | null;
};
const parse = (row: RawRow): ReportClientRankingRow => ({
  ...row,
  netCents: Number(row.netCents),
  averageCents: row.averageCents === null ? null : Number(row.averageCents),
});

async function readRows(
  tx: Tx | Database,
  source: ReturnType<typeof sql>,
  limit: number,
  offset: number,
) {
  const rows = (await tx.execute(
    sql`select * from (${source}) ranked limit ${limit} offset ${offset}`,
  )) as unknown as RawRow[];
  return rows.map(parse);
}

export function reportClientRanking(
  db: Database,
  query: ReportClientRankingQuery,
): Promise<ReportClientRanking> {
  return db.transaction(
    async (tx) => {
      const source = await rankingSource(tx, query);
      const [counted] = await tx.execute<{ total: number }>(
        sql`select count(*)::int as total from (${source}) ranked`,
      );
      const total = Number(counted?.total ?? 0);
      const page = Math.min(query.page, Math.max(1, Math.ceil(total / PAGE_SIZE)));
      const rows = await readRows(tx, source, PAGE_SIZE, (page - 1) * PAGE_SIZE);
      return { rows, total, page, pageSize: PAGE_SIZE, sort: query.sort };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function reportClientRankingCsv(
  db: Database,
  query: ReportClientRankingQuery,
  headOnly: boolean,
) {
  const euros = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));
  return streamCsv<ReportClientRankingRow>(db, {
    filename: `client-ranking-${query.sort}-${query.from}-${query.to}.csv`,
    headOnly,
    columns: [
      "rank",
      "client_id",
      "client",
      "completed_visits",
      "net_collections_eur",
      "average_per_visit_eur",
      "last_visit",
    ],
    // Ranks are stable within the export's snapshot, so the last rank is the cursor.
    readBatch: async (tx, cursor, limit) =>
      readRows(tx, await rankingSource(tx, query), limit, cursor?.rank ?? 0),
    cells: (row) => [
      row.rank,
      row.clientId,
      row.name,
      row.visits,
      euros(row.netCents),
      euros(row.averageCents),
      row.lastVisit ?? "",
    ],
  });
}
