import type { ReportTrend, ReportTrendQuery } from "@sob/contracts";
import type { Database } from "@sob/db";
import { sql } from "drizzle-orm";
import { reportRevenueForecast } from "../accounting/revenue-forecast";
import {
  checkoutReportScope,
  externallyCollectedMovement,
  netMovement,
  recordedCheckoutMovements,
} from "../commerce/report-movements";
import { getSalonSettings } from "../settings/service";
import { requireStaff } from "../staff/admin";

const monthStart = (month: string, timezone: string) =>
  new Date(Temporal.PlainDate.from(`${month}-01`).toZonedDateTime(timezone).epochMilliseconds);

/** The twelve months ending at `last`, oldest first. */
export function trendMonths(last: string) {
  const end = Temporal.PlainYearMonth.from(last);
  return Array.from({ length: 12 }, (_, i) => end.subtract({ months: 11 - i }).toString());
}

/**
 * Twelve months of appointments (not cancelled) and net collections, by salon-local month.
 * The current month counts what already happened; its forecast adds the appointments still
 * booked until the month ends and their value (run rate), as the revenue forecast prices them.
 */
export async function reportTrend(
  db: Database,
  query: ReportTrendQuery,
  includeMoney: boolean,
  now: Date,
): Promise<ReportTrend> {
  const { timezone } = await getSalonSettings(db);
  if (query.staffId) await requireStaff(db, query.staffId);
  const current = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(timezone)
    .toPlainDate()
    .toPlainYearMonth()
    .toString();
  const last = query.month && query.month < current ? query.month : current;
  const months = trendMonths(last);
  const bounds = [...months, Temporal.PlainYearMonth.from(last).add({ months: 1 }).toString()].map(
    (month) => monthStart(month, timezone),
  );
  const fromAt = bounds[0] as Date;
  const endAt = bounds[12] as Date;
  const toAt = endAt > now ? now : endAt;
  const onlyStaff = query.staffId ? sql`and a.staff_id = ${query.staffId}::uuid` : sql``;
  const scope = checkoutReportScope(query.staffId);
  return db.transaction(
    async (tx) => {
      const counts = await tx.execute<{ month: string; appointments: number; completed: number }>(
        sql`
        select to_char(a.starts_at at time zone ${timezone}, 'YYYY-MM') as month,
          count(*)::int as appointments,
          count(*) filter (where a.status = 'completed')::int as completed
        from appointment a
        where a.deleted_at is null and a.status <> 'cancelled'
          and a.starts_at >= ${fromAt.toISOString()}::timestamptz
          and a.starts_at < ${toAt.toISOString()}::timestamptz ${onlyStaff}
        group by 1`,
      );
      const byMonth = new Map(counts.map((row) => [row.month, row]));
      const net = new Map<string, number>();
      if (includeMoney) {
        const parts = months.map((month, i) => {
          const start = (bounds[i] as Date).toISOString();
          const end = (bounds[i + 1] as Date).toISOString();
          return sql`select ${month}::text as month, (
            select coalesce(${netMovement}, 0)::bigint
            from (${recordedCheckoutMovements(start, end, scope)}) movements
            where ${externallyCollectedMovement}) as net`;
        });
        const rows = await tx.execute<{ month: string; net: string | number }>(
          sql.join(parts, sql` union all `),
        );
        for (const row of rows) net.set(row.month, Number(row.net));
      }
      const series = months.map((month) => ({
        month,
        appointments: byMonth.get(month)?.appointments ?? 0,
        completed: byMonth.get(month)?.completed ?? 0,
        netCollectedCents: includeMoney ? (net.get(month) ?? 0) : null,
      }));
      if (last !== current) return { timezone, months: series, forecast: null };
      const [booked] = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from appointment a
        where a.deleted_at is null and a.status = 'booked'
          and a.starts_at >= ${now.toISOString()}::timestamptz
          and a.starts_at < ${endAt.toISOString()}::timestamptz ${onlyStaff}`);
      const so = series[11];
      const value = includeMoney
        ? await reportRevenueForecast(tx, {
            fromAt: now,
            toAt: endAt,
            timezone,
            staffId: query.staffId,
            asOf: now,
          })
        : null;
      const bookedValueCents = value
        ? (value.totals.find((total) => total.currency === "EUR")?.amountCents ?? 0)
        : null;
      return {
        timezone,
        months: series,
        forecast: {
          month: current,
          appointments: (so?.appointments ?? 0) + (booked?.n ?? 0),
          netCollectedCents:
            bookedValueCents === null ? null : (so?.netCollectedCents ?? 0) + bookedValueCents,
          bookedValueCents,
          pendingPriceAppointments: value?.pendingPriceLines ?? 0,
        },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
