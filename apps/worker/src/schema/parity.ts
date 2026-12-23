import type { SQL } from "bun";
import type { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import type { Catalog, Column } from "./catalog";
import { lowerExpression } from "./case-fold";
import { sqliteExpression } from "./expressions";

const first = "01900000-0000-7000-8000-000000000001";
const second = "01900000-0000-7000-8000-000000000002";
type Value =
  string | number | boolean | null | (string | number | null)[] | Record<string, unknown>;

const integers = [-1, 0, 1, 2, 3, 7, 9, 10, 24, 52, 366, 9999, 10000, 30000];
const samples: Record<string, Value[]> = {
  bool: [false, true],
  int2: integers,
  int4: integers,
  int8: integers,
  float4: [-3, -1, 0, 1, 2, 4, 0.5],
  numeric: [
    "0",
    "0.1",
    "0.999999999999999999",
    "1.0000",
    "0.001",
    "-1",
    "30",
    "9999",
    "9999.1",
    "999999999.999",
    "1000000000",
  ],
  bytea: ["\\x", "\\x01ff"],
  uuid: [second, first, first],
  _uuid: [
    [],
    [first],
    [second],
    [first, second],
    [second, second],
    [null],
    [first, null],
    [second, null],
  ],
  _int4: [[], [-1], [1], [null, null], [999999999, 0], [1000000000, 1]],
  _text: [
    [],
    ["a"],
    ["payment.refunded"],
    ["payment.succeeded", "payment.refunded"],
    ["unknown"],
    ["payment.succeeded", null],
  ],
  date: ["2026-02-01", "2026-02-02", "2026-03-01", "2026-03-03"],
  time: ["01:00:00", "12:00:00", "16:00:00", "24:00:00"],
  timestamptz: [
    "2026-02-01T10:00:00Z",
    "2026-02-01T10:00:00.001Z",
    "2026-02-01T10:00:00.001001Z",
    "2026-02-02T10:00:00.000Z",
    "2026-02-03T10:00:00.008Z",
  ],
};

function values(column: Column, expression: string): Value[] {
  if (column.labels.length) return column.labels;
  if (column.type === "text") {
    const literals = Array.from(expression.matchAll(/'([^']*)'::/g), (m) => m[1] ?? "");
    return [
      ...new Set(literals.filter((s) => !s.includes("^"))),
      "",
      "x",
      " ",
      "@",
      "A",
      "a",
      "00:01",
      "2:12",
      "24:00",
      "01:22",
      "https://a.com",
      "https://a.com/q",
      "v1.Ab_.x-Y.0",
      "12345",
      "a".repeat(64),
      "A".repeat(64),
      "ñ",
      "ž",
      "ß",
      "é",
      "ı",
      "č",
      "0",
    ];
  }
  if (column.type === "jsonb") {
    if (expression.includes(`jsonb_array_length(${column.name})`)) return [[], ["a"], ["a", "b"]];
    return [
      {},
      [],
      { selectedClientIds: [] },
      { selectedClientIds: ["a"] },
      { selectedClientIds: null },
      { selectedClientIds: "abc" },
    ];
  }
  const options = samples[column.type];
  assert(options, `Missing parity samples for ${column.type}`);
  return options;
}

function bind(column: Column, value: Value) {
  if (value === null) return null;
  if (column.type === "bytea") return Buffer.from(String(value).slice(2), "hex");
  if (typeof value === "boolean") return Number(value);
  return typeof value === "object" ? JSON.stringify(value) : value;
}

/** Exercise the compiled predicates on typed PostgreSQL records without reading application rows. */
export async function verifyExpressions(pg: SQL, db: Database, catalog: Catalog) {
  const lowercase = db.query(
    `SELECT code, ${lowerExpression("char(code)")} AS mapped FROM _nileo_lower ORDER BY code`,
  );
  assert.deepEqual(lowercase.all(), [...catalog.lowercase], "PostgreSQL lowercase mappings");
  const cases = [
    ...catalog.constraints.filter((c) => c.kind === "c").map((c) => ({ ...c, predicate: false })),
    ...catalog.indexes.flatMap((i) =>
      i.predicate
        ? [{ table: i.table, name: i.name, expression: i.predicate, predicate: true }]
        : [],
    ),
  ];
  for (const { table, name, expression, predicate } of cases) {
    const words = new Set(expression.match(/\b[a-z_]\w*\b/g));
    const fields = catalog.columns
      .filter((c) => c.table === table && words.has(c.name))
      .map((column) => ({ column, choices: values(column, expression) }));
    // Try equal values across columns first, then vary the columns independently.
    const rows = Array.from({ length: 64 }, (_, i) =>
      Object.fromEntries(
        fields.map(({ column, choices }, j) => {
          const index = i < 32 ? i : i - 32 + j;
          const absent = !column.required && (i === 0 || (i >= 32 && (i + j * 3) % 9 === 0));
          return [column.name, absent ? null : choices[index % choices.length]];
        }),
      ),
    );
    const expected = await pg.unsafe<{ result: boolean | null }[]>(
      `SELECT (${expression}) AS result FROM jsonb_populate_recordset(NULL::"${table}", $1::text::jsonb)
         WITH ORDINALITY AS r ORDER BY ordinality`,
      [JSON.stringify(rows)],
    );
    assert.equal(expected.length, rows.length, name);
    const aliases = fields.map(({ column }) => `? AS "${column.name}"`).join(", ");
    const query = db.prepare<{ result: number | null }, (string | number | Buffer | null)[]>(
      `SELECT (${sqliteExpression(expression)}) AS result FROM (SELECT ${aliases})`,
    );
    for (const [i, row] of rows.entries()) {
      const actual = query.get(
        ...fields.map(({ column }) => bind(column, row[column.name] ?? null)),
      );
      const reference = expected[i];
      assert(actual && reference, name);
      // A NULL result satisfies a CHECK but excludes a row from a partial index.
      assert.equal(
        predicate ? actual.result === 1 : actual.result !== 0,
        predicate ? reference.result === true : reference.result !== false,
        `${name} on ${JSON.stringify(row)}`,
      );
    }
    query.finalize();
  }
}
