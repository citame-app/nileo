import {
  CALENDAR_MAX_DAYS,
  needsFinalPrice,
  type ReportQuery,
  type ReportReceivableRow,
  type ReportReceivables,
  receivableBucketOf,
  receivableBuckets,
} from "@sob/contracts";
import type { Database } from "@sob/db";
import { sql } from "drizzle-orm";
import type { Principal } from "../../auth/principal";
import { unpaidAppointments } from "../commerce/unpaid";
import { reportDateScope } from "./service";

type UnpaidRow = Awaited<ReturnType<typeof unpaidAppointments>>["appointments"][number];

/** What is still owed on a past appointment, or null while its final price is unknown. */
export function appointmentDue(row: UnpaidRow): number | null {
  if (row.receiptBalance) return row.receiptBalance.balanceCents;
  if (row.externalBalance) return row.externalBalance.dueInCitameCents;
  if (row.services.some((s) => s.sourceUnpriced || needsFinalPrice(s.priceType))) return null;
  return row.services.reduce((sum, s) => sum + s.priceCents + (s.peakSurchargeCents ?? 0), 0);
}

const localDate = (instant: string, timezone: string) =>
  Temporal.Instant.from(instant).toZonedDateTimeISO(timezone).toPlainDate();

/**
 * Everything in "Por cobrar" for past appointments in the period: visits without a full
 * payment (same rules as the counter list) and pending cancellation or no-show fees, aged from
 * the appointment date.
 */
export async function reportReceivables(
  db: Database,
  query: ReportQuery,
  principal: Principal,
  now: Date,
): Promise<ReportReceivables> {
  const { timezone, fromAt } = await reportDateScope(db, query);
  const today = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(timezone)
    .toPlainDate();
  const to =
    Temporal.PlainDate.compare(Temporal.PlainDate.from(query.to), today) > 0
      ? today
      : Temporal.PlainDate.from(query.to);
  const rows: ReportReceivableRow[] = [];
  const age = (date: Temporal.PlainDate) => Math.max(0, date.until(today).days);
  let start = Temporal.PlainDate.from(query.from);
  while (Temporal.PlainDate.compare(start, to) <= 0) {
    const last = start.add({ days: CALENDAR_MAX_DAYS - 1 });
    const end = Temporal.PlainDate.compare(last, to) > 0 ? to : last;
    const window = {
      from: new Date(start.toZonedDateTime(timezone).epochMilliseconds).toISOString(),
      to: new Date(end.add({ days: 1 }).toZonedDateTime(timezone).epochMilliseconds).toISOString(),
      ...(query.staffId ? { staffIds: [query.staffId] } : {}),
    };
    const unpaid = await unpaidAppointments(db, window, principal);
    for (const row of unpaid.appointments) {
      if (Date.parse(row.startsAt) >= now.getTime() || row.status === "no_show") continue;
      if (row.receiptRestricted) continue;
      const date = localDate(row.startsAt, timezone);
      rows.push({
        kind: "appointment",
        id: row.id,
        appointmentId: row.id,
        clientId: row.clientId,
        clientName: row.clientName,
        staffId: row.staffId,
        date: date.toString(),
        ageDays: age(date),
        bucket: receivableBucketOf(age(date)),
        amountCents: appointmentDue(row),
        description: row.serviceNames.join(", "),
      });
    }
    start = end.add({ days: 1 });
  }
  const toAt = new Date(to.add({ days: 1 }).toZonedDateTime(timezone).epochMilliseconds);
  const staff = query.staffId ? sql`and f.staff_id = ${query.staffId}::uuid` : sql``;
  const fees = await db.execute<{
    id: string;
    appointment_id: string;
    client_id: string;
    client_name: string;
    staff_id: string | null;
    starts_at: string | Date;
    kind: "late_cancellation" | "no_show";
    amount_cents: number;
  }>(sql`
    select f.id, f.appointment_id, cp.id as client_id, cp.name as client_name, f.staff_id,
      a.starts_at, f.kind, f.amount_cents
    from cancellation_fee f
    join appointment a on a.id = f.appointment_id
    join client_profile cp on cp.id = client_root_id(f.client_id)
    left join checkout c on c.id = f.checkout_id
    where f.status <> 'waived'
      and (c.id is null or c.status::text not in ('paid', 'partially_refunded', 'refunded'))
      and a.starts_at >= ${fromAt}::timestamptz and a.starts_at < ${toAt.toISOString()}::timestamptz
      and a.starts_at < ${now.toISOString()}::timestamptz ${staff}
    order by a.starts_at, f.id
  `);
  for (const fee of fees) {
    const date = localDate(new Date(fee.starts_at).toISOString(), timezone);
    rows.push({
      kind: "cancellation_fee",
      id: fee.id,
      appointmentId: fee.appointment_id,
      clientId: fee.client_id,
      clientName: fee.client_name,
      staffId: fee.staff_id,
      date: date.toString(),
      ageDays: age(date),
      bucket: receivableBucketOf(age(date)),
      amountCents: fee.amount_cents,
      description: fee.kind,
    });
  }
  rows.sort((a, b) => b.ageDays - a.ageDays || a.clientName.localeCompare(b.clientName));
  return {
    asOf: today.toString(),
    from: query.from,
    to: to.toString(),
    totalCents: rows.reduce((sum, row) => sum + (row.amountCents ?? 0), 0),
    unknownAmounts: rows.filter((row) => row.amountCents === null).length,
    buckets: receivableBuckets.map((bucket) => {
      const items = rows.filter((row) => row.bucket === bucket);
      return {
        bucket,
        amountCents: items.reduce((sum, row) => sum + (row.amountCents ?? 0), 0),
        items: items.length,
      };
    }),
    rows,
  };
}
