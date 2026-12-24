import { constraintError, type Value, type WorkerSql } from "./storage";

const identityColumns = {
  purchase_order: "number",
  stock_receipt: "number",
  stock_take: "number",
  fiscal_b2b: "seq",
} as const;
type Series = keyof typeof identityColumns;
const maxNumber = 2_147_483_647;

export function identityColumn(table: string) {
  return Object.hasOwn(identityColumns, table) ? identityColumns[table as Series] : undefined;
}

function seriesState(sql: WorkerSql, table: Series) {
  const column = identityColumns[table];
  const sequence = `${table}_${column}_seq`;
  const [row] = sql
    .exec(
      `select coalesce((select value from _nileo_sequence where name = ?), 0), max(${column}) from ${table}`,
      sequence,
    )
    .raw();
  const allocated = Number(row![0]);
  const lastIssuedNumber = row![1] === null ? null : Number(row![1]);
  const next = Math.max(allocated, lastIssuedNumber ?? 0) + 1;
  return { sequence, allocated, lastIssuedNumber, next };
}

function advance(sql: WorkerSql, sequence: string, value: number) {
  sql.exec(
    "insert into _nileo_sequence (name, value) values (?, ?) on conflict (name) do update set value = excluded.value",
    sequence,
    value,
  );
}

// This runs in the same Durable Object transaction as the insert. A failed
// validation rolls back both the document and its allocated number.
export function allocate(sql: WorkerSql, table: string, count: number) {
  if (!identityColumn(table)) throw new Error("Unknown identity table");
  const { sequence, next } = seriesState(sql, table as Series);
  const last = next + count - 1;
  if (!Number.isSafeInteger(last) || (table !== "fiscal_b2b" && last > maxNumber)) {
    throw constraintError("22003", "Document series exhausted");
  }
  advance(sql, sequence, last);
  return next;
}

export function inventoryNumbering(sql: WorkerSql, params: Value[], write: boolean) {
  const [series, expected, proposed] = params;
  if (series !== "orders" && series !== "receipts") {
    throw constraintError("22023", "Unknown document series");
  }
  const state = seriesState(sql, series === "orders" ? "purchase_order" : "stock_receipt");
  const nextNumber = state.next <= maxNumber ? state.next : null;
  const { lastIssuedNumber } = state;
  if (!write) return [{ nextNumber, lastIssuedNumber }];
  if (
    typeof expected !== "number" ||
    typeof proposed !== "number" ||
    !Number.isInteger(expected) ||
    !Number.isInteger(proposed) ||
    expected < 1 ||
    proposed < expected ||
    proposed > maxNumber
  ) {
    throw constraintError("22023", "Invalid next document number");
  }
  if (nextNumber !== expected) throw constraintError("PT409", "The series changed");
  const changed = proposed !== state.allocated + 1;
  if (changed) advance(sql, state.sequence, proposed - 1);
  return [{ previousNumber: expected, nextNumber: proposed, lastIssuedNumber, changed }];
}
