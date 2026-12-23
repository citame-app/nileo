export interface Sql {
  exec(
    query: string,
    ...params: (string | number | ArrayBuffer | null)[]
  ): Iterable<Record<string, unknown>>;
}

export const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

// The clock is stable throughout a SQLite statement. Use fresh random bits per row.
const millis = "CAST(unixepoch('now','subsec') * 1000 AS INTEGER)";
export const uuid = `lower(printf('%08x-%04x-7%s-%s%s-%s',
  ${millis} >> 16, ${millis} & 65535, substr(hex(randomblob(2)), 2),
  substr('89ab', 1 + (random() & 3), 1), substr(hex(randomblob(2)), 2), hex(randomblob(6))))`;

export function trigger(
  sql: Sql,
  name: string,
  table: string,
  event: string,
  body: string,
  when?: string,
) {
  sql.exec(`CREATE TRIGGER IF NOT EXISTS _nileo_${name} ${event} ON "${table}"
    ${when ? `WHEN ${when}` : ""}
    BEGIN ${body}; END`);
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
