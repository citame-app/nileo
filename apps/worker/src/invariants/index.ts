import { checkReservations } from "./capacity";
import { installCommerce, stampLedger } from "./commerce";
import { checkMerges, installRecords } from "./records";
import { installReservations } from "./reservations";
import { installer, type Sql } from "./sql";
import { flushSync, installSync } from "./sync";

export type { Sql } from "./sql";

/** Call once per connection after creating the schema or loading a complete snapshot. */
export function installInvariants(sql: Sql) {
  // REPLACE must run the delete guards on append-only records.
  sql.exec("PRAGMA recursive_triggers = ON");
  sql.exec("CREATE TABLE IF NOT EXISTS _nileo_context(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_checks(
    kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id)
  )`);
  const setup = installer(sql);
  installSync(setup);
  installCommerce(setup);
  installRecords(setup);
  installReservations(setup);
}

export function setTransactionSetting(sql: Sql, key: string, value: string) {
  if (key !== "sob.mutation_id" && key !== "sob.lot_taken") {
    throw new Error(`Unknown transaction setting: ${key}`);
  }
  sql.exec(
    `INSERT INTO _nileo_context(key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    key === "sob.mutation_id" ? value.toLowerCase() : value,
  );
}

function flush(sql: Sql, name: string, committing: boolean) {
  const [pending] = sql.exec(`SELECT
    EXISTS(SELECT 1 FROM _nileo_checks) AS checks,
    EXISTS(SELECT 1 FROM _nileo_ledger) AS ledger,
    EXISTS(SELECT 1 FROM _nileo_sync) AS sync,
    EXISTS(SELECT 1 FROM _nileo_context) AS settings`);
  if (name === "stamp_stock_movement_ledger") {
    if (pending?.ledger) stampLedger(sql);
    return;
  }
  if (name === "sync_whatsapp_settings_live_view") {
    if (pending?.sync) flushSync(sql, false, true);
    return;
  }
  if (name !== "all") throw new Error(`Unknown deferred constraint: ${name}`);
  if (pending?.checks) {
    const kinds = new Set(
      [...sql.exec("SELECT DISTINCT kind FROM _nileo_checks")].map((row) => String(row.kind)),
    );
    if (kinds.has("merge")) checkMerges(sql);
    checkReservations(sql, kinds);
    sql.exec("DELETE FROM _nileo_checks");
  }
  if (pending?.ledger) stampLedger(sql);
  if (pending?.sync) flushSync(sql, committing);
  if (committing && pending?.settings) sql.exec("DELETE FROM _nileo_context");
}

/** Run requested deferred effects inside the current savepoint. */
export function flushConstraints(sql: Sql, name = "all") {
  flush(sql, name.toLowerCase(), false);
}

/** Run inside the write transaction. A thrown error must roll back that transaction. */
export function validateCommit(sql: Sql) {
  flush(sql, "all", true);
}
