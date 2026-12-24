import type { Catalog, Column } from "./catalog";
import { nameIndexDDL, nameIndexNames, nameTable } from "./name-indexes";
import { sqliteExpression } from "./expressions";

const now = "(strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))";
const milliseconds = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";
const uuidV7 = `(lower(printf('%08x-%04x-7%03x-%04x-%s', ${milliseconds} >> 16, ${milliseconds} & 65535, random() & 4095, 32768 | (random() & 16383), hex(randomblob(6)))))`;
const uuidV4 =
  "(lower(printf('%s-%s-4%03x-%04x-%s', hex(randomblob(4)), hex(randomblob(2)), random() & 4095, 32768 | (random() & 16383), hex(randomblob(6)))))";

function identifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

function literal(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

function defaultValue({ defaultSql, type, labels }: Column) {
  if (defaultSql === null) return;
  if (defaultSql === "now()") return now;
  if (defaultSql === "uuidv7()") return uuidV7;
  if (defaultSql === "gen_random_uuid()") return uuidV4;
  if (defaultSql === "nextval('fiscal_b2b_seq_seq'::regclass)") return;
  if (defaultSql === "'1970-01-01 00:00:00+00'::timestamp with time zone") {
    return "'1970-01-01T00:00:00.000000Z'";
  }
  if (defaultSql === "true" || defaultSql === "false") return defaultSql === "true" ? "1" : "0";
  if (/^-?\d+$/.test(defaultSql)) return defaultSql;
  if (/^'\{\}'::(text|uuid)\[\]$/.test(defaultSql)) return "'[]'";
  if (["text", "numeric", "jsonb"].includes(type) || labels.length) {
    const value = /^('(?:[^']|'')*')::(\w+)$/.exec(defaultSql);
    if (value && value[2] === type) return value[1];
  }
  throw new Error(`Unmapped PostgreSQL default ${defaultSql}`);
}

function storage(column: Column, primary: boolean) {
  const name = identifier(column.name);
  const integer = primary ? "INT" : "INTEGER"; // Only sequences may alias SQLite's rowid.
  if (column.labels.length)
    return ["TEXT", `${name} IN (${column.labels.map(literal).join(", ")})`];
  switch (column.type) {
    case "bool":
      return [integer, `${name} IN (0, 1)`];
    case "int2":
      return [integer, `${name} BETWEEN -32768 AND 32767`];
    case "int4":
      return [integer, `${name} BETWEEN -2147483648 AND 2147483647`];
    case "int8":
      return [integer];
    case "float4":
      return ["REAL"];
    case "numeric":
      return [
        "TEXT",
        `json_valid(${name}) AND json_type(${name}) IN ('integer', 'real') AND ${name} NOT GLOB '*[^0-9.-]*'`,
      ];
    case "bytea":
      return ["BLOB"];
    case "jsonb":
      return ["TEXT", `json_valid(${name})`];
    case "_text":
    case "_uuid":
    case "_int4":
      return ["TEXT", `json_valid(${name}) AND json_type(${name}) = 'array'`];
    case "time":
      return [
        "TEXT",
        `(${name} GLOB '[0-2][0-9]:[0-5][0-9]:[0-5][0-9]' AND ${name} < '24:00:00') OR ${name} = '24:00:00'`,
      ];
    case "date":
      return ["TEXT", `date(${name}, '+0 days') IS ${name}`];
    case "timestamptz":
      return [
        "TEXT",
        `strftime('%Y-%m-%dT%H:%M:%S', substr(${name}, 1, 19), '+0 seconds') IS substr(${name}, 1, 19) AND ` +
          `(substr(${name}, 20) = 'Z' OR (length(${name}) <= 27 AND substr(${name}, 20) GLOB '.[0-9]*Z' AND substr(${name}, 21, length(${name}) - 21) NOT GLOB '*[^0-9]*'))`,
      ];
    case "uuid":
    case "text":
      return ["TEXT"];
    default:
      throw new Error(`Unmapped PostgreSQL type ${column.type}`);
  }
}

function columnDDL(column: Column, primary: boolean) {
  const name = identifier(column.name);
  if (column.identity && primary) return `${name} INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL`;
  const [type, check] = storage(column, primary);
  const value = defaultValue(column);
  const parts = [name, type];
  if (column.required) parts.push("NOT NULL");
  if (value !== undefined) parts.push(`DEFAULT ${value}`);
  if (check) parts.push(`CHECK (${column.required ? "" : name + " IS NULL OR "}${check})`);
  return parts.join(" ");
}

function indexTerm(term: string) {
  const match = /^"?(\w+)"?( DESC)?$/.exec(term);
  if (match?.[1]) return identifier(match[1]) + (match[2] ?? "");
  if (term === "lower(name)") return term;
  throw new Error(`Unmapped PostgreSQL index term ${term}`);
}

export function buildDDL(catalog: Catalog) {
  const { columns, constraints, indexes } = catalog;
  const statements = [
    'CREATE TABLE IF NOT EXISTS "_nileo_sequence" ("name" TEXT PRIMARY KEY, "value" INTEGER NOT NULL) STRICT',
  ];
  const types: Record<string, Record<string, string>> = {};
  for (const table of new Set(columns.map((c) => c.table))) {
    const fields = columns.filter((c) => c.table === table);
    types[table] = Object.fromEntries(fields.map((c) => [c.name, c.type]));
    const primary = indexes.find((i) => i.table === table && i.primary);
    if (!primary?.supported) throw new Error(`Missing or unsupported primary key for ${table}`);
    const isPrimary = (c: Column) =>
      primary.terms.length === 1 && primary.terms[0]?.replaceAll('"', "") === c.name;
    const definitions = fields.map((c) => columnDDL(c, isPrimary(c)));
    if (table === "user") definitions.push('"_nileo_xmin" INTEGER NOT NULL DEFAULT 1');
    if (!fields.some((c) => c.identity && isPrimary(c))) {
      definitions.push(
        `CONSTRAINT ${identifier(primary.name)} PRIMARY KEY (${primary.terms.map(indexTerm).join(", ")})`,
      );
    }
    for (const c of constraints.filter((c) => c.table === table)) {
      const expression =
        c.kind === "f" ? c.expression : `CHECK (${sqliteExpression(c.expression)})`;
      definitions.push(`CONSTRAINT ${identifier(c.name)} ${expression}`);
    }
    statements.push(
      `CREATE TABLE IF NOT EXISTS ${identifier(table)} (\n  ${definitions.join(",\n  ")}\n) STRICT`,
    );
  }
  const mapping = Object.fromEntries(catalog.lowercase.map(({ code, mapped }) => [code, mapped]));
  statements.push(
    "CREATE TABLE IF NOT EXISTS _nileo_lower(code INTEGER PRIMARY KEY, mapped TEXT NOT NULL) STRICT",
    `INSERT OR IGNORE INTO _nileo_lower SELECT key, value FROM json_each(${literal(JSON.stringify(mapping))})`,
    ...nameIndexDDL(),
  );
  for (const i of indexes) {
    if (i.primary) continue;
    if (!i.supported) throw new Error(`Unsupported index ${i.name}`);
    const where = i.predicate ? ` WHERE ${sqliteExpression(i.predicate)}` : "";
    const folded = i.terms.includes("lower(name)");
    if (folded !== nameIndexNames.includes(i.name))
      throw new Error(`Unmapped name index ${i.name}`);
    const table = folded ? nameTable(i.table) : i.table;
    statements.push(
      `CREATE ${i.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${identifier(i.name)} ON ${identifier(table)} (${i.terms.map(indexTerm).join(", ")})${where}`,
    );
  }
  // Migration 0160 seeds exactly these rows. Never copy application data into a Worker bundle.
  statements.push(`INSERT INTO "counter_payment_method" ("id", "builtin", "kind", "position") VALUES
  ('01900000-0000-7000-8000-000000000001', 'cash', 'cash', 0),
  ('01900000-0000-7000-8000-000000000002', 'external_card', 'card', 1)
ON CONFLICT ("id") DO NOTHING`);
  return { statements, types };
}
