/**
 * The periods the business reports cover: today, this week, this month or chosen dates, all as
 * salon-local calendar dates (both ends inclusive, as `/admin/reports` takes them), and the period
 * of the same length just before, which a report compares against.
 */
import { REPORT_MAX_DAYS } from "@sob/contracts";
import { addDays, startOfWeek } from "../../format";

export type PeriodKind = "today" | "week" | "month" | "custom";

export interface Range {
  from: string;
  to: string;
}

export interface Period extends Range {
  kind: PeriodKind;
}

const pad = (n: number) => String(n).padStart(2, "0");
const lastDayOfMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Calendar days from `from` to `to`, both counted. */
export function daysIn(range: Range): number {
  return (
    (Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86_400_000 + 1
  );
}

/** The range of a preset around the salon's `today`. */
export function presetRange(kind: Exclude<PeriodKind, "custom">, today: string): Range {
  switch (kind) {
    case "today":
      return { from: today, to: today };
    case "week": {
      const monday = startOfWeek(today);
      return { from: monday, to: addDays(monday, 6) };
    }
    case "month": {
      const year = Number(today.slice(0, 4));
      const month = Number(today.slice(5, 7));
      return {
        from: `${year}-${pad(month)}-01`,
        to: `${year}-${pad(month)}-${pad(lastDayOfMonth(year, month))}`,
      };
    }
  }
}

/** The period a report compares with: the previous week or month, or the same number of days before. */
export function previousRange(period: Period): Range {
  if (period.kind === "month") {
    const year = Number(period.from.slice(0, 4));
    const month = Number(period.from.slice(5, 7));
    const y = month === 1 ? year - 1 : year;
    const m = month === 1 ? 12 : month - 1;
    return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDayOfMonth(y, m))}` };
  }
  const days = daysIn(period);
  return { from: addDays(period.from, -days), to: addDays(period.from, -1) };
}

/** Why a chosen range cannot be reported, or null when it can. */
export function rangeProblem(range: Range): "order" | "tooLong" | null {
  if (range.to < range.from) return "order";
  if (daysIn(range) > REPORT_MAX_DAYS) return "tooLong";
  return null;
}

/**
 * The change from `before` to `now` as a fraction (0.25 is +25 %), or null when there is nothing
 * to compare with (no value before, or one of them unknown).
 */
export function change(now: number | null | undefined, before: number | null | undefined) {
  if (now === null || now === undefined || before === null || before === undefined) return null;
  if (before === 0) return now === 0 ? 0 : null;
  return (now - before) / Math.abs(before);
}

/**
 * Euros typed by a person as integer cents: "12,50", "12.5", "1.234,56" and "1234" all work. Null
 * when it is not an amount (or has more than two decimals).
 */
export function parseCents(text: string): number | null {
  let value = text.trim().replace(/\s|€/g, "");
  if (!value) return null;
  const comma = value.lastIndexOf(",");
  const dot = value.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    // The last separator is the decimal one; the other groups thousands.
    value = comma > dot ? value.replace(/\./g, "").replace(",", ".") : value.replace(/,/g, "");
  } else if (comma >= 0) {
    value = value.replace(",", ".");
  } else if (dot >= 0 && /^\d{1,3}(\.\d{3})+$/.test(value)) {
    // "1.234" in Spanish is a thousand and something, not one and a bit.
    value = value.replace(/\./g, "");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const [units, decimals = ""] = value.split(".") as [string, string?];
  const cents = Number(units) * 100 + Number(decimals.padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** A whole percentage typed by a person ("12", "12,5") as basis points, or null. */
export function parseBasisPoints(text: string): number | null {
  const value = text.trim().replace("%", "").replace(",", ".").trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) return null;
  const points = Math.round(Number(value) * 100);
  return points >= 0 && points <= 10000 ? points : null;
}

/** A unit count typed by a person, or null. */
export function parseQuantity(text: string): number | null {
  const value = text.trim();
  if (!/^\d{1,9}$/.test(value)) return null;
  return Number(value);
}
