import { lowerExpression } from "../schema/case-fold";
import { parameter, unsupported } from "./statement";
import type { Value, WorkerSql } from "./storage";

function digits(field: string) {
  return `(with recursive digits(rest, n) as (
    select ${field}, ''
    union all
    select substr(rest, 2), n || case when substr(rest, 1, 1) glob '[0-9]'
      then substr(rest, 1, 1) else '' end
    from digits where length(rest) > 0
  ) select n from digits where rest = '')`;
}

// SQLite has no NFKC operator. Only duplicate detection and client group names
// use it. Fetch the non-ASCII candidates once for each normalized field.
function normalized(sql: WorkerSql, params: Value[], field: string) {
  const column = field.replaceAll('"', "").split(".").at(-1);
  const source =
    field === "client_tag.value"
      ? "value from client_profile, json_each(tags)"
      : column === "email" || column === "name"
        ? `${column} from client_profile`
        : unsupported("normalization target");
  const values = sql.exec(`select distinct ${source} where ${column} glob '*[^ -~]*'`).raw();
  const map = new Map<string, string>();
  for (const [value] of values) {
    if (typeof value !== "string") continue;
    map.set(value, value.normalize("NFKC").trim());
  }
  if (!map.size) return `lower(trim(${field}))`;
  const data = parameter(params, JSON.stringify(Object.fromEntries(map)));
  return lowerExpression(
    `coalesce(json_extract(${data}, '$.' || json_quote(${field})), trim(${field}))`,
  );
}

export function search(source: string, params: Value[], sql: WorkerSql) {
  const folds = new Map<string, string>();
  return source
    .replace(
      /\bregexp_replace\(([\w".]+), ?'\[\^0-9\]', ?'', ?'g'\) like \$(\d+)/gi,
      (_, field, id) => {
        const pattern = params[Number(id) - 1];
        if (typeof pattern !== "string" || !/^%\d+%$/.test(pattern))
          unsupported("phone search pattern");
        return `instr(${digits(field)}, ${parameter(params, pattern.slice(1, -1))}) > 0`;
      },
    )
    .replace(
      /\bregexp_replace\(((?:coalesce\()?[\w".]+(?:, ?''\))?), ?'\[\^0-9\]', ?'', ?'g'\)/gi,
      (_, field) => digits(field),
    )
    .replace(/\blower\(((?:btrim|trim)\([\w".$]+\)|[\w".$]+)\)/gi, (_, field) =>
      lowerExpression(field),
    )
    .replace(
      /\blower\((?:normalize\(btrim\(([\w".]+)\), ?NFKC\)|btrim\(normalize\(([\w".]+), ?NFKC\)\))\)/gi,
      (_, before, after) => {
        const field = before ?? after;
        if (!folds.has(field)) folds.set(field, normalized(sql, params, field));
        return folds.get(field)!;
      },
    )
    .replace(
      /\bposition\((\$\d+) in lower\(([\w".]+ \|\| ' ' \|\| [\w".]+)\)\)/gi,
      (_, value, field) => `instr(${lowerExpression(field)}, ${value})`,
    )
    .replace(
      /(array_to_string\(([\w".]+), ' '\)|[\w".]+)(?:::text)? ilike \$(\d+)/gi,
      (_, field, array, id) => {
        const pattern = params[Number(id) - 1];
        if (typeof pattern !== "string") unsupported("ILIKE pattern");
        const expression = array
          ? `(select group_concat(value, ' ') from json_each(${array}))`
          : field;
        const folded = lowerExpression(expression);
        const term = /^(%?)((?:\\.|[^\\%_])*)(%?)$/s.exec(pattern);
        // The API escapes substring searches. instr also avoids workerd's
        // 50-byte LIKE limit for long customer names.
        if (term) {
          const value = term[2]!.replace(/\\(.)/gs, "$1");
          const key = lowerExpression(parameter(params, value));
          if (!term[1] && !term[3]) return `${folded} = ${key}`;
          if (!value || (term[1] && term[3])) return `instr(${folded}, ${key}) > 0`;
          if (!term[1]) return `instr(${folded}, ${key}) = 1`;
          return `substr(${folded}, -length(${key})) = ${key}`;
        }
        if (new TextEncoder().encode(pattern).byteLength > 50)
          unsupported("complex wildcard pattern");
        return `${folded} like ${lowerExpression(parameter(params, pattern))} escape '\\'`;
      },
    );
}
