import type { TransactionSQL } from "bun";
import {
  assertNotBooksyReviewDatabase,
  assertOperationalDatabase,
  connectToNamedDatabase,
  DEFAULT_DB_OPTIONS,
  verifyMigrationLedger,
} from "@sob/db";
import { columnTypes } from "../schema";
import { sourceLedgerSha256 } from "../schema/generated";
import { deliveryInProgress } from "./deliveries";
import {
  archiveTimestamp,
  check,
  checkDestination,
  checkEmpty,
  checkInventory,
  columns,
  createManifest,
  encodedSize,
  hash,
  integer,
  pageBytes,
  pageRows,
  quote,
  sequenceNames,
  sequences,
  tables,
  TransferError,
  type Counts,
  type Identity,
  type Inventory,
  type Row,
  type Value,
} from "./format";
import { consume, produce, type Sink, type Snapshot } from "./stream";

const relation = (table: string) => `public.${quote(table)}`;

async function verifySchema(tx: TransactionSQL) {
  const ledger = await tx<{ stamp: string; hash: string }[]>`
    SELECT created_at::text AS stamp, hash FROM drizzle.__drizzle_migrations ORDER BY created_at, id`;
  check(
    (await hash(ledger.map((r) => [Number(r.stamp), r.hash]))) === sourceLedgerSha256,
    "ledger_mismatch",
  );
  const actual = await tx<{ t: string; c: string; type: string }[]>`
    SELECT c.relname AS t, a.attname AS c, t.typname AS type
      FROM pg_class c JOIN pg_attribute a ON c.oid = a.attrelid JOIN pg_type t ON t.oid = a.atttypid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
        AND NOT a.attisdropped AND a.attnum > 0
        AND left(c.relname,7) <> '_nileo_' AND left(a.attname,7) <> '_nileo_'`;
  check(actual.length === Object.values(columns).flat().length, "schema_mismatch");
  for (const row of actual) check(columnTypes[row.t]?.[row.c] === row.type, "schema_mismatch");
  const counters = await tx<{ name: string; valid: boolean }[]>`
    SELECT sequencename AS name, increment_by = 1 AND min_value = 1 AND cache_size = 1 AND NOT cycle AS valid
      FROM pg_sequences WHERE schemaname = 'public' AND left(sequencename,7) <> '_nileo_'`;
  check(
    counters.length === sequenceNames.length &&
      counters.every((row) => row.valid && sequenceNames.includes(row.name)),
    "sequence_mismatch",
  );
  const [constraints] = await tx`
    SELECT current_setting('session_replication_role') <> 'origin' OR
      EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        AND contype IN ('f','c') AND (NOT convalidated OR NOT conenforced)) OR
      EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = 'public'::regnamespace AND t.tgisinternal AND t.tgenabled NOT IN ('O','A'))
      AS invalid`;
  check(!constraints.invalid, "unvalidated_constraints");
}

async function database(
  url: string,
  mode: "export" | "import",
  action: (tx: TransactionSQL) => Promise<Snapshot>,
) {
  assertNotBooksyReviewDatabase(url);
  const connection = await connectToNamedDatabase(url, {
    ...DEFAULT_DB_OPTIONS,
    poolMax: 1,
    statementTimeoutMs: 0,
    idleInTransactionTimeoutMs: 0,
  });
  try {
    await assertOperationalDatabase(connection.db);
    const expected = await verifyMigrationLedger(connection.db);
    check(expected.ledgerSha256 === sourceLedgerSha256, "ledger_mismatch");
    return await connection.client.begin("isolation level repeatable read", async (tx) => {
      // Let short maintenance finish within lock_timeout, before the first SELECT fixes the snapshot.
      const lock = mode === "export" ? "SHARE" : "ACCESS EXCLUSIVE";
      await tx.unsafe(`LOCK TABLE drizzle.__drizzle_migrations, ${tables.map(relation).join(",")}
        IN ${lock} MODE`);
      await tx.unsafe("SET LOCAL search_path = pg_catalog, public");
      await tx.unsafe("SET LOCAL row_security = off");
      await tx.unsafe("SET LOCAL DateStyle = 'ISO, YMD'");
      await tx.unsafe("SET LOCAL TIME ZONE 'UTC'");
      await verifySchema(tx);
      return action(tx);
    });
  } finally {
    await connection.close();
  }
}

async function inventory(tx: TransactionSQL): Promise<Inventory> {
  check(!(await tx.unsafe(deliveryInProgress)).length, "delivery_in_progress");
  const counts: Counts = {};
  const counters: Counts = {};
  const totals = await tx.unsafe<{ t: string; n: string }[]>(
    tables
      .map((t) => `SELECT '${t}' AS t, count(*)::text AS n FROM ${relation(t)}`)
      .join(" UNION ALL "),
  );
  for (const row of totals) counts[row.t] = Number(row.n);
  let cursor = 0;
  for (const [table, column] of sequences) {
    const name = `${table}_${column}_seq`;
    const [seq] = await tx.unsafe(`
      SELECT (last_value - (NOT is_called)::integer)::text AS allocated,
        (SELECT coalesce(max(${quote(column)}),0)::text FROM ${relation(table)}) AS recorded
      FROM ${relation(name)}`);
    const value = Number(seq.allocated);
    const max = Number(seq.recorded);
    check(integer(value) && integer(max), "unsafe_integer");
    counters[name] = Math.max(value, max);
    if (table === "sync_change") cursor = max;
  }
  const receipts =
    await tx`SELECT 1 FROM public.sync_mutation WHERE applied_seq > ${cursor} OR applied_seq < 0 LIMIT 1`;
  check(!receipts.length, "invalid_cursor");
  return { counts, sequences: counters, cursor };
}

function encodeColumn(table: string, column: string) {
  const field = quote(column);
  const type = columnTypes[table]![column]!;
  let expression = field;
  if (type === "timestamptz") {
    expression = `CASE WHEN ${field} IS NOT NULL AND
      (NOT isfinite(${field}) OR extract(year FROM ${field}) NOT BETWEEN 1 AND 9999)
      THEN 'invalid' ELSE to_char(${field} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`;
  } else if (type === "bytea") {
    expression = `replace(encode(${field}, 'base64'), chr(10), '')`;
  } else if (type === "bool") {
    expression = `${field}::integer`;
  } else if (type.startsWith("_")) {
    expression = `CASE WHEN array_lower(${field},1) <> 1 THEN 'null' ELSE to_json(${field})::text END`;
  } else if (type !== "int2" && type !== "int4") {
    expression = `${field}::text`;
  }
  return `${expression} AS ${field}`;
}

async function* readTable(tx: TransactionSQL, table: string) {
  const names = columns[table]!;
  const fields = names.map((name) => encodeColumn(table, name));
  const size = names.some((name) => columnTypes[table]![name] === "bytea") ? 1 : pageRows;
  await tx.unsafe(`DECLARE transfer_rows NO SCROLL CURSOR FOR SELECT ${fields.join(",")}
    FROM ${relation(table)}`);
  for (;;) {
    const result = await tx.unsafe<Record<string, Value>[]>(
      `FETCH FORWARD ${size} FROM transfer_rows`,
    );
    let batch: Row[] = [];
    let bytes = 2;
    for (const record of result) {
      const row = names.map((name) => {
        const value = record[name]!;
        const type = columnTypes[table]![name];
        if (value === null) return null;
        if (type === "int8" || type === "float4") return Number(value);
        if (type === "timestamptz") return archiveTimestamp(String(value));
        return value;
      });
      const length = encodedSize(row) + 1;
      if (batch.length && bytes + length > pageBytes) {
        yield batch;
        batch = [];
        bytes = 2;
      }
      bytes += length;
      batch.push(row);
    }
    if (batch.length) yield batch;
    if (result.length < size) break;
  }
  await tx.unsafe("CLOSE transfer_rows");
}

export function exportPostgres(url: string, identity: Identity, emit: Sink) {
  return database(url, "export", async (tx) => {
    const m = createManifest(identity, "postgres", await inventory(tx));
    const result = await produce(m, (table) => readTable(tx, table), emit);
    checkInventory(m, await inventory(tx));
    return result;
  });
}

function decodeColumn(type: string, index: number) {
  const value = `(data ->> ${index})`;
  if (type.startsWith("_")) {
    const target = quote(type.slice(1));
    return `CASE WHEN ${value} IS NOT NULL THEN ARRAY(SELECT jsonb_array_elements_text(${value}::jsonb))::${target}[] END`;
  }
  if (type === "bytea") return `decode(${value}, 'base64')`;
  if (type === "bool") return `${value}::integer::boolean`;
  return `${value}::${quote(type)}`;
}

async function prepareRestore(tx: TransactionSQL) {
  const actual = await inventory(tx);
  const seeds = await tx`SELECT id::text, builtin, name, kind, enabled::integer, position,
    created_at::text, updated_at::text, terminal_secret, terminal_url
    FROM public.counter_payment_method ORDER BY id LIMIT 3`;
  checkEmpty(actual, seeds);
  const triggers = await tx<{ t: string; enabled: boolean }[]>`
    SELECT DISTINCT c.relname AS t, t.tgenabled = 'O' AS enabled
      FROM pg_trigger t JOIN pg_class c ON t.tgrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal`;
  const fks = await tx<{ t: string; name: string }[]>`
    SELECT c.relname AS t, k.conname AS name FROM pg_constraint k JOIN pg_class c ON k.conrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND k.contype = 'f' AND NOT k.condeferrable`;
  check(
    triggers.every(({ t, enabled }) => enabled && tables.includes(t)),
    "unexpected_trigger",
  );
  check(
    fks.every(({ t }) => tables.includes(t)),
    "unexpected_constraint",
  );
  // Foreign keys stay active, including cycles. ALTER and trigger changes roll back with the data.
  const constraints = fks.map(
    ({ t, name }) => `ALTER TABLE ${relation(t)} ALTER CONSTRAINT ${quote(name)}`,
  );
  await tx.unsafe(
    [
      ...triggers.map(({ t }) => `ALTER TABLE ${relation(t)} DISABLE TRIGGER USER`),
      ...constraints.map((sql) => `${sql} DEFERRABLE`),
      "SET CONSTRAINTS ALL DEFERRED",
      "DELETE FROM public.counter_payment_method",
    ].join(";\n"),
  );
  return async () => {
    await tx.unsafe(
      [
        "SET CONSTRAINTS ALL IMMEDIATE",
        ...constraints.map((sql) => `${sql} NOT DEFERRABLE`),
        ...triggers.map(({ t }) => `ALTER TABLE ${relation(t)} ENABLE TRIGGER USER`),
      ].join(";\n"),
    );
  };
}

export function importPostgres(url: string, identity: Identity, input: AsyncIterable<unknown>) {
  return database(url, "import", async (tx) => {
    let finish: (() => Promise<void>) | undefined;
    const result = await consume(input, async (frame) => {
      if (frame.kind === "manifest") {
        checkDestination(frame, identity);
        finish = await prepareRestore(tx);
      } else if (frame.kind === "page") {
        const names = columns[frame.table]!;
        const values = names.map((c, i) => decodeColumn(columnTypes[frame.table]![c]!, i));
        await tx.unsafe(
          `INSERT INTO ${relation(frame.table)} (${names.map(quote).join(",")})
          OVERRIDING SYSTEM VALUE SELECT ${values.join(",")}
          FROM jsonb_array_elements($1::text::jsonb) AS rows(data)`,
          [JSON.stringify(frame.rows)],
        );
      }
    });
    if (!finish) throw new TransferError("incomplete_transfer");
    await finish();
    for (const name of sequenceNames) {
      const next = result.manifest.sequences[name]! + 1;
      await tx.unsafe(`ALTER SEQUENCE ${relation(name)} RESTART WITH ${next}`);
    }
    checkInventory(result.manifest, await inventory(tx));
    return result;
  });
}
