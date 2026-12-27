/**
 * The financial reports as CSV text, copied to paste in a spreadsheet. Amounts are in euros with
 * a dot (`12.50`) and cells are quoted when they hold a separator, a quote or a line break.
 */
import type {
  ReportClientsAtRisk,
  ReportDiscounts,
  ReportFiscal,
  ReportReceivables,
  ReportStaffMethods,
  ReportTips,
} from "@sob/contracts";

type Cell = string | number | null | undefined;

/** One cell: quoted when needed; a leading formula sign is neutralised for spreadsheets. */
export function csvCell(value: Cell): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (typeof value === "string" && /^[=+\-@]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text))
    text = `'${text}`;
  return /[",\n\r;]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csv(rows: readonly (readonly Cell[])[]): string {
  return rows.map((row) => row.map(csvCell).join(",")).join("\n");
}

/** Cents as euros with two decimals and a dot. */
export const csvAmount = (cents: number | null) => (cents === null ? "" : (cents / 100).toFixed(2));

/** Basis points as a percentage: 2100 → 21, 950 → 9.5. */
export const csvRate = (basisPoints: number) => String(basisPoints / 100);

export function fiscalCsv(report: ReportFiscal): string {
  return csv([
    ["rate", "base", "tax", "total", "documents"],
    ...report.rates.map((rate) => [
      csvRate(rate.taxBasisPoints),
      csvAmount(rate.baseCents),
      csvAmount(rate.taxCents),
      csvAmount(rate.totalCents),
      rate.documents,
    ]),
    [
      "total",
      csvAmount(report.totals.baseCents),
      csvAmount(report.totals.taxCents),
      csvAmount(report.totals.totalCents),
      report.totals.documents,
    ],
  ]);
}

/** One row per professional, one column per payment method. */
export function staffMethodsCsv(
  report: ReportStaffMethods,
  unassigned: string,
  label: (method: ReportStaffMethods["methods"][number]) => string,
): string {
  return csv([
    ["professional", ...report.methods.map(label), "total"],
    ...report.rows.map((row) => [
      row.displayName ?? unassigned,
      ...row.netCents.map(csvAmount),
      csvAmount(row.totalCents),
    ]),
  ]);
}

export function tipsCsv(report: ReportTips, unassigned: string): string {
  return csv([
    ["professional", "tips", "receipts", "average"],
    ...report.rows.map((row) => [
      row.displayName ?? unassigned,
      csvAmount(row.tipsCents),
      row.receipts,
      csvAmount(row.averageCents),
    ]),
  ]);
}

export function discountsCsv(report: ReportDiscounts): string {
  return csv([
    ["source", "name", "code", "amount", "count"],
    ...report.bySource.map((row) => [row.source, "", "", csvAmount(row.amountCents), row.count]),
    ...report.byPromotion.map((row) => [
      row.source,
      row.name,
      row.code,
      csvAmount(row.amountCents),
      row.count,
    ]),
  ]);
}

export function receivablesCsv(report: ReportReceivables): string {
  return csv([
    ["kind", "date", "age_days", "bucket", "client", "description", "amount"],
    ...report.rows.map((row) => [
      row.kind,
      row.date,
      row.ageDays,
      row.bucket,
      row.clientName,
      row.description,
      csvAmount(row.amountCents),
    ]),
  ]);
}

export function atRiskCsv(report: ReportClientsAtRisk): string {
  return csv([
    ["client", "visits", "last_visit", "average_interval_days", "days_since", "overdue_days"],
    ...report.clients.map((row) => [
      row.name,
      row.visits,
      row.lastVisit,
      Math.round(row.averageIntervalDays),
      row.daysSinceLastVisit,
      row.overdueDays,
    ]),
  ]);
}
