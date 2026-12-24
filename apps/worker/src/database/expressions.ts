import { arrays } from "./arrays";
import { clientIdentities } from "./clients";
import { reports } from "./reports";
import { search } from "./search";
import { nullOrdering, parameter, unsupported } from "./statement";
import type { Value, WorkerSql } from "./storage";
import { dates } from "./time";
import { checkJsonText, checkText } from "./values";

const jsonWrapper =
  /\(case when jsonb_typeof\(([\w".]+)\) = 'string'(?: and pg_input_is_valid\(\1 #>> '\{\}', 'jsonb'\))? then \(\1 #>> '\{\}'\)::jsonb else \1 end\)(?: @> '(\{"active":true,"showOnline":true\}|\{"promotionConfirmed":true\})'::jsonb)?/gi;

function storedJson(source: string) {
  return source.replace(jsonWrapper, (_, column: string, contains?: string) => {
    const data = `(case when json_type(${column}) = 'text' and json_valid(json_extract(${column}, '$'))
       then json_extract(${column}, '$') else ${column} end)`;
    if (!contains) return data;
    const keys = contains.includes("promotionConfirmed")
      ? ["promotionConfirmed"]
      : ["active", "showOnline"];
    return `(${keys.map((key) => `json_type(${data}, '$.${key}') = 'true'`).join(" and ")})`;
  });
}

const patterns = new Set([
  "'Europe/Madrid'",
  "'UTC'",
  "'YYYY-MM'",
  "'HH24:00'",
  "'YYYY-MM-DD'",
  "'[)'",
  '\'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\'',
  "'3 months'",
  "'5 minutes'",
  "'2 minutes'",
  "'1 second'",
  "'1 day'",
  "'[^0-9]'",
  "'g'",
  "''",
  "' '",
  "'headerImage'",
  "'version'",
  "'{birthday,day}'",
  "'{birthday,month}'",
  "'^[A-Z]{3}$'",
  "'UTF8'",
  "'hex'",
]);

export function translate(source: string, params: Value[], sql: WorkerSql, now: string) {
  checkText(source);
  const literals: string[] = [];
  let text = storedJson(source).replace(
    /'((?:''|[^'])*)'(::timestamptz\b|::uuid\[\])?|"(?:""|[^"])*"/gi,
    (quoted, value, cast) => {
      if (cast) return parameter(params, value.replaceAll("''", "'")) + cast;
      if (
        /^"[a-zA-Z_]\w*"$/.test(quoted) ||
        patterns.has(quoted) ||
        /^'\d+ (?:minutes?|days?|seconds?|years?)'$/.test(quoted)
      )
        return quoted;
      return `\uE000${literals.push(quoted) - 1}\uE001`;
    },
  );
  // SQLite treats CAST(... AS jsonb) as numeric and turns objects into 0.
  text = text.replace(
    /\bcast\s*\(\s*(\$\d+|\uE000\d+\uE001)(?:\s*::text)?\s+as\s+jsonb\s*\)/gi,
    "$1::jsonb",
  );
  const jsonCast = /(?:\$(\d+)|\uE000(\d+)\uE001)(?:\s*::text)?(?:\s*\))?\s*::jsonb\b/gi;
  for (const [, id, literal] of text.matchAll(jsonCast)) {
    const value = id ? params[Number(id) - 1] : literals[Number(literal)];
    if (typeof value === "string") checkJsonText(value);
  }
  text = reports(text);
  text = arrays(text, params);
  text = dates(text, params, sql, now);
  text = search(text, params, sql);
  text = text
    .replace(/([\w".]+) #>> '\{birthday,(month|day)\}'/gi, "json_extract($1, '$.birthday.$2')")
    .replace(/([\w".]+) - 'headerImage'/gi, "json_remove($1, '$.headerImage')")
    .replace(/\bjsonb_typeof\(/gi, "json_type(")
    .replace(/->>'version' = (\$\d+)/gi, "->>'version' = cast($1 as integer)")
    .replace(/\bexists \(select from /gi, "exists (select 1 from ")
    .replace(/((?:"\w+"|\w+)\.)?\bxmin::text\b/g, "cast($1_nileo_xmin as text)")
    .replace(/(coalesce\(max\([\w".]+\), 0\))::text/gi, "cast($1 as text)")
    .replace(/(\([\w".]+ - [\w".]+\))::text/gi, "cast($1 as text)")
    .replace(/\$(\d+)::uuid\b/gi, (token, index) => {
      const value = params[Number(index) - 1];
      return typeof value === "string" && /[A-F]/.test(value)
        ? parameter(params, value.toLowerCase())
        : token;
    })
    .replace(/(\$\d+)::(?:int|integer|bigint)\b/gi, "cast($1 as integer)")
    .replace(/(\$\d+)::text\b/gi, (token, id) =>
      typeof params[Number(id) - 1] === "number" ? `cast($${id} as text)` : token,
    )
    .replace(/\bgreatest\(([\w".]+), (\$\d+)::timestamptz\)/gi, "coalesce(max($1, $2), $1, $2)")
    // Product usage has three fractional digits. Accumulate in thousandths
    // so the last fraction completes a unit exactly (e.g. ten lots of 0.1).
    .replace(
      /floor\(sum\(case when (.+?) then mod\(([\w".]+), 1\) else 0 end\)\)/gi,
      "(sum(case when $1 then cast(round($2 * 1000) as integer) % 1000 else 0 end) / 1000)",
    )
    .replace(/::(?:uuid|text|jsonb|timestamptz|bigint|int(?:eger)?|float8|date)\b/gi, "")
    .replace(/\bgreatest\(/gi, "max(")
    .replace(/\bleast\(/gi, "min(")
    .replace(/::numeric\s*\//gi, " * 1.0 /")
    .replace(/::numeric\b/gi, "")
    .replace(/\bbtrim\(/gi, "trim(")
    .replace(/^update ("?\w+"?) (\w+) set /i, "update $1 as $2 set ")
    .replace(/^delete from (\w+) (\w+) where /i, "delete from $1 as $2 where ")
    .replace(/ returning [\w"]+\.([\w"]+)$/i, " returning $1");
  text = clientIdentities(text);
  if (
    /\b(?:pg_\w+|lateral|client_identity_ids|client_root_id|interval|unnest|regexp_replace|normalize|ilike)\b|::|@>|&&|\bfor update\b/i.test(
      text.replace(/"[^"]*"/g, ""),
    )
  )
    unsupported("PostgreSQL expression");
  return nullOrdering(text).replace(/\uE000(\d+)\uE001/g, (_, index) => literals[Number(index)]!);
}
