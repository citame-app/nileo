import type {
  ReportClientsAtRisk,
  ReportDiscounts,
  ReportFiscal,
  ReportReceivables,
  ReportStaffMethods,
  ReportTips,
  ReportTrend,
} from "@sob/contracts";
import { addDaysLocal } from "~/lib/format";

type Rows = (string | number | null)[][];

const dayCount = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/** The period of the same length that ends the day before `from`. */
export function previousRange(range: { from: string; to: string }) {
  const days = dayCount(range.from, range.to);
  return { from: addDaysLocal(range.from, -days), to: addDaysLocal(range.from, -1) };
}

/** Relative change; null when there is nothing to compare with. */
export function percentChange(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return (current - previous) / Math.abs(previous);
}

export function formatChange(change: number | null, locale: string): string | null {
  if (change === null) return null;
  const text = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 0,
    signDisplay: "exceptZero",
  }).format(change);
  return text;
}

export const vatRate = (basisPoints: number) => `${basisPoints / 100}`;

export function fiscalCsv(report: ReportFiscal): Rows {
  return [
    ["from", "to", "source"],
    [report.from, report.to, report.source],
    [],
    ["vat_rate_percent", "taxable_base_cents", "vat_cents", "total_cents", "documents", "currency"],
    ...report.rates.map((r) => [
      vatRate(r.taxBasisPoints),
      r.baseCents,
      r.taxCents,
      r.totalCents,
      r.documents,
      "EUR",
    ]),
    [
      "total",
      report.totals.baseCents,
      report.totals.taxCents,
      report.totals.totalCents,
      report.totals.documents,
      "EUR",
    ],
    [],
    ["document_kind", "taxable_base_cents", "vat_cents", "total_cents", "documents", "currency"],
    ...report.byKind.map((k) => [
      k.kind,
      k.baseCents,
      k.taxCents,
      k.totalCents,
      k.documents,
      "EUR",
    ]),
    ["replacement_invoices_not_added", "", "", "", report.replacements, ""],
  ];
}

/** One line per professional and method, which spreadsheets can pivot either way. */
export function staffMethodsCsv(
  report: ReportStaffMethods,
  methodName: (method: ReportStaffMethods["methods"][number]) => string,
): Rows {
  return [
    ["from", "to", "staff_id", "professional", "method", "net_cents", "currency"],
    ...report.rows.flatMap((row) =>
      report.methods.map((method, index) => [
        report.from,
        report.to,
        row.staffId,
        row.displayName,
        methodName(method),
        row.netCents[index] ?? 0,
        "EUR",
      ]),
    ),
  ];
}

export function tipsCsv(report: ReportTips): Rows {
  return [
    [
      "from",
      "to",
      "staff_id",
      "professional",
      "tips_cents",
      "receipts",
      "average_cents",
      "currency",
    ],
    ...report.rows.map((r) => [
      report.from,
      report.to,
      r.staffId,
      r.displayName,
      r.tipsCents,
      r.receipts,
      r.averageCents,
      "EUR",
    ]),
  ];
}

export function discountsCsv(report: ReportDiscounts): Rows {
  return [
    ["from", "to"],
    [report.from, report.to],
    [],
    ["source", "amount_cents", "receipts", "currency"],
    ...report.bySource.map((r) => [r.source, r.amountCents, r.count, "EUR"]),
    [],
    ["source", "name", "code", "amount_cents", "receipts", "currency"],
    ...report.byPromotion.map((r) => [r.source, r.name, r.code, r.amountCents, r.count, "EUR"]),
    [],
    ["staff_id", "professional", "amount_cents", "lines", "currency"],
    ...report.byStaff.map((r) => [r.staffId, r.displayName, r.amountCents, r.count, "EUR"]),
    [],
    ["kind", "item_id", "name", "amount_cents", "lines", "currency"],
    ...report.byItem.map((r) => [r.kind, r.itemId, r.name, r.amountCents, r.count, "EUR"]),
  ];
}

export function receivablesCsv(report: ReportReceivables): Rows {
  return [
    ["as_of", "from", "to"],
    [report.asOf, report.from, report.to],
    [],
    ["bucket_days", "amount_cents", "items", "currency"],
    ...report.buckets.map((b) => [b.bucket, b.amountCents, b.items, "EUR"]),
    [],
    [
      "kind",
      "date",
      "age_days",
      "bucket_days",
      "client_id",
      "client",
      "staff_id",
      "description",
      "amount_cents",
      "currency",
      "appointment_id",
    ],
    ...report.rows.map((r) => [
      r.kind,
      r.date,
      r.ageDays,
      r.bucket,
      r.clientId,
      r.clientName,
      r.staffId,
      r.description,
      r.amountCents,
      "EUR",
      r.appointmentId,
    ]),
  ];
}

export function atRiskCsv(report: ReportClientsAtRisk): Rows {
  return [
    [
      "client_id",
      "client",
      "visits",
      "first_visit",
      "last_visit",
      "average_interval_days",
      "days_since_last_visit",
      "overdue_days",
    ],
    ...report.clients.map((r) => [
      r.clientId,
      r.name,
      r.visits,
      r.firstVisit,
      r.lastVisit,
      r.averageIntervalDays,
      r.daysSinceLastVisit,
      r.overdueDays,
    ]),
    [],
    ["waitlist_entry_id", "client_id", "client", "services", "from", "to", "state", "joined_at"],
    ...report.waitlist.map((r) => [
      r.entryId,
      r.clientId,
      r.name,
      r.serviceNames.join(", "),
      r.fromDate,
      r.toDate,
      r.state,
      r.createdAt,
    ]),
  ];
}

/**
 * Chart points: one per month. The forecast series starts at the previous month's actual value
 * so the dashed line continues the solid one into the current month.
 */
export function trendPoints(trend: ReportTrend) {
  const forecastAt = trend.forecast
    ? trend.months.findIndex((m) => m.month === trend.forecast?.month)
    : -1;
  const money = (cents: number | null | undefined) =>
    cents === null || cents === undefined ? null : cents / 100;
  return trend.months.map((m, i) => {
    const forecast = i === forecastAt ? trend.forecast : null;
    const bridge = forecastAt > 0 && i === forecastAt - 1;
    return {
      month: m.month,
      appointments: m.appointments,
      netCollected: money(m.netCollectedCents),
      forecastAppointments: forecast ? forecast.appointments : bridge ? m.appointments : null,
      forecastNetCollected: forecast
        ? money(forecast.netCollectedCents)
        : bridge
          ? money(m.netCollectedCents)
          : null,
    };
  });
}
