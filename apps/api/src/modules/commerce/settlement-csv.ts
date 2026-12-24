/**
 * Reads a bank or provider settlement file (Redsys "Consulta de operaciones", Addon Payments
 * settlement report, or a bank statement export) well enough to match its rows with Nileo's
 * online payments by order number. Columns are found by their header, whatever their order.
 */
export interface SettlementLine {
  /** 1-based line of the file. */
  line: number;
  order: string;
  date: string | null;
  amountCents: number | null;
}

const ORDER_HEADER = /pedido|order|n[uú]m(ero)?\.?\s*(de\s*)?operaci|referencia|reference/i;
const AMOUNT_HEADER = /importe|amount|cantidad|total/i;
const DATE_HEADER = /fecha|date/i;
/** Every Nileo order: four digits then up to eight letters or digits. */
const ORDER_VALUE = /^\d{4}[A-Za-z0-9]{0,8}$/;

/** Splits one CSV line, honouring double quotes and doubled quotes inside them. */
export function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) {
      cells.push(cell.trim());
      cell = "";
    } else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

/** The delimiter used most in the header line: semicolon, tab or comma. */
export function detectDelimiter(header: string): string {
  const counts = [";", "\t", ","].map((d) => [d, header.split(d).length - 1] as const);
  return counts.reduce((best, next) => (next[1] > best[1] ? next : best))[0];
}

/**
 * An amount in euros as written by Spanish or English exports ("1.234,56", "1,234.56", "12,5",
 * "-3.00 EUR") in cents; null when it is not a number.
 */
export function parseAmountCents(raw: string): number | null {
  let text = raw.replace(/[€\s]|EUR/gi, "");
  if (!text) return null;
  const negative = text.startsWith("-") || (text.startsWith("(") && text.endsWith(")"));
  text = text.replace(/^[-(]|\)$/g, "");
  const lastComma = text.lastIndexOf(",");
  const lastDot = text.lastIndexOf(".");
  if (lastComma > lastDot) text = text.replace(/\./g, "").replace(",", ".");
  else text = text.replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [units = "0", decimals = ""] = text.split(".");
  const cents = Number(units) * 100 + Number(decimals.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

/** A date as dd/mm/yyyy, dd-mm-yyyy or yyyy-mm-dd, as an ISO date; null otherwise. */
export function parseSettlementDate(raw: string): string | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(raw);
  if (!local) return null;
  const [, d = "", m = "", y = ""] = local;
  const year = y.length === 2 ? `20${y}` : y;
  return `${year}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

export class SettlementFileError extends Error {}

/** Rows of the file that carry a Nileo-shaped order number. */
export function parseSettlementCsv(csv: string): SettlementLine[] {
  const lines = csv.replace(/^﻿/, "").split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => ORDER_HEADER.test(line));
  if (headerIndex < 0) throw new SettlementFileError("The file has no order or reference column");
  const header = lines[headerIndex] ?? "";
  const delimiter = detectDelimiter(header);
  const columns = splitCsvLine(header, delimiter);
  const orderColumn = columns.findIndex((name) => ORDER_HEADER.test(name));
  // Prefer a euro amount column over the original currency when both exist.
  const amountColumns = columns
    .map((name, index) => [name, index] as const)
    .filter(([name]) => AMOUNT_HEADER.test(name));
  const amountColumn =
    amountColumns.find(([name]) => /eur/i.test(name))?.[1] ?? amountColumns[0]?.[1] ?? -1;
  const dateColumn = columns.findIndex((name) => DATE_HEADER.test(name));
  const rows: SettlementLine[] = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    const text = lines[i];
    if (!text?.trim()) continue;
    const cells = splitCsvLine(text, delimiter);
    const order = (cells[orderColumn] ?? "").replace(/^'/, "").trim();
    if (!ORDER_VALUE.test(order)) continue;
    rows.push({
      line: i + 1,
      order,
      date: dateColumn >= 0 ? parseSettlementDate(cells[dateColumn] ?? "") : null,
      amountCents: amountColumn >= 0 ? parseAmountCents(cells[amountColumn] ?? "") : null,
    });
  }
  return rows;
}
