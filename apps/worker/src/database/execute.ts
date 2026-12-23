import type { SelectedFieldsOrdered } from "drizzle-orm/pg-core";
import { translate } from "./expressions";
import { inventoryNumbering } from "./sequences";
import { recordBatch, stampBatch, stampReview } from "./stamps";
import { assertReadCte, inserts, normalize, runStatement, unsupported } from "./statement";
import { constraintError, type ConstraintHooks, type Value, type WorkerSql } from "./storage";
import { readRows } from "./values";

export interface Scope {
  now: string;
  readOnly: boolean;
  written: boolean;
  closed: boolean;
  failure?: unknown;
}

function writing(scope: Scope) {
  if (scope.readOnly)
    throw constraintError("25006", "Write attempted inside a read-only transaction");
  scope.written = true;
}

const rowLock =
  / for (?:no key update|key share|update|share)(?: of "?[\w]+"?(?:, "?[\w]+"?)*)?(?: skip locked| nowait)?$/i;
const advisoryLock =
  /^select pg_(try_)?advisory_xact_lock(?:_shared)?\((?:\$\d+|hashtext(?:extended)?\((?:'[^']*'|\$\d+)(?: \|\| \$\d+::uuid::text)?(?:, ?\d+)?\))\)(?: as locked)?$/i;

export async function execute<Sql extends WorkerSql>(
  sql: Sql,
  source: string,
  params: Value[],
  fields: SelectedFieldsOrdered | undefined,
  arrays: boolean,
  scope: Scope,
  explicit: boolean,
  hooks?: ConstraintHooks<Sql>,
) {
  let statement = normalize(source);
  const lock = advisoryLock.exec(statement);
  if (lock || rowLock.test(statement)) {
    if (!explicit) unsupported("lock outside a transaction");
    if (lock) return lock[1] ? [{ locked: true }] : [{ pg_advisory_xact_lock: null }];
    statement = statement.replace(rowLock, "");
  }

  if (/^set transaction isolation level repeatable read read only$/i.test(statement)) {
    if (!explicit || scope.written) unsupported("late transaction configuration");
    scope.readOnly = true;
    return [];
  }
  const constraints = /^set constraints (\w+) immediate$/i.exec(statement);
  if (constraints) {
    if (!explicit || !hooks) unsupported("constraint flush without invariant hooks");
    writing(scope);
    hooks.flushConstraints(sql, constraints[1]!);
    return [];
  }
  const setting =
    /^select set_config\('(sob\.mutation_id|sob\.lot_taken|statement_timeout)', ?(?:'(\w+)'|\$(\d+)), ?true\)$/i.exec(
      statement,
    );
  if (setting) {
    if (!explicit) unsupported("transaction setting outside a transaction");
    const key = setting[1]!;
    const value = setting[2] ?? params[Number(setting[3]) - 1];
    if (typeof value !== "string") unsupported("invalid transaction setting");
    if (key === "statement_timeout" && value === "0") return [{ set_config: value }];
    if (!hooks) unsupported("transaction setting without invariant hooks");
    writing(scope);
    hooks.setTransactionSetting(sql, key, value);
    return [{ set_config: value }];
  }
  const literalSeries =
    /^select next_number as number from public\.inventory_numbering_status\('(orders|receipts)'\)$/i.exec(
      statement,
    );
  if (literalSeries)
    return [{ number: inventoryNumbering(sql, [literalSeries[1]!], false)[0]!.nextNumber }];
  if (
    /^select next_number as "nextNumber", last_issued_number as "lastIssuedNumber" from public\.inventory_numbering_status\(\$1::text\)$/i.test(
      statement,
    )
  )
    return inventoryNumbering(sql, params, false);
  if (
    /^select previous_number as "previousNumber", next_number as "nextNumber", last_issued_number as "lastIssuedNumber", changed from public\.inventory_numbering_advance\( ?\$1::text, \$2::integer, \$3::integer ?\)$/i.test(
      statement,
    )
  ) {
    writing(scope);
    return inventoryNumbering(sql, params, true);
  }

  const review = arrays && stampReview(sql, statement, params);
  if (review) return review;
  const batch = stampBatch.exec(statement);
  if (batch) {
    writing(scope);
    return recordBatch(sql, batch, params);
  }
  if (/^(insert|update|delete)\b/i.test(statement)) writing(scope);
  else if (/^with\b/i.test(statement)) assertReadCte(statement);
  else if (!/^\(?select\b/i.test(statement)) unsupported("statement type");

  const translated = translate(statement, params, sql, scope.now);
  // The trend report emits one independent SELECT for each calendar month.
  // workerd allows only five arms of a compound SELECT. Run them in order
  // without yielding, preserving the original read snapshot.
  const statements = /^select \$\d+ as month, \(/i.test(translated)
    ? translated.split(/ union all (?=select \$\d+ as month, \()/i)
    : inserts(sql, translated, params);
  const rows = [];
  const formattedTime = statement.includes("HH24:MI:SS.US");
  for (const text of statements) {
    const cursor = runStatement(sql, text, params);
    for (const row of readRows(cursor, fields, arrays, formattedTime)) rows.push(row);
  }
  return rows;
}
