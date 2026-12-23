import type { SQL } from "bun";

export interface Column {
  table: string;
  name: string;
  type: string;
  required: boolean;
  defaultSql: string | null;
  identity: boolean;
  labels: string[];
}

interface Constraint {
  table: string;
  name: string;
  kind: "c" | "f";
  expression: string;
}

interface Index {
  table: string;
  name: string;
  primary: boolean;
  unique: boolean;
  terms: string[];
  predicate: string | null;
  supported: boolean;
}

/** Read the applied catalog, including tables and constraints created only by SQL migrations. */
export async function readCatalog(client: SQL) {
  await client`SET TIME ZONE 'UTC'`;
  const columns = await client<Column[]>`
      SELECT c.table_name AS "table", c.column_name AS name, c.udt_name AS type,
        c.is_nullable = 'NO' AS required, c.column_default AS "defaultSql",
        c.is_identity = 'YES' AS identity,
        ARRAY(SELECT e.enumlabel::text FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = c.udt_name AND t.typnamespace = 'public'::regnamespace
          ORDER BY e.enumsortorder) AS labels
      FROM information_schema.columns c
      WHERE c.table_schema = 'public'
      ORDER BY c.table_name COLLATE "C", c.ordinal_position
    `;
  const constraints = await client<Constraint[]>`
      SELECT t.relname AS "table", c.conname AS name, c.contype::text AS kind,
        CASE WHEN c.contype = 'c' THEN pg_get_expr(c.conbin, c.conrelid, true)
          ELSE pg_get_constraintdef(c.oid, true) END AS expression
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
      WHERE c.connamespace = 'public'::regnamespace AND c.contype IN ('c', 'f')
      ORDER BY t.relname COLLATE "C", c.conname COLLATE "C"
    `;
  const indexes = await client<Index[]>`
      SELECT t.relname AS "table", idx.relname AS name, i.indisprimary AS "primary",
        i.indisunique AS "unique", pg_get_expr(i.indpred, i.indrelid, true) AS predicate,
        ARRAY(SELECT pg_get_indexdef(i.indexrelid, pos, false) ||
            CASE WHEN i.indoption[pos - 1] & 1 = 1 THEN ' DESC' ELSE '' END
          FROM generate_series(1, i.indnkeyatts) AS pos ORDER BY pos) AS terms,
        am.amname = 'btree' AND i.indnkeyatts = i.indnatts AND NOT i.indnullsnotdistinct
          AND i.indisvalid AS supported
      FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_class idx ON idx.oid = i.indexrelid JOIN pg_am am ON am.oid = idx.relam
      WHERE t.relnamespace = 'public'::regnamespace AND NOT i.indisexclusion
      ORDER BY t.relname COLLATE "C", idx.relname COLLATE "C"
    `;
  const exclusions = await client<{ name: string }[]>`
      SELECT conname AS name FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace AND contype = 'x'
      ORDER BY conname COLLATE "C"
    `;
  // Use the release database's own simple lowercase mappings. Surrogates are
  // not Unicode scalar values and cannot be passed to chr().
  const lowercase = await client<{ code: number; mapped: string }[]>`
    SELECT code, lower(chr(code)) AS mapped FROM (
      SELECT generate_series(128, 55295) AS code
      UNION ALL SELECT generate_series(57344, 1114111)
    ) AS characters WHERE lower(chr(code)) <> chr(code) ORDER BY code
  `;
  return { columns, constraints, indexes, exclusions, lowercase };
}

export type Catalog = Awaited<ReturnType<typeof readCatalog>>;
