import { parameter, runStatement, unsupported } from "./statement";
import type { Value, WorkerSql } from "./storage";
import { timestampParameter } from "./time";

// Match exactly the shared review protocol: sort by ID, concatenate the
// canonical card state and calculate the same UTF-8 digest as PostgreSQL.
const fingerprint =
  /^select encode\(sha256\(convert_to\((coalesce\(string_agg\( concat\("id", ':', "version", ':', "card_state"\), ',' order by "id" \), ''\)), 'UTF8'\)\), 'hex'\), /i;

export function stampReview(sql: WorkerSql, statement: string, params: Value[]) {
  if (!fingerprint.test(statement)) return;
  const query = statement.replace(fingerprint, "select $1, ");
  return review(sql, query, params);
}

async function review(sql: WorkerSql, query: string, params: Value[]) {
  const [values] = runStatement(sql, query, params).raw();
  if (!values || typeof values[0] !== "string") unsupported("stamp review");
  const input = new TextEncoder().encode(values[0]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  values[0] = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [values];
}

// DML in a CTE is PostgreSQL-only. Feed precisely the changed IDs into the
// event insert in this same storage transaction, including on conflict/error.
export const stampBatch =
  /^with changed as \( (update "stamp_card" set voided_at = \$\d+, updated_at = \$\d+, version = version \+ 1 where id in \(.+\) returning id) \), recorded as \( insert into "stamp_card_event" \(source, card_id, request_hash\) select (\$\d+) \|\| id::text, id, (\$\d+) from changed returning card_id \) select count\(\*\)::int as total from recorded$/i;

export function recordBatch(sql: WorkerSql, batch: RegExpExecArray, params: Value[]) {
  const update = batch[1]!
    .replace(
      /((?:voided|updated)_at = )\$(\d+)/gi,
      (_, field, id) => field + timestampParameter(params, id),
    )
    .replace(/where id in \(\((select .*)\)\) returning id$/i, "where id in ($1) returning id");
  const ids = Array.from(runStatement(sql, update, params).raw(), (row) => row[0]);
  const changed = parameter(params, JSON.stringify(ids));
  const insert = `insert into "stamp_card_event" (source, card_id, request_hash)
    select ${batch[2]} || value, value, ${batch[3]} from json_each(${changed}) returning card_id`;
  const total = Array.from(runStatement(sql, insert, params).raw()).length;
  return [{ total }];
}
