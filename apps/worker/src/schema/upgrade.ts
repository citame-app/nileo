import { columnTypes, schemaDDL } from "./generated";
import type { Sql } from "./index";

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const privateQueues = ["_nileo_account_dispatch", "_nileo_cloud_retry"];

function upgradeTables(sql: Sql) {
  const tables = new Set(
    Array.from(sql.exec("SELECT name FROM sqlite_schema WHERE type='table'"), (r) =>
      String(r.name),
    ),
  );
  for (const name of [
    "_nileo_transfer",
    "_nileo_checks",
    "_nileo_ledger",
    "_nileo_context",
    "_nileo_sync",
  ]) {
    if (tables.has(name) && [...sql.exec(`SELECT 1 FROM ${quote(name)} LIMIT 1`)].length)
      throw new Error("Complete the transfer and deferred work before upgrading");
  }

  return tables;
}

const settingsIntroduced = new Map([
  ["payment_settings", 3],
  ["booking_access_settings", 4],
]);

export function installSettingsTables(sql: Sql, fromVersion: 2 | 3) {
  const tables = upgradeTables(sql);
  for (const [name, version] of settingsIntroduced) {
    const alreadyInstalled = fromVersion >= version;
    if (tables.has(name) !== alreadyInstalled) throw new Error(`Unexpected ${name} schema`);
    if (alreadyInstalled) continue;
    const statement = schemaDDL.find((ddl) =>
      ddl.startsWith(`CREATE TABLE IF NOT EXISTS ${quote(name)}`),
    );
    if (!statement) throw new Error(`Missing ${name} schema`);
    sql.exec(statement);
  }
}

// SQLite cannot change a DEFAULT in place. Copy all rows before dropping any
// table because foreign keys include cascades, self-references and a cycle.
// All staging and installation must share the caller's transactionSync.
export function upgradePilot(sql: Sql) {
  const tables = upgradeTables(sql);
  const order = new Set<string>();
  const visited = new Set<string>();
  function visit(table: string) {
    if (visited.has(table)) return;
    const fields = columnTypes[table];
    if (!tables.has(table) || !fields) throw new Error("Missing pilot table");
    const expected = Object.keys(fields);
    if (table === "user") expected.push("_nileo_xmin");
    const actual = Array.from(sql.exec(`PRAGMA table_info(${quote(table)})`), (r) =>
      String(r.name),
    );
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error("Pilot schema mismatch");
    visited.add(table);
    for (const row of sql.exec(`PRAGMA foreign_key_list(${quote(table)})`))
      visit(String(row.table));
    order.add(table);
  }
  for (const name of Object.keys(columnTypes)) {
    if (!settingsIntroduced.has(name)) visit(name);
    else if (tables.has(name)) throw new Error(`Unexpected ${name} schema`);
  }
  const counters = [
    ...sql.exec(
      "SELECT name, seq FROM sqlite_sequence WHERE name IN ('sync_change','service_price_history')",
    ),
  ];
  const pending = privateQueues.filter((name) => tables.has(name));
  const saved = new Map<string, string>();
  for (const table of [...order, ...pending]) {
    const id = quote(table);
    if (![...sql.exec(`SELECT 1 FROM ${id} LIMIT 1`)].length) continue;
    const columns = columnTypes[table];
    const fields = columns
      ? Object.entries(columns).map(([field, type]) => {
          const name = quote(field);
          return type === "timestamptz"
            ? `substr(${name},1,19)||'.'||substr(rtrim(substr(${name},21),'Z')||'000000',1,6)||'Z' AS ${name}`
            : name;
        })
      : ["*"];
    if (table === "user") fields.push('"_nileo_xmin"');
    const stage = quote("_nileo_v1_" + table);
    sql.exec(`CREATE TABLE ${stage} AS SELECT ${fields.join(",")} FROM ${id}`);
    saved.set(id, stage);
  }

  sql.exec("PRAGMA defer_foreign_keys=ON");
  const hooks = [
    ...sql.exec("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB '_nileo_*'"),
  ];
  for (const hook of hooks) sql.exec("DROP TRIGGER " + quote(String(hook.name)));
  sql.exec("DROP VIEW IF EXISTS _nileo_owner");
  for (const name of pending) sql.exec(`DELETE FROM ${quote(name)}`);
  for (const table of [...order].reverse()) sql.exec(`DROP TABLE ${quote(table)}`);
  for (const statement of schemaDDL) {
    if (!statement.startsWith('INSERT INTO "counter_payment_method"')) sql.exec(statement);
  }
  for (const [id, stage] of saved) {
    sql.exec(`INSERT INTO ${id} SELECT * FROM ${stage}`);
    sql.exec(`DROP TABLE ${stage}`);
  }
  for (const { name, seq } of counters) {
    if (!Number.isSafeInteger(seq)) throw new Error("Invalid pilot sequence");
    sql.exec("DELETE FROM sqlite_sequence WHERE name=?", String(name));
    sql.exec("INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)", String(name), Number(seq));
  }
  if ([...sql.exec("PRAGMA foreign_key_check")].length)
    throw new Error("Pilot upgrade failed foreign key validation");
}
