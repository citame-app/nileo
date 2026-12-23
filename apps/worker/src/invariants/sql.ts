export interface Sql {
  exec(
    query: string,
    ...params: (string | number | ArrayBuffer | null)[]
  ): Iterable<Record<string, unknown>>;
}

export const now = "strftime('%Y-%m-%dT%H:%M:%f000Z','now')";

export function microseconds(time: string) {
  return `substr(rtrim(substr(${time}, 21), 'Z') || '000000', 1, 6)`;
}

export function instant(time: string) {
  return `(substr(${time}, 1, 19) || ${microseconds(time)})`;
}

// The clock is stable throughout a SQLite statement. Use fresh random bits per row.
const millis = "CAST(unixepoch('now','subsec') * 1000 AS INTEGER)";
export const uuid = `lower(printf('%08x-%04x-7%s-%s%s-%s',
  ${millis} >> 16, ${millis} & 65535, substr(hex(randomblob(2)), 2),
  substr('89ab', 1 + (random() & 3), 1), substr(hex(randomblob(2)), 2), hex(randomblob(6))))`;

export interface Installer extends Sql {
  define(kind: "TRIGGER" | "VIEW", name: string, body: string): void;
}

// A salon can already have an earlier definition. Refresh only changed objects
// inside the same transaction that installs the schema.
export function installer(sql: Sql): Installer {
  const definitions = new Map<string, string>();
  const objects = sql.exec(`SELECT name, sql FROM sqlite_schema
    WHERE type IN ('trigger', 'view') AND name GLOB '_nileo_*'`);
  for (const row of objects) definitions.set(String(row.name), String(row.sql));
  return {
    exec: sql.exec.bind(sql),
    define(kind, name, body) {
      const id = `_nileo_${name}`;
      const ddl = `CREATE ${kind} ${id} ${body}`;
      if (definitions.get(id) === ddl) return;
      if (definitions.has(id)) sql.exec(`DROP ${kind} ${id}`);
      sql.exec(ddl);
    },
  };
}

export function trigger(
  sql: Installer,
  name: string,
  table: string,
  event: string,
  body: string,
  when?: string,
) {
  sql.define(
    "TRIGGER",
    name,
    `${event} ON "${table}"
    ${when ? `WHEN ${when}` : ""}
    BEGIN ${body}; END`,
  );
}

export function changed(...columns: string[]) {
  return `(${columns.map((column) => `OLD."${column}" IS NOT NEW."${column}"`).join(" OR ")})`;
}

// PostgreSQL jsonb compares values independently of object key order and whitespace.
export function changedJson(column: string) {
  const tree = (row: string) => `SELECT fullkey, type, atom FROM json_tree(${row}."${column}")`;
  return `(${changed(column)} AND (
    EXISTS (${tree("NEW")} EXCEPT ${tree("OLD")}) OR
    EXISTS (${tree("OLD")} EXCEPT ${tree("NEW")})
  ))`;
}

export function rejectIf(condition: string, message: string, code = "23514") {
  return `SELECT RAISE(ABORT, '${code} ${message}') WHERE ${condition}`;
}

export function mark(kind: string, id: string) {
  return `INSERT INTO _nileo_checks(kind, id) VALUES ('${kind}', ${id}) ON CONFLICT DO NOTHING`;
}

export function check(sql: Sql, violations: string, message: string, constraint?: string) {
  const [violation] = sql.exec(`${violations} LIMIT 1`);
  if (!violation) return;
  const code = constraint ? "23P01" : "23514";
  throw Object.assign(new Error(`${code} ${constraint ?? message}`), { code, constraint });
}
