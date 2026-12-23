import { Database } from "bun:sqlite";
import { link, lstat, open, unlink } from "node:fs/promises";
import { installSchema } from "../schema";
import { check, type Identity } from "./format";
import { transfer, transferLocked, type Storage } from "./sqlite";
import { exportSqlite, importSqlite, type Sink, type Snapshot } from "./stream";

export function bunStorage(db: Database): Storage {
  db.exec("PRAGMA foreign_keys = ON");
  return {
    sql: {
      exec(query, ...params) {
        const args = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
        return db.query<Record<string, unknown>, typeof args>(query).all(...args);
      },
    },
    transactionSync: (fn) => db.transaction(fn)(),
  };
}

export async function exportFile(path: string, identity: Identity, emit: Sink) {
  const stat = await lstat(path);
  check(stat.isFile() && (stat.mode & 0o077) === 0, "private_file_required");
  const db = new Database(path, { readwrite: true, create: false });
  try {
    const storage = bunStorage(db);
    db.exec("BEGIN IMMEDIATE");
    check(!transferLocked(storage.sql), "transfer_busy");
    return await exportSqlite((request) => transfer(storage, identity, request), identity, emit);
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

export async function importFile(path: string, identity: Identity, input: AsyncIterable<unknown>) {
  const temporary = `${path}.${crypto.randomUUID()}.partial`;
  await (await open(temporary, "wx", 0o600)).close();
  try {
    const db = new Database(temporary, { readwrite: true, create: false });
    let result: Snapshot;
    try {
      const storage = bunStorage(db);
      storage.transactionSync(() => installSchema(storage.sql));
      const call = (request: unknown) => transfer(storage, identity, request);
      result = await importSqlite(call, input);
      await call({ op: "release", id: result.manifest.id, digest: result.seal.digest });
      check(db.query("PRAGMA integrity_check").values()[0]?.[0] === "ok", "integrity_check_failed");
    } finally {
      db.close();
    }
    await link(temporary, path);
    return result;
  } finally {
    await unlink(temporary);
  }
}
