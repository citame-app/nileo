import type { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { getTableName, is, SQL } from "drizzle-orm";
import { CasingCache } from "drizzle-orm/casing";
import { getTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";
import * as schema from "../../../../packages/db/src/schema";
import type { Catalog } from "./catalog";
import { nameTable } from "./name-indexes";

type ColumnTypes = Readonly<Record<string, Readonly<Record<string, string>>>>;

const udt: Record<string, string> = {
  "timestamp with time zone": "timestamptz",
  boolean: "bool",
  smallint: "int2",
  integer: "int4",
  bigint: "int8",
  real: "float4",
  "text[]": "_text",
  "uuid[]": "_uuid",
  "integer[]": "_int4",
};

function tableColumns(db: Database, table: string) {
  return db
    .query<{ name: string; required: number; pk: number; dflt_value: string | null }, [string]>(
      'SELECT name, "notnull" AS required, pk, dflt_value FROM pragma_table_info(?) ORDER BY cid',
    )
    .all(table);
}

function foreignKeys(db: Database, table: string) {
  return db
    .query<
      { from: string; to: string; table: string; on_delete: string; on_update: string },
      [string]
    >("SELECT * FROM pragma_foreign_key_list(?)")
    .all(table)
    .map((key) => {
      const onDelete = key.on_delete === "NO ACTION" ? "" : ` ON DELETE ${key.on_delete}`;
      const onUpdate = key.on_update === "NO ACTION" ? "" : ` ON UPDATE ${key.on_update}`;
      return `FOREIGN KEY (${key.from}) REFERENCES ${key.table}(${key.to})${onUpdate}${onDelete}`;
    })
    .sort();
}

function indexes(db: Database, table: string) {
  return db
    .query<{ name: string; unique: number; partial: number }, [string, string]>(
      `SELECT name, "unique", partial FROM pragma_index_list(?) WHERE origin = 'c'
       UNION ALL SELECT name, "unique", partial FROM pragma_index_list(?) WHERE origin = 'c'
       ORDER BY name`,
    )
    .all(table, nameTable(table));
}

const pg = new PgDialect({ casing: "snake_case" });

function assertDefault(db: Database, key: string, value: string | null, expected: unknown) {
  if (expected === undefined) return;
  assert(value !== null, `Missing default on ${key}`);
  const actual = db.query<{ value: unknown }, []>(`SELECT ${value} AS value`).get()?.value;
  if (is(expected, SQL)) {
    const source = pg.sqlToQuery(expected).sql;
    if (source === "now()") {
      assert.match(String(actual), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}000Z$/, key);
      return;
    }
    if (source === "gen_random_uuid()") {
      assert.match(
        String(actual),
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
        key,
      );
      return;
    }
    if (source === "'epoch'::timestamptz") expected = "1970-01-01T00:00:00.000000Z";
    else if (source === "'{}'::text[]" || source === "'{}'::uuid[]") expected = [];
    else if (source.endsWith("'::jsonb")) expected = JSON.parse(source.slice(1, -8));
    else if (source === "0") expected = 0;
    else throw new Error(`Unhandled Drizzle default on ${key}: ${source}`);
  }
  if (typeof expected === "object") assert.deepEqual(JSON.parse(String(actual)), expected, key);
  else assert.equal(actual, typeof expected === "boolean" ? Number(expected) : expected, key);
}

function assertChecks(db: Database, table: string, names: string[]) {
  const row = db
    .query<{ sql: string }, [string]>(
      "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
    )
    .get(table);
  assert(row, `Missing SQLite table ${table}`);
  for (const name of names) {
    assert(row.sql.includes(`CONSTRAINT "${name}" CHECK`), `Missing CHECK ${table}.${name}`);
  }
}

/** Can run offline against the committed schema, independently of PostgreSQL. */
export function verifyDrizzle(db: Database, types: ColumnTypes) {
  const casing = new CasingCache("snake_case");
  const columnName = casing.getColumnCasing.bind(casing);
  const remaining = new Set(Object.keys(types));
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const t = getTableConfig(value);
    const table = t.name;
    assert(remaining.delete(table), `Missing or duplicate Drizzle table ${table}`);
    const columns = tableColumns(db, table).filter((c) => !c.name.startsWith("_nileo_"));
    assert.deepEqual(columns.map((c) => c.name).sort(), t.columns.map(columnName).sort(), table);
    for (const column of t.columns) {
      const name = columnName(column);
      const key = `${table}.${name}`;
      const actual = columns.find((c) => c.name === name);
      assert(actual, key);
      const type = column.getSQLType();
      assert.equal(types[table]?.[name], udt[type] ?? type, key);
      assert.equal(actual.required, Number(column.notNull), key);
      assertDefault(db, key, actual.dflt_value, column.default);
    }
    const primary = t.primaryKeys[0]?.columns ?? t.columns.filter((c) => c.primary);
    assert.deepEqual(
      columns
        .filter((c) => c.pk)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
      primary.map(columnName),
      table,
    );
    assertChecks(
      db,
      table,
      t.checks.map((c) => c.name),
    );
    const keys = foreignKeys(db, table);
    for (const fk of t.foreignKeys) {
      const ref = fk.reference();
      const action =
        fk.onDelete && fk.onDelete !== "no action" ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : "";
      const expected = `FOREIGN KEY (${ref.columns.map(columnName).join(", ")}) REFERENCES ${getTableName(ref.foreignTable)}(${ref.foreignColumns.map(columnName).join(", ")})${action}`;
      assert(keys.includes(expected), `${table} missing ${expected}`);
    }
    const actualIndexes = indexes(db, table);
    for (const { config } of t.indexes) {
      assert(config.name, `Missing index name for ${table}`);
      const index = actualIndexes.find((i) => i.name === config.name);
      assert(index, `Missing index ${config.name}`);
      assert.equal(Boolean(index.unique), config.unique, config.name);
      assert.equal(Boolean(index.partial), Boolean(config.where), config.name);
    }
    const unique = actualIndexes
      .filter((i) => i.unique && !i.partial)
      .map((i) =>
        db
          .query<{ name: string }, [string]>("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
          .all(i.name)
          .map((c) => c.name)
          .join(","),
      );
    for (const cols of [
      ...t.uniqueConstraints.map((c) => c.columns),
      ...t.columns.filter((c) => c.isUnique).map((c) => [c]),
    ]) {
      const key = cols.map(columnName).join(",");
      assert(unique.includes(key), `Missing UNIQUE ${table}(${key})`);
    }
  }
  assert.deepEqual([...remaining].sort(), ["fiscal_b2b", "fiscal_b2b_receipt", "fiscal_spfe_pre"]);
}

export function verifyCoverage(db: Database, catalog: Catalog, types: ColumnTypes) {
  verifyDrizzle(db, types);
  assert.deepEqual(
    catalog.columns
      .filter((c) => c.identity || c.defaultSql?.startsWith("nextval("))
      .map((c) => `${c.table}.${c.name}`),
    [
      "fiscal_b2b.seq",
      "purchase_order.number",
      "service_price_history.id",
      "stock_receipt.number",
      "stock_take.number",
      "sync_change.seq",
    ],
    "New sequences require a driver allocation or INTEGER PRIMARY KEY",
  );
  assert.deepEqual(
    catalog.exclusions.map((x) => x.name),
    ["appointment_no_overlap", "resource_reservation_no_overlap", "staff_time_entry_no_overlap"],
    "Exclusion constraints require matching business triggers",
  );
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB '_nileo_*' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, [...new Set(catalog.columns.map((c) => c.table))]);
  for (const table of tables) {
    const fields = catalog.columns.filter((c) => c.table === table);
    const actual = tableColumns(db, table).filter((c) => !c.name.startsWith("_nileo_"));
    const expected = catalog.indexes.filter((i) => i.table === table);
    const primary = expected.find((i) => i.primary)?.terms.map((s) => s.replaceAll('"', ""));
    assert(primary, table);
    assert.deepEqual(
      actual.map((c) => [c.name, c.required, c.pk, c.dflt_value !== null]),
      fields.map((c) => [
        c.name,
        Number(c.required),
        primary.indexOf(c.name) + 1,
        c.defaultSql !== null && !c.defaultSql.startsWith("nextval("),
      ]),
      table,
    );
    assert.deepEqual(types[table], Object.fromEntries(fields.map((c) => [c.name, c.type])), table);
    const constraints = catalog.constraints.filter((c) => c.table === table);
    assertChecks(
      db,
      table,
      constraints.filter((c) => c.kind === "c").map((c) => c.name),
    );
    assert.deepEqual(
      foreignKeys(db, table),
      constraints
        .filter((c) => c.kind === "f")
        .map((c) => c.expression.replaceAll('"', ""))
        .sort(),
      table,
    );
    assert.deepEqual(
      indexes(db, table),
      expected
        .filter((i) => !i.primary)
        .map((i) => ({
          name: i.name,
          unique: Number(i.unique),
          partial: Number(i.predicate !== null),
        })),
      table,
    );
    for (const index of expected) {
      if (index.primary) continue;
      const terms = db
        .query<{ name: string | null; desc: number }, [string]>(
          'SELECT name, "desc" FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno',
        )
        .all(index.name);
      assert.deepEqual(
        terms.map((term) => (term.name ?? "<expression>") + (term.desc ? " DESC" : "")),
        index.terms.map((term) =>
          term === "lower(name)" ? "<expression>" : term.replaceAll('"', ""),
        ),
        index.name,
      );
    }
  }
  assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
  assert.deepEqual(db.query("PRAGMA integrity_check").all(), [{ integrity_check: "ok" }]);
}
