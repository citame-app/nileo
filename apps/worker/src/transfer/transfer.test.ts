import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSchema } from "../schema";
import { archiveKey, readArchive, saveArchive } from "./archive";
import { columns, type Frame, type Identity, type Manifest, type Page } from "./format";
import { transfer, transferLocked } from "./index";
import { bunStorage, exportFile, importFile } from "./local";
import { workerTransport } from "./operator";
import { consume, exportSqlite, importSqlite, produce } from "./stream";

const from = { salonId: "test-salon", generation: "initial" };
const to = { ...from, generation: "restored-2026" };
const databases: Database[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

function salon(identity: Identity) {
  const db = new Database(":memory:");
  databases.push(db);
  const storage = bunStorage(db);
  storage.transactionSync(() => installSchema(storage.sql));
  const call = (request: unknown) => transfer(storage, identity, request);
  return { db, sql: storage.sql, call };
}

async function fixture() {
  const source = salon(from);
  source.db.exec(`
    CREATE TABLE _nileo_scratch(private TEXT);
    INSERT INTO _nileo_scratch VALUES ('must-not-transfer');
    INSERT INTO "user"(id, name, email, _nileo_xmin)
      VALUES ('demo', 'Ana', 'ana@example.invalid', 777);
    INSERT INTO session(id, user_id, token, expires_at)
      VALUES ('session-1','demo','fake-private-token','2030-01-01T00:00:00.123456Z');
    INSERT INTO staff_profile(id, display_name) VALUES ('01900000-0000-7000-8000-000000000003','Test');
    INSERT INTO staff_portrait(staff_id, image, version)
      VALUES ('01900000-0000-7000-8000-000000000003', X'00FF10FE','01900000-0000-7000-8000-000000000004');
    INSERT INTO sync_change(seq, entity, op, row_id) VALUES (10,'client','delete','gone');
    UPDATE sqlite_sequence SET seq=61 WHERE name='sync_change';
    INSERT INTO _nileo_sequence VALUES ('stock_receipt_number_seq',122);
    INSERT INTO sync_mutation(mutation_id,device_id,user_id,kind,status,result,applied_seq)
      VALUES ('01900000-0000-7000-8000-000000000005','desk','demo','client.update','applied','{"n":9007199254740993}',10);
  `);
  const frames: Frame[] = [];
  const snapshot = await exportSqlite(source.call, from, async (frame) => {
    frames.push(frame);
  });
  return { source, frames, ...snapshot };
}

async function* stream(frames: unknown[]) {
  yield* frames;
}

async function temporary() {
  const path = await mkdtemp(join(tmpdir(), "nileo-transfer-"));
  directories.push(path);
  return path;
}

test("a lost page acknowledgement can resume and a lost commit reply cannot duplicate effects", async () => {
  const { source, frames, manifest, seal } = await fixture();
  const target = salon(to);
  target.db.exec(
    `CREATE TRIGGER reject_replay BEFORE INSERT ON "user" BEGIN SELECT RAISE(ABORT,'replayed'); END`,
  );
  expect(transferLocked(source.sql)).toBe(true);
  expect(await source.call({ op: "begin-export" })).toEqual(manifest);
  expect(JSON.stringify(frames)).not.toContain("must-not-transfer");
  expect(JSON.stringify(frames)).not.toContain("_nileo_xmin");
  expect(manifest.cursor).toBe(10);
  expect(manifest.sequences.sync_change_seq_seq).toBe(61);
  const id = manifest.id;
  await expect(
    importSqlite(async (req) => {
      const reply = await target.call(req);
      if (req.op === "write") throw new Error("offline");
      return reply;
    }, stream(frames)),
  ).rejects.toThrow("offline");
  expect(transferLocked(target.sql)).toBe(true);
  expect(await target.call({ op: "status" })).toMatchObject({ phase: "import", index: 1 });
  expect([...target.sql.exec("SELECT * FROM session")]).toHaveLength(0);
  await expect(target.call({ op: "finish", id, seal })).rejects.toThrow("incomplete_transfer");
  await expect(
    importSqlite(async (req) => {
      const reply = await target.call(req);
      if (req.op === "finish") throw new Error("lost reply");
      return reply;
    }, stream(frames)),
  ).rejects.toThrow("lost reply");
  expect(await target.call({ op: "status" })).toMatchObject({
    phase: "ready",
    digest: seal.digest,
  });
  expect(await importSqlite(target.call, stream(frames))).toEqual({ manifest, seal });
  expect(transferLocked(target.sql)).toBe(true);
  await expect(target.call({ op: "release", id, digest: "wrong" })).rejects.toThrow(
    "unexpected_phase",
  );
  await expect(target.call({ op: "abort", id })).rejects.toThrow("unexpected_phase");
  await target.call({ op: "release", id, digest: seal.digest });
  await source.call({ op: "release", id });
  expect(transferLocked(target.sql)).toBe(false);
  expect(transferLocked(source.sql)).toBe(false);
  expect([...target.sql.exec('SELECT _nileo_xmin FROM "user"')]).toEqual([{ _nileo_xmin: 1 }]);
  expect([...target.sql.exec("SELECT token,expires_at FROM session")]).toEqual([
    { token: "fake-private-token", expires_at: "2030-01-01T00:00:00.123456Z" },
  ]);
  expect([...target.sql.exec("SELECT hex(image) AS hex FROM staff_portrait")]).toEqual([
    { hex: "00FF10FE" },
  ]);
  expect([...target.sql.exec("SELECT result,applied_seq FROM sync_mutation")]).toEqual([
    { result: '{"n":9007199254740993}', applied_seq: 10 },
  ]);
  expect([
    ...target.sql.exec("SELECT value FROM _nileo_sequence WHERE name='stock_receipt_number_seq'"),
  ]).toEqual([{ value: 122 }]);
  expect([
    ...target.sql.exec(
      "INSERT INTO sync_change(entity,op,row_id) VALUES('client','upsert','fresh') RETURNING seq",
    ),
  ]).toEqual([{ seq: 62 }]);
  expect(() =>
    target.db.exec(
      `INSERT INTO "user"(id,name,email) VALUES('next','Next','next@example.invalid')`,
    ),
  ).toThrow("replayed");
  await expect(importSqlite(target.call, stream(frames))).rejects.toThrow("target_not_empty");
});

test("only one concurrent page advances the lock, abort removes staging and keeps the seed", async () => {
  const { frames, manifest } = await fixture();
  const target = salon(to);
  const id = manifest.id;
  await target.call({ op: "begin-import", manifest });
  const send = () => target.call({ op: "write", id, page: frames[1] });
  const results = await Promise.allSettled([send(), send()]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(await target.call({ op: "status" })).toMatchObject({ phase: "import", index: 1 });
  await expect(target.call({ op: "write", id, page: frames[1] })).rejects.toThrow(
    "unexpected_page",
  );
  await expect(target.call({ op: "abort", id: crypto.randomUUID() })).rejects.toThrow(
    "wrong_transfer",
  );
  await expect(target.call({ op: "begin-export" })).rejects.toThrow("transfer_busy");
  await target.call({ op: "abort", id });
  expect(transferLocked(target.sql)).toBe(false);
  expect([...target.sql.exec("SELECT * FROM counter_payment_method")]).toHaveLength(2);
  expect([
    ...target.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '_nileo_transfer_rows_*'"),
  ]).toEqual([]);
  await importSqlite(target.call, stream(frames));
});

test("foreign key failure rolls back publication and reinstates the installed triggers", async () => {
  const { frames, manifest } = await fixture();
  const target = salon(to);
  target.db.exec(
    `CREATE TRIGGER reject_replay BEFORE INSERT ON "user" BEGIN SELECT RAISE(ABORT,'replayed'); END`,
  );
  const invalid: Frame[] = [];
  await produce(
    manifest,
    async function* (table) {
      for (const frame of structuredClone(frames)) {
        if (frame.kind !== "page" || frame.table !== table) continue;
        if (table === "session") frame.rows[0]![columns.session!.indexOf("user_id")] = "missing";
        yield frame.rows;
      }
    },
    async (frame) => {
      invalid.push(frame);
    },
  );
  await expect(importSqlite(target.call, stream(invalid))).rejects.toThrow("foreign_key_failure");
  expect(transferLocked(target.sql)).toBe(true);
  expect([...target.sql.exec('SELECT * FROM "user"')]).toHaveLength(0);
  expect([...target.sql.exec("SELECT * FROM counter_payment_method")]).toHaveLength(2);
  expect([...target.sql.exec("SELECT * FROM _nileo_sequence")]).toHaveLength(0);
  expect(() =>
    target.db.exec(
      `INSERT INTO "user"(id,name,email) VALUES('next','Next','next@example.invalid')`,
    ),
  ).toThrow("replayed");
  await target.call({ op: "abort", id: manifest.id });
  await importSqlite(target.call, stream(frames));
});

test("the destination fences salons, replica generations, release schemas, and customized seeds", async () => {
  const { manifest } = await fixture();
  const target = salon(to);
  const begin = (patch: Record<string, unknown>) =>
    target.call({ op: "begin-import", manifest: { ...manifest, ...patch } });
  await expect(begin({ salonId: "another" })).rejects.toThrow("wrong_salon");
  await expect(begin({ generation: to.generation })).rejects.toThrow("fresh_generation_required");
  await expect(
    salon(from).call({ op: "begin-import", manifest: { ...manifest, generation: to.generation } }),
  ).rejects.toThrow("fresh_generation_required");
  await expect(begin({ version: 2 })).rejects.toThrow("unsupported_version");
  await expect(begin({ schemaHash: "old" })).rejects.toThrow("schema_mismatch");
  await expect(begin({ ledgerHash: "old" })).rejects.toThrow("schema_mismatch");
  await expect(begin({ cursor: 100 })).rejects.toThrow("invalid_cursor");
  await expect(begin({ counts: { ...manifest.counts, _nileo_runtime: 0 } })).rejects.toThrow(
    "schema_mismatch",
  );
  target.db.exec("UPDATE counter_payment_method SET enabled=0 WHERE builtin='cash'");
  await expect(begin({})).rejects.toThrow("target_not_empty");
  expect(transferLocked(target.sql)).toBe(false);
  target.db.exec("CREATE TABLE new_app_table(id INTEGER PRIMARY KEY)");
  await expect(target.call({ op: "begin-export" })).rejects.toThrow("schema_mismatch");
  expect(transferLocked(target.sql)).toBe(false);
});

test("count, digest, order and cursor checks reject corrupted streams", async () => {
  const { frames, manifest, seal } = await fixture();
  const page = frames.find((f): f is Page => f.kind === "page" && f.table === "sync_change")!;
  const invalid = (replacement: unknown) =>
    consume(stream(frames.map((f) => (f === page ? replacement : f))));
  await expect(invalid({ ...page, digest: "0".repeat(64) })).rejects.toThrow("digest_mismatch");
  await expect(invalid({ ...page, index: 123 })).rejects.toThrow("unexpected_page");
  await expect(invalid({ ...page, rows: [...page.rows, ...page.rows] })).rejects.toThrow(
    "count_mismatch",
  );
  const values = structuredClone(page.rows);
  values[0]![columns.sync_change!.indexOf("seq")] = Number.MAX_SAFE_INTEGER + 1;
  await expect(invalid({ ...page, rows: values })).rejects.toThrow("unsafe_integer");
  await expect(consume(stream(frames.slice(0, -1)))).rejects.toThrow("incomplete_transfer");
  await expect(consume(stream([...frames, seal]))).rejects.toThrow("trailing_data");
  const changed: Manifest = { ...manifest, generation: "changed" };
  await expect(consume(stream([changed, ...frames.slice(1)]))).rejects.toThrow("digest_mismatch");
  const source = salon(from);
  source.db.exec(
    "PRAGMA foreign_keys=OFF; INSERT INTO session(id,token,user_id,expires_at) VALUES('1','bad','absent','2030-01-01T00:00:00.000Z'); PRAGMA foreign_keys=ON",
  );
  await expect(source.call({ op: "begin-export" })).rejects.toThrow("foreign_key_failure");
});

test("private archives and local databases reject replacement, tampering, truncation and the wrong key", async () => {
  const { source, seal } = await fixture();
  const dir = await temporary();
  const path = join(dir, "transfer.nileo");
  const dbPath = join(dir, "restored.db");
  const key = archiveKey(Buffer.alloc(32, 1).toString("base64"));
  const save = () => saveArchive(path, key, (emit) => exportSqlite(source.call, from, emit));
  const verified = await save();
  expect(verified.seal).toEqual(seal);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const bytes = await readFile(path);
  expect(bytes.includes("fake-private-token")).toBe(false);
  await expect(save()).rejects.toThrow();
  expect(await readFile(path)).toEqual(bytes);
  expect((await importFile(dbPath, to, readArchive(path, key))).seal).toEqual(seal);
  expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
  await expect(importFile(dbPath, to, readArchive(path, key))).rejects.toThrow();
  const exported = await exportFile(dbPath, to, async () => {});
  expect(exported.manifest.sequences).toEqual(verified.manifest.sequences);
  expect(exported.manifest.counts).toEqual(verified.manifest.counts);
  await expect(consume(readArchive(path, Buffer.alloc(32, 2)))).rejects.toThrow(
    "invalid_archive_or_key",
  );
  await writeFile(path, bytes.subarray(0, -1));
  await expect(consume(readArchive(path, key))).rejects.toThrow("truncated_archive");
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  await writeFile(path, bytes);
  await expect(consume(readArchive(path, key))).rejects.toThrow("invalid_archive_or_key");
  await chmod(path, 0o644);
  await expect(consume(readArchive(path, key))).rejects.toThrow("private_file_required");
});

test("pending deferred work and receipts beyond the last change cannot be exported", async () => {
  const source = salon(from);
  source.db.exec("CREATE TABLE _nileo_sync(position INTEGER); INSERT INTO _nileo_sync VALUES(1)");
  await expect(source.call({ op: "begin-export" })).rejects.toThrow("deferred_work_pending");
  source.db.exec(`DELETE FROM _nileo_sync;
    INSERT INTO sync_mutation(mutation_id,device_id,kind,status,applied_seq)
      VALUES ('01900000-0000-7000-8000-000000000005','desk','client.update','applied',3)`);
  await expect(source.call({ op: "begin-export" })).rejects.toThrow("invalid_cursor");
  expect(transferLocked(source.sql)).toBe(false);
});

test("the operator rejects URL credentials, unencrypted remote connections and HTTP redirects", async () => {
  for (const url of [
    "http://example.invalid/_nileo/transfer",
    "https://secret@example.invalid/_nileo/transfer",
    "https://example.invalid/_nileo/transfer?token=bad",
    "https://example.invalid/anything",
  ]) {
    expect(() => workerTransport(url, "synthetic", to)).toThrow("invalid_worker_url");
  }
  expect(() => archiveKey("synthetic")).toThrow("invalid_archive_key");
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push(url.pathname);
      if (url.pathname !== "/_nileo/transfer") return Response.json({ unexpected: true });
      return Response.redirect(new URL("/other", url).href, 307);
    },
  });
  try {
    const remote = workerTransport(new URL("/_nileo/transfer", server.url).href, "synthetic", to);
    await expect(remote({ op: "status" })).rejects.toThrow();
    expect(seen).toEqual(["/_nileo/transfer"]);
  } finally {
    await server.stop(true);
  }
});
