import { columnTypes, rebuildNameIndexes, schemaVersion } from "../schema";
import { canExportGeneration, restoredGeneration } from "../generation";
import { schemaDigest } from "../schema/generated";
import { checkWorkerDeliveries } from "./deliveries";
import {
  acceptPage,
  archiveTimestamp,
  check,
  checkDestination,
  checkEmpty,
  checkInventory,
  checkWorkerSender,
  columns,
  createManifest,
  decodeUtf8,
  encodedSize,
  integer,
  manifest,
  object,
  pageBytes,
  pageRows,
  quote,
  sequences,
  start,
  tables,
  TransferError,
  validateIdentity,
  validateRows,
  verifySeal,
  type Counts,
  type Identity,
  type Inventory,
  type Manifest,
  type Progress,
  type Value,
} from "./format";

export interface Sql {
  exec(query: string, ...params: (Value | ArrayBuffer)[]): Iterable<Record<string, unknown>>;
}
export interface Storage {
  sql: Sql;
  transactionSync<T>(fn: () => T): T;
}
type Session = {
  identity: Identity;
  manifest: Manifest;
} & (
  { phase: "export"; deliveriesChecked?: true } | { phase: "import" | "ready"; progress: Progress }
);

function first(sql: Sql, query: string, ...params: Value[]) {
  const [row] = sql.exec(query, ...params);
  return row;
}

function saved(sql: Sql) {
  if (!first(sql, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_nileo_transfer'"))
    return;
  return first(sql, "SELECT state FROM _nileo_transfer WHERE id = 1");
}

function readSession(sql: Sql): Session | undefined {
  const row = saved(sql);
  if (row) return JSON.parse(String(row.state));
}

export function transferLocked(sql: Sql): boolean {
  return !!saved(sql);
}

function installTransferTable(sql: Sql) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS _nileo_transfer(id INTEGER PRIMARY KEY CHECK(id = 1), state TEXT NOT NULL)",
  );
}

/** Recheck the live lock by primary key without scanning sqlite_master on every request. */
export function openTransferGuard(sql: Sql) {
  installTransferTable(sql);
  return () => !!first(sql, "SELECT 1 FROM _nileo_transfer WHERE id = 1");
}

function save(sql: Sql, session: Session) {
  installTransferTable(sql);
  sql.exec(
    "INSERT OR REPLACE INTO _nileo_transfer(id, state) VALUES (1, ?)",
    JSON.stringify(session),
  );
}

function checkSchema(sql: Sql) {
  const installed = first(
    sql,
    "SELECT version, digest FROM _nileo_schema ORDER BY version DESC LIMIT 1",
  );
  check(
    installed?.version === schemaVersion && installed.digest === schemaDigest,
    "schema_mismatch",
  );
  const all = Array.from(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'"), (r) =>
    String(r.name),
  );
  const names = all.filter((name) => !/^(?:sqlite_|_cf_|_nileo_)/.test(name)).sort();
  for (const queue of ["_nileo_checks", "_nileo_ledger", "_nileo_sync", "_nileo_context"]) {
    if (all.includes(queue))
      check(!first(sql, `SELECT 1 FROM ${quote(queue)} LIMIT 1`), "deferred_work_pending");
  }
  check(JSON.stringify(names) === JSON.stringify(tables), "schema_mismatch");
  for (const table of tables) {
    const actual = Array.from(sql.exec(`PRAGMA table_info(${quote(table)})`), (r) => String(r.name))
      .filter((name) => !name.startsWith("_nileo_"))
      .sort();
    check(JSON.stringify(actual) === JSON.stringify(columns[table]), "schema_mismatch");
  }
  check(first(sql, "PRAGMA foreign_keys")?.foreign_keys === 1, "foreign_keys_disabled");
}

function inventory(sql: Sql): Inventory {
  check(!first(sql, "PRAGMA foreign_key_check"), "foreign_key_failure");
  checkWorkerDeliveries(sql);
  const counts: Counts = {};
  const counters: Counts = {};
  let cursor = 0;
  for (const table of tables) {
    counts[table] = Number(first(sql, `SELECT count(*) AS n FROM ${quote(table)}`)?.n);
  }
  for (const [table, column] of sequences) {
    const name = `${table}_${column}_seq`;
    const max = first(sql, `SELECT coalesce(max(${quote(column)}),0) AS n FROM ${quote(table)}`)?.n;
    const saved =
      table === "sync_change" || table === "service_price_history"
        ? first(sql, "SELECT seq AS n FROM sqlite_sequence WHERE name = ?", table)
        : first(sql, "SELECT value AS n FROM _nileo_sequence WHERE name = ?", name);
    const value = saved?.n ?? 0;
    check(integer(max) && integer(value), "unsafe_integer");
    counters[name] = Math.max(max, value);
    if (table === "sync_change") cursor = max;
  }
  check(
    !first(
      sql,
      "SELECT 1 FROM sync_mutation WHERE applied_seq > ? OR applied_seq < 0 LIMIT 1",
      cursor,
    ),
    "invalid_cursor",
  );
  return { counts, sequences: counters, cursor };
}

function checkFresh(sql: Sql) {
  checkEmpty(inventory(sql), [
    ...sql.exec("SELECT * FROM counter_payment_method ORDER BY id LIMIT 3"),
  ]);
}

function base64(value: ArrayBuffer | Uint8Array) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(raw);
}

function archiveValue(type: string, value: unknown) {
  if (value instanceof ArrayBuffer || value instanceof Uint8Array) {
    if (type === "bytea") return base64(value);
    value = decodeUtf8(value);
  }
  if (typeof value !== "string") return value;
  if (type === "timestamptz") return archiveTimestamp(value);
  if (type === "uuid") return value.toLowerCase();
  if (type === "_uuid") {
    const ids: unknown = JSON.parse(value);
    check(Array.isArray(ids), "invalid_array");
    return JSON.stringify(
      ids.map((id) => {
        if (id === null) return null;
        check(typeof id === "string", "invalid_uuid");
        return id.toLowerCase();
      }),
    );
  }
  return value;
}

function readPage(sql: Sql, session: Session, request: Record<string, unknown>) {
  const { table, after } = request;
  check(
    session.phase === "export" && typeof table === "string" && tables.includes(table),
    "unexpected_table",
  );
  if (!session.deliveriesChecked) checkWorkerDeliveries(sql);
  check(
    after === null || (typeof after === "number" && Number.isSafeInteger(after)),
    "invalid_cursor",
  );
  const names = columns[table]!;
  const limit = names.some((name) => columnTypes[table]![name] === "bytea") ? 1 : pageRows;
  // Read SQLite text as bytes before the driver can replace malformed UTF-8.
  const fields = names.map((name) => {
    const field = quote(name);
    return `CASE WHEN typeof(${field})='text' THEN CAST(${field} AS BLOB) ELSE ${field} END AS ${field}`;
  });
  const query = `SELECT rowid AS _nileo_rowid, ${fields.join(",")} FROM ${quote(table)}
    ${after === null ? "" : "WHERE rowid > ?"} ORDER BY rowid LIMIT ${limit}`;
  const rows: unknown[][] = [];
  let end = after;
  let bytes = 2;
  for (const record of sql.exec(query, ...(after === null ? [] : [after]))) {
    const row = names.map((name) => archiveValue(columnTypes[table]![name]!, record[name]));
    bytes += encodedSize(row) + 1;
    if (bytes > pageBytes && rows.length) break;
    check(
      typeof record._nileo_rowid === "number" && Number.isSafeInteger(record._nileo_rowid),
      "unsafe_integer",
    );
    end = record._nileo_rowid;
    rows.push(row);
  }
  validateRows(table, rows);
  return { rows, after: end };
}

function staging(table: string) {
  return quote(`_nileo_transfer_rows_${table}`);
}

function storageColumn(table: string, name: string, input: string) {
  if (columnTypes[table]![name] !== "timestamptz") return input;
  return `CASE WHEN length(${input}) < 27 THEN
    substr(${input},1,19) || '.' || substr(rtrim(substr(${input},21),'Z') || '000000',1,6) || 'Z'
    ELSE ${input} END`;
}

function stage(sql: Sql, table: string, rows: Value[][], firstPage: boolean) {
  const names = columns[table]!;
  const fields = names.map(quote).join(",");
  if (firstPage)
    sql.exec(`CREATE TABLE ${staging(table)} AS SELECT ${fields} FROM ${quote(table)} WHERE 0`);
  const values = names.map((name, i) => storageColumn(table, name, `?${i + 1}`));
  const query = `INSERT INTO ${staging(table)} (${fields}) VALUES (${values.join(",")})`;
  for (const row of rows) {
    sql.exec(
      query,
      ...row.map((v, i) => {
        if (v === null || columnTypes[table]![names[i]!] !== "bytea") return v;
        const raw = atob(String(v));
        return Uint8Array.from(raw, (c) => c.charCodeAt(0)).buffer;
      }),
    );
  }
}

function restoreSequences(sql: Sql, counters: Counts) {
  for (const [table, column] of sequences) {
    const name = `${table}_${column}_seq`;
    const value = counters[name]!;
    if (table === "sync_change" || table === "service_price_history") {
      sql.exec("DELETE FROM sqlite_sequence WHERE name = ?", table);
      sql.exec("INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)", table, value);
    } else {
      sql.exec("INSERT OR REPLACE INTO _nileo_sequence(name, value) VALUES (?, ?)", name, value);
    }
  }
}

function publish(sql: Sql, m: Manifest) {
  checkSchema(sql);
  checkFresh(sql);
  if (m.counts.email_delivery)
    checkWorkerSender(first(sql, `SELECT settings FROM ${staging("email_delivery")}`)?.settings);
  const triggers = [
    ...sql.exec(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid",
    ),
  ].filter((row) => tables.includes(String(row.tbl_name)));
  // Replay only definitions from this installed schema. The archive never carries executable SQL.
  for (const trigger of triggers) sql.exec(`DROP TRIGGER ${quote(String(trigger.name))}`);
  sql.exec("PRAGMA defer_foreign_keys = ON");
  sql.exec("DELETE FROM counter_payment_method");
  for (const table of tables) {
    if (!m.counts[table]) continue;
    const names = columns[table]!;
    const fields = names.map(quote).join(",");
    const values = names.map((name) => storageColumn(table, name, quote(name))).join(",");
    sql.exec(`INSERT INTO ${quote(table)} (${fields}) SELECT ${values} FROM ${staging(table)}`);
    sql.exec(`DROP TABLE ${staging(table)}`);
  }
  restoreSequences(sql, m.sequences);
  rebuildNameIndexes(sql);
  for (const trigger of triggers) sql.exec(String(trigger.sql));
  checkInventory(m, inventory(sql));
}

function status(session?: Session) {
  if (!session) return { phase: "idle" };
  return {
    phase: session.phase,
    id: session.manifest.id,
    cursor: session.manifest.cursor,
    generation: session.identity.generation,
    ...(session.phase === "export"
      ? {}
      : { index: session.progress.index, digest: session.progress.digest }),
  };
}

function current(sql: Sql, identity: Identity, id?: unknown) {
  const session = readSession(sql);
  if (!session) return;
  check(
    session.identity.salonId === identity.salonId &&
      session.identity.generation === identity.generation,
    "identity_changed",
  );
  check(id === session.manifest.id, "wrong_transfer");
  return session;
}

async function dispatch(storage: Storage, identity: Identity, request: Record<string, unknown>) {
  const { sql } = storage;
  const { op, id } = request;
  validateIdentity(identity);
  if ("salonId" in request || "generation" in request) {
    check(
      request.salonId === identity.salonId && request.generation === identity.generation,
      "identity_changed",
    );
  }
  if (op === "status") return status(readSession(sql));
  if (op === "begin-export") {
    return storage.transactionSync(() => {
      const active = readSession(sql);
      if (active) {
        check(
          active.phase === "export" &&
            active.identity.salonId === identity.salonId &&
            active.identity.generation === identity.generation,
          "transfer_busy",
        );
        if (!active.deliveriesChecked) {
          checkWorkerDeliveries(sql);
          save(sql, { ...active, deliveriesChecked: true });
        }
        return manifest(active.manifest);
      }
      checkSchema(sql);
      check(canExportGeneration(sql, identity.generation), "identity_changed");
      const m = createManifest(identity, "sqlite", inventory(sql));
      save(sql, { phase: "export", manifest: m, identity, deliveriesChecked: true });
      return m;
    });
  }
  if (op === "begin-import") {
    const m = manifest(request.manifest);
    checkDestination(m, identity);
    const progress = await start(m);
    return storage.transactionSync(() => {
      const active = current(sql, identity, m.id);
      if (active) {
        check(
          active.phase !== "export" && JSON.stringify(active.manifest) === JSON.stringify(m),
          "transfer_busy",
        );
        return status(active);
      }
      checkSchema(sql);
      checkFresh(sql);
      const session: Session = { phase: "import", manifest: m, identity, progress };
      save(sql, session);
      return status(session);
    });
  }
  const session = current(sql, identity, id);
  check(session, "transfer_missing");
  if (op === "read") return readPage(sql, session, request);
  if (op === "write") {
    check(session.phase === "import", "unexpected_phase");
    const { page, progress } = await acceptPage(session.manifest, session.progress, request.page);
    return storage.transactionSync(() => {
      // The digest runs outside transactionSync. A different request can advance or abort while we await it.
      const active = current(sql, identity, id);
      check(
        active?.phase === "import" && active.progress.digest === session.progress.digest,
        "stale_page",
      );
      stage(sql, page.table, page.rows, session.progress.offset === 0);
      const updated = { ...session, progress };
      save(sql, updated);
      return status(updated);
    });
  }
  return storage.transactionSync(() => {
    if (op === "finish") {
      check(session.phase !== "export", "unexpected_phase");
      verifySeal(session.progress, request.seal);
      if (session.phase === "ready") return status(session);
      publish(sql, manifest(session.manifest));
      restoredGeneration(sql, session.manifest.generation, identity.generation);
      const ready: Session = { ...session, phase: "ready" };
      save(sql, ready);
      return status(ready);
    }
    if (op === "abort" && session.phase === "import") {
      for (const table of tables) {
        if (session.manifest.counts[table]) sql.exec(`DROP TABLE IF EXISTS ${staging(table)}`);
      }
    } else {
      check(
        op === "release" &&
          (session.phase === "export" ||
            (session.phase === "ready" && request.digest === session.progress.digest)),
        "unexpected_phase",
      );
    }
    sql.exec("DELETE FROM _nileo_transfer WHERE id = 1");
    return status();
  });
}

export async function transfer(storage: Storage, identity: Identity, request: unknown) {
  try {
    const { salonId, generation } = identity;
    return await dispatch(storage, { salonId, generation }, object(request));
  } catch (error) {
    if (error instanceof TransferError) throw error;
    throw new TransferError("transfer_failed");
  }
}
