import { upperExpression } from "./case-fold";

/** The patterns used by PostgreSQL CHECKs, translated without a runtime REGEXP extension. */
function pattern(column: string, regex: string): string {
  const chars = (allowed: string, min: number, max: number) =>
    `(length(${column}) BETWEEN ${min} AND ${max} AND ${column} NOT GLOB '*[^${allowed}]*')`;
  switch (regex) {
    case "^[a-z][a-z0-9_]{1,31}$":
      return `(${column} GLOB '[a-z]*' AND ${chars("a-z0-9_", 2, 32)})`;
    case "^[a-z_]{3,20}$":
      return chars("a-z_", 3, 20);
    case "^[a-f0-9]{64}$":
      return chars("a-f0-9", 64, 64);
    case "^[A-Z0-9]{1,6}$":
      return chars("A-Z0-9", 1, 6);
    case "^\\d{1,40}$":
      return chars("0-9", 1, 40);
    case "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$":
      return `(${column} GLOB '[0-2][0-9]:[0-5][0-9]' AND ${column} < '24:00')`;
    case "^https://[^/?#]+$":
      return `(${column} GLOB 'https://?*' AND substr(${column}, 9) NOT GLOB '*[/?#]*')`;
    case "^v1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$":
      return `(${column} GLOB 'v1.?*.?*.?*' AND ${column} NOT GLOB '*[^A-Za-z0-9_.-]*' AND length(${column}) - length(replace(${column}, '.', '')) = 3)`;
    default:
      throw new Error(`Unmapped PostgreSQL pattern ${regex}`);
  }
}

// PostgreSQL exports microseconds. A JS Date has milliseconds and ISO strings may omit fractions.
function microseconds(column: string) {
  const fraction = `substr(substr(rtrim(${column}, 'Z'), 21) || '000000', 1, 6)`;
  return `(unixepoch(substr(${column}, 1, 19)) * 1000000 + CAST(${fraction} AS INTEGER))`;
}

// A GLOB with ten [0-9] classes exceeds workerd's 50-byte pattern limit.
const maskedPrices = Array.from("123456789").reduce(
  (sql, digit) => `replace(${sql}, '${digit}', '0')`,
  "fixed_prices_cents",
);

/** Input is pg_get_expr(..., true) from the release catalog, never request SQL. */
export function sqliteExpression(source: string): string {
  const result = source
    .replace(/\s+/g, " ")
    .trim()
    .replace(/'(-?\d+)'::integer/g, "$1")
    .replace(/::(?:double precision|text|integer|uuid|\w+_status|payment_method)\b/g, "")
    .replace(/\bindex\b/g, '"index"')
    .replace(/= ANY \(ARRAY\[([^\]]+)\]\)/g, "IN ($1)")
    .replace(/<> ALL \(ARRAY\[([^\]]+)\]\)/g, "NOT IN ($1)")
    .replace(/(\w+) ~ '([^']+)'/g, (_, column, regex) => pattern(column, regex))
    .replace("event_key ~~ 'chain-%'", "event_key GLOB 'chain-*'")
    .replace("upper(sku)", upperExpression("sku"))
    .replaceAll("TRIM(BOTH FROM ", "trim(")
    .replaceAll("btrim(", "trim(")
    .replaceAll("char_length(", "length(")
    .replaceAll("octet_length(", "length(")
    .replaceAll("jsonb_typeof(", "json_type(")
    .replaceAll("jsonb_array_length(", "json_array_length(")
    .replaceAll("cardinality(", "json_array_length(")
    .replace(
      "NOT audience ? 'selectedClientIds'",
      "json_type(audience, '$.selectedClientIds') IS NULL",
    )
    .replace(/num_nonnulls\((\w+), (\w+)\)/g, "(($1 IS NOT NULL) + ($2 IS NOT NULL))")
    .replace("(to_date - from_date)", "(julianday(to_date) - julianday(from_date))")
    .replace(
      /(\w+_at) (>|<=) (\w+_at)\b/g,
      (_, left, op, right) => `${microseconds(left)} ${op} ${microseconds(right)}`,
    )
    .replace(
      "(ended_at - started_at) <= '24:00:00'::interval",
      `${microseconds("ended_at")} - ${microseconds("started_at")} <= 86400000000`,
    )
    .replace(/array_position\((\w+), NULL\) IS NULL/g, "instr(json($1), 'null') = 0")
    .replace(
      /(\w+) = ANY \((\w+)\)/g,
      "CASE WHEN instr(json($2), json_quote($1)) > 0 THEN 1 WHEN instr(json($2), 'null') > 0 THEN NULL ELSE 0 END",
    )
    // Valid JSON plus a list of unsigned integers with at most nine digits per element.
    .replace(
      "0 <= ALL (fixed_prices_cents)",
      "substr(json(fixed_prices_cents), 2, length(json(fixed_prices_cents)) - 2) NOT GLOB '*[^0-9,]*'",
    )
    .replace("999999999 >= ALL (fixed_prices_cents)", `instr(${maskedPrices}, '0000000000') = 0`)
    // Removing every allowed string from a nonempty array must leave only its brackets and commas.
    .replace(
      "events <@ ARRAY['payment.succeeded', 'payment.refunded']",
      `length(replace(replace(json(events), '"payment.succeeded"', ''), '"payment.refunded"', '')) = json_array_length(events) + 1`,
    )
    // Decimal text preserves both scale and arbitrary precision. Only bounded, three-place
    // quantities are small enough to compare through a SQLite REAL.
    .replace("carry >= 0::numeric AND carry < 1::numeric", "(carry = '0' OR carry GLOB '0.*')")
    .replace(/\b(\w+) > 0::numeric/g, "($1 NOT GLOB '-*' AND $1 GLOB '*[1-9]*')")
    .replace(
      /(\w+) <= (\d+(?:\.\d+)?)(?:::numeric)? AND scale\(\1\) <= 3/g,
      "CAST($1 AS REAL) <= $2 AND (instr($1, '.') = 0 OR length($1) - instr($1, '.') <= 3)",
    );
  if (/::|<@|~|= ANY \(|\bALL \(|\bARRAY\[/.test(result)) {
    throw new Error(`Unsupported PostgreSQL expression: ${source}`);
  }
  return result;
}
