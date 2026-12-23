import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSchema, previousSchema } from "../schema";
import { archiveKey, readArchive, saveArchive } from "./archive";
import {
  checkWorkerSender,
  columns,
  type Frame,
  type Identity,
  type Manifest,
  type Page,
  validateRows,
} from "./format";
import { openTransferGuard, transfer, transferLocked } from "./index";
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

async function snapshot(source: ReturnType<typeof salon>) {
  const frames: Frame[] = [];
  const { manifest } = await exportSqlite(source.call, from, async (frame) => {
    frames.push(frame);
  });
  await source.call({ op: "release", id: manifest.id });
  return frames;
}

async function replaceValue(frames: Frame[], table: string, field: string, value: string) {
  const result: Frame[] = [];
  const [manifest] = frames;
  if (manifest?.kind !== "manifest") throw new Error("Missing test manifest");
  await produce(
    manifest,
    async function* (name) {
      for (const frame of frames) {
        if (frame.kind !== "page" || frame.table !== name) continue;
        const rows = structuredClone(frame.rows);
        if (name === table) rows[0]![columns[name]!.indexOf(field)] = value;
        yield rows;
      }
    },
    async (frame) => {
      result.push(frame);
    },
  );
  return result;
}

async function temporary() {
  const path = await mkdtemp(join(tmpdir(), "nileo-transfer-"));
  directories.push(path);
  return path;
}

test("a lost page acknowledgement can resume and a lost commit reply cannot duplicate effects", async () => {
  const { source, frames, manifest, seal } = await fixture();
  const target = salon(to);
  const locked = openTransferGuard(target.sql);
  expect(locked()).toBe(false);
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
  expect(locked()).toBe(true);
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
  expect(locked()).toBe(true);
  await target.call({ op: "release", id, digest: seal.digest });
  expect(locked()).toBe(false);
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

test("the sender check accepts Bun JSONB strings with exactly one encoded document", () => {
  for (const settings of [
    { provider: "inherit" },
    { provider: "disabled" },
    { provider: "resend", fromEmail: "mail@example.com", fromName: "Sender" },
  ]) {
    const stored = JSON.stringify(JSON.stringify(settings));
    checkWorkerSender(stored);
    expect(() => checkWorkerSender(JSON.stringify(stored))).toThrow("invalid_email_settings");
  }
  expect(() => checkWorkerSender(JSON.stringify("not an object"))).toThrow(
    "invalid_email_settings",
  );
});

test("the destination stays empty until the salon selects a supported email transport", async () => {
  const source = salon(from);
  const target = salon(to);
  const fromEmail = "mail@example.com";
  const sender = { fromEmail, fromName: "Sender" };
  for (const settings of [
    {
      ...sender,
      provider: "smtp",
      host: "smtp.example.com",
      username: "test",
      encryption: "tls",
      port: 465,
    },
    { ...sender, provider: "gmail" },
    { ...sender, provider: "resend" },
    { provider: "inherit" },
    { provider: "disabled" },
  ]) {
    source.db.run("INSERT OR REPLACE INTO email_delivery(revision,settings) VALUES (?,?)", [
      crypto.randomUUID(),
      JSON.stringify(settings),
    ]);
    const frames = await snapshot(source);
    const { provider } = settings;
    if (provider === "smtp" || provider === "gmail") {
      await expect(importSqlite(target.call, stream(frames))).rejects.toThrow(
        "unsupported_email_provider",
      );
      expect([...target.sql.exec("SELECT * FROM email_delivery")]).toHaveLength(0);
      const [m] = frames;
      if (m?.kind !== "manifest") throw new Error("Missing test manifest");
      expect(await target.call({ op: "status" })).toMatchObject({ phase: "import", id: m.id });
      await target.call({ op: "abort", id: m.id });
      expect(transferLocked(target.sql)).toBeFalse();
    } else {
      const destination = salon(to);
      await importSqlite(destination.call, stream(frames));
      expect([...destination.sql.exec("SELECT * FROM email_delivery")]).toHaveLength(1);
    }
  }
});

test("the CLI checks a worker-bound archive before connecting and preserves PostgreSQL recovery", async () => {
  const source = salon(from);
  source.db.run("INSERT INTO email_delivery(revision, settings) VALUES (?, ?)", [
    crypto.randomUUID(),
    JSON.stringify(
      JSON.stringify({ provider: "gmail", fromName: "Example", fromEmail: "mail@example.com" }),
    ),
  ]);
  const path = join(await temporary(), "snapshot.nileo");
  const rawKey = Buffer.alloc(32, 1).toString("base64");
  await saveArchive(path, archiveKey(rawKey), (emit) => exportSqlite(source.call, from, emit));
  const run = (command: string) =>
    Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "operator.ts"), command, path],
      {
        env: {
          NILEO_TRANSFER_KEY: rawKey,
          NILEO_TRANSFER_SALON_ID: to.salonId,
          NILEO_TRANSFER_GENERATION: to.generation,
        },
      },
    );
  expect(run("verify").exitCode).toBe(0);
  for (const command of ["verify-worker", "import-worker", "import-sqlite"]) {
    const result = run(command);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString().trim()).toBe("unsupported_email_provider");
  }
});

test("foreign key failure rolls back publication and reinstates the installed triggers", async () => {
  const { frames, manifest } = await fixture();
  const target = salon(to);
  target.db.exec(
    `CREATE TRIGGER reject_replay BEFORE INSERT ON "user" BEGIN SELECT RAISE(ABORT,'replayed'); END`,
  );
  const invalid = await replaceValue(frames, "session", "user_id", "missing");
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

test("restoring rows with triggers disabled rebuilds Unicode name indexes", async () => {
  const source = salon(from);
  source.db.run("INSERT INTO inventory_warehouse(id,name) VALUES (?, 'КРЕМ')", [
    crypto.randomUUID(),
  ]);
  const frames = await snapshot(source);
  const restored = salon(to);
  await importSqlite(restored.call, stream(frames));
  expect(() =>
    restored.db.run("INSERT INTO inventory_warehouse(id,name) VALUES (?, 'крем')", [
      crypto.randomUUID(),
    ]),
  ).toThrow(/UNIQUE/);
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
  await expect(
    begin({ schemaVersion: previousSchema.version, schemaHash: previousSchema.digest }),
  ).rejects.toThrow("schema_mismatch");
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
    "PRAGMA foreign_keys=OFF; INSERT INTO session(id,token,user_id,expires_at) VALUES('1','bad','absent','2030-01-01T00:00:00.000000Z'); PRAGMA foreign_keys=ON",
  );
  await expect(source.call({ op: "begin-export" })).rejects.toThrow("foreign_key_failure");
});

function verifyCell(table: string, field: string, value: string | number) {
  const names = columns[table]!;
  expect(names).toContain(field);
  validateRows(table, [names.map((name) => (name === field ? value : null))]);
}

test("verification rejects PostgreSQL-incompatible text in columns, arrays and nested JSON", () => {
  for (const invalid of ["\0", "\ud800", "\udfff", "a\ud800b\udfff"]) {
    expect(() => verifyCell("user", "name", invalid)).toThrow("invalid_text");
    expect(() => verifyCell("client_profile", "tags", JSON.stringify([invalid]))).toThrow(
      "invalid_text",
    );
    for (const value of [invalid, { nested: [{ [invalid]: 1 }] }, [{ nested: [invalid] }]]) {
      expect(() => verifyCell("sync_mutation", "result", JSON.stringify(value))).toThrow(
        "invalid_text",
      );
    }
  }
  expect(() => verifyCell("sync_mutation", "result", '{"x":"\\u0000","x":false}')).toThrow(
    "invalid_text",
  );
});

test("a failed SQLite text export keeps the source locked and the original bytes intact", async () => {
  const source = salon(from);
  source.db.exec(
    "INSERT INTO user(id,name,email) VALUES('u',CAST(X'EDA080' AS TEXT),'u@test.invalid')",
  );
  await expect(snapshot(source)).rejects.toThrow("invalid_text");
  expect(transferLocked(source.sql)).toBe(true);
  expect(source.db.query("SELECT hex(name) FROM user").values()).toEqual([["EDA080"]]);
});

test("escaped text, supplementary characters, JSON numbers and binary zeros survive a transfer", async () => {
  const source = salon(from);
  const name = "\uFEFF🧪 � \\u0000 \\ud800";
  const tags = JSON.stringify([name, null]);
  const details = '{"\\uD83E\\uDDEA":["\\\\u0000","\\\\ud800",90071992547409931234,1e500]}';
  source.db.run("INSERT INTO client_profile(id,name,tags,contact_details) VALUES(?,?,?,?)", [
    crypto.randomUUID(),
    name,
    tags,
    details,
  ]);
  const id = crypto.randomUUID();
  source.db.run("INSERT INTO staff_profile(id,display_name) VALUES(?,?)", [id, name]);
  source.db.run("INSERT INTO staff_portrait(staff_id,image,version) VALUES(?,X'00FFEDA080',?)", [
    id,
    crypto.randomUUID(),
  ]);
  const target = salon(to);
  const frames = await snapshot(source);
  await importSqlite(target.call, stream(frames));
  expect(target.db.query("SELECT name,tags,contact_details FROM client_profile").values()).toEqual([
    [name, tags, details],
  ]);
  expect(target.db.query("SELECT hex(image) FROM staff_portrait").values()).toEqual([
    ["00FFEDA080"],
  ]);
});

test("wire values must fit PostgreSQL numeric and real columns without overflow or underflow", () => {
  for (const value of [1e60, -1e-80]) {
    expect(() => verifyCell("client_body_mark", "x", value)).toThrow("invalid_float");
  }
  for (const value of [0, -0.5, 1e-45, 3.4028235e38]) verifyCell("client_body_mark", "x", value);
  for (const value of ["1".repeat(131073), "0." + "1".repeat(16384)]) {
    expect(() => verifyCell("product_usage_carry", "carry", value)).toThrow("invalid_decimal");
  }
  for (const value of ["1e131072", "1e-16384", "10.0e-16383"]) {
    expect(() => verifyCell("sync_mutation", "result", "[" + value + "]")).toThrow(
      "invalid_decimal",
    );
  }
  verifyCell("sync_mutation", "result", '["1e131072",1e131071,1e-16383]');
  for (const value of ["[1.0]", "[1.000000000000000000001]", "[1e-500]"]) {
    expect(() => verifyCell("service_combination", "fixed_prices_cents", value)).toThrow(
      "unsafe_integer",
    );
  }
  verifyCell("service_combination", "fixed_prices_cents", "[1,2,null,1.00e2]");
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

test.each(["id", "fixed_staff_ids"])(
  "existing mixed-case UUIDs in %s survive SQLite export",
  async (field) => {
    const source = salon(from);
    const target = salon(to);
    const id = "0198f5a0-7b1c-7000-8000-00000000a001";
    const staff = '["0198f5a0-7b1c-7000-8000-00000000c001","0198f5a0-7b1c-7000-8000-00000000b001"]';
    source.db.exec(`
    INSERT INTO "user"(id,name,email) VALUES ('Owner','Ana','ana@example.invalid');
    INSERT INTO service_combination(id,name,service_ids,created_by,idempotency_key,request_fingerprint,fixed_prices_cents,fixed_staff_ids)
      VALUES ('${id}','ABC','${staff}','Owner','${id}','${"a".repeat(64)}','[123,456]','${staff}');
    UPDATE service_combination SET ${field}=upper(${field});
  `);
    const frames = await snapshot(source);
    await importSqlite(target.call, stream(frames));
    const read = "SELECT id,fixed_staff_ids,created_by,name FROM service_combination";
    expect([...target.sql.exec(read)]).toEqual([
      { id, fixed_staff_ids: staff, created_by: "Owner", name: "ABC" },
    ]);
    expect([...source.sql.exec(read)][0]![field]).toBe((field === "id" ? id : staff).toUpperCase());
    source.db.exec(`UPDATE service_combination SET fixed_staff_ids='["NOT-A-UUID"]'`);
    await expect(snapshot(source)).rejects.toThrow("invalid_uuid");
  },
);

test("SQLite exports fixed-width instants with the same precision as PostgreSQL", async () => {
  const source = salon(from);
  source.db.exec(`
    INSERT INTO "user"(id,name,email) VALUES ('Owner','Ana','ana@example.invalid');
    INSERT INTO session(id,user_id,token,expires_at) VALUES
      ('1','Owner','2030-01-01T00:00:00.123000Z','2030-01-01T00:00:00.123000Z'),
      ('2','Owner','other','2030-01-01T00:00:00.123001Z');
  `);
  const frames = await snapshot(source);
  const page = frames.find((f): f is Page => f.kind === "page" && f.table === "session")!;
  expect(page.rows.map((row) => row[columns.session!.indexOf("expires_at")])).toEqual([
    "2030-01-01T00:00:00.123Z",
    "2030-01-01T00:00:00.123001Z",
  ]);
  expect(page.rows[0]![columns.session!.indexOf("token")]).toBe("2030-01-01T00:00:00.123000Z");
});

test.each(["", ".1", ".12", ".123", ".0009", ".12345", ".123456"])(
  "v1 timestamps with fraction '%s' are padded only after checking the original digest",
  async (fraction) => {
    const { frames } = await fixture();
    const target = salon(to);
    const seconds = "2026-03-31T22:00:00";
    const archive = await replaceValue(frames, "session", "expires_at", seconds + fraction + "Z");
    const expected = [[seconds + "." + fraction.slice(1).padEnd(6, "0") + "Z"]];
    const restored = await importSqlite(async (request) => {
      if (request.op === "finish") {
        expect(
          target.db.query("SELECT expires_at FROM _nileo_transfer_rows_session").values(),
        ).toEqual(expected);
      }
      return target.call(request);
    }, stream(archive));
    expect(archive.at(-1)).toEqual(restored.seal);
    expect(target.db.query("SELECT expires_at FROM session").values()).toEqual(expected);
  },
);

test("resuming pages staged by an older worker publishes uniform timestamps without replay", async () => {
  const { frames } = await fixture();
  const target = salon(to);
  const old = "2030-01-01T00:00:00.123Z";
  const archive = await replaceValue(frames, "session", "expires_at", old);
  await expect(
    importSqlite(async (request) => {
      if (request.op === "finish") throw new Error("offline");
      return target.call(request);
    }, stream(archive)),
  ).rejects.toThrow("offline");
  target.db.query("UPDATE _nileo_transfer_rows_session SET expires_at=?").run(old);
  const restored = await importSqlite(async (request) => {
    expect(request.op).not.toBe("write");
    return target.call(request);
  }, stream(archive));
  expect(archive.at(-1)).toEqual(restored.seal);
  expect(target.db.query("SELECT expires_at FROM session").values()).toEqual([
    ["2030-01-01T00:00:00.123000Z"],
  ]);
});

function visit() {
  const source = salon(from);
  source.db.exec(`
    INSERT INTO "user"(id,name,email,role) VALUES ('owner','Ana','ana@example.invalid','owner');
    INSERT INTO integration_api_key(id,name,prefix,key_hash,scopes,created_by,cloud)
      VALUES ('01900000-0000-7000-8000-000000000001','Test','test','synthetic','[]','owner',1);
    INSERT INTO staff_profile(id,display_name) VALUES ('01900000-0000-7000-8000-000000000002','Test');
    INSERT INTO client_profile(id,name) VALUES ('01900000-0000-7000-8000-000000000003','Test');
    INSERT INTO appointment(id,staff_id,client_id,starts_at,ends_at,version)
      SELECT '01900000-0000-7000-8000-000000000004',s.id,c.id,
        '2030-01-01T00:00:00.000000Z','2030-01-01T01:00:00.000000Z',4 FROM staff_profile s,client_profile c;
    INSERT INTO cloud_client(subject,client_id) SELECT 'test',id FROM client_profile;
    INSERT INTO cloud_visit(appointment_id,key_id,subject)
      SELECT a.id,k.id,'test' FROM appointment a,integration_api_key k;
  `);
  return source;
}

async function blocked(source: ReturnType<typeof salon>, code: string) {
  const emitted: Frame[] = [];
  await expect(
    exportSqlite(source.call, from, async (frame) => {
      emitted.push(frame);
    }),
  ).rejects.toThrow(code);
  expect(emitted).toHaveLength(0);
  expect(transferLocked(source.sql)).toBe(false);
}

function retryingVisit() {
  const source = visit();
  source.db.exec(`
    CREATE TABLE _nileo_cloud_retry(id TEXT PRIMARY KEY, version INTEGER, attempts INTEGER, next_at INTEGER);
    INSERT INTO _nileo_cloud_retry SELECT id,version,5,NULL FROM appointment;
  `);
  return source;
}

test("a Cloud callback keeps its retry budget until the same version is acknowledged", async () => {
  const source = retryingVisit();
  await blocked(source, "cloud_delivery_unresolved");
  expect([...source.sql.exec("SELECT attempts,next_at FROM _nileo_cloud_retry")]).toEqual([
    { attempts: 5, next_at: null },
  ]);
  source.db.exec("UPDATE _nileo_cloud_retry SET attempts=1,next_at=100");
  await blocked(source, "cloud_delivery_unresolved");
  source.db.exec("UPDATE cloud_visit SET delivered=4");
  expect(JSON.stringify(await snapshot(source))).not.toContain("_nileo_cloud_retry");
});

test("resuming an older export cannot bypass the delivery checks or discard its lock", async () => {
  const source = retryingVisit();
  const { manifest } = await exportSqlite(visit().call, from, async () => {});
  const id = manifest.id;
  source.db.exec("CREATE TABLE _nileo_transfer(id INTEGER PRIMARY KEY,state TEXT NOT NULL)");
  source.db
    .query("INSERT INTO _nileo_transfer VALUES (1,?)")
    .run(JSON.stringify({ phase: "export", manifest, identity: from }));
  await expect(source.call({ op: "begin-export" })).rejects.toThrow("cloud_delivery_unresolved");
  await expect(source.call({ op: "read", id, table: "cloud_visit", after: null })).rejects.toThrow(
    "cloud_delivery_unresolved",
  );
  expect(transferLocked(source.sql)).toBe(true);
  await source.call({ op: "release", id });
  expect(transferLocked(source.sql)).toBe(false);
});

test("permanently revoking a Cloud link retires its outstanding callbacks", async () => {
  const source = retryingVisit();
  source.db.exec("UPDATE integration_api_key SET revoked_at='2030-01-01T00:00:00.000000Z'");
  const target = salon(to);
  await importSqlite(target.call, stream(await snapshot(source)));
  expect([
    ...target.sql.exec("SELECT id FROM integration_api_key WHERE revoked_at IS NULL"),
  ]).toHaveLength(0);
});

test("Cloud retries follow the total version of a visit and expire when its parts change", async () => {
  const source = retryingVisit();
  source.db.exec(`
    INSERT INTO appointment_visit(id,client_id,created_by,request_hash)
      SELECT id,client_id,'owner','synthetic' FROM appointment;
    INSERT INTO appointment(id,staff_id,client_id,starts_at,ends_at,version)
      SELECT '01900000-0000-7000-8000-000000000005',staff_id,client_id,
        '2030-01-01T01:00:00.000000Z','2030-01-01T02:00:00.000000Z',2 FROM appointment;
    INSERT INTO appointment_visit_part(visit_id,position,appointment_id)
      SELECT v.id,a.id<>v.id,a.id FROM appointment_visit v,appointment a;
    UPDATE _nileo_cloud_retry SET version=6;
  `);
  await blocked(source, "cloud_delivery_unresolved");
  source.db.exec("UPDATE appointment SET version=3 WHERE version=2");
  await snapshot(source);
});

const mail = `
  INSERT INTO account_email_outbox(id,idempotency_key,throttle_key,payload,expires_at,scheduled_for)
    VALUES ('01900000-0000-7000-8000-000000000001','synthetic','test','private',
      '2030-01-02T00:00:00.000000Z','2030-01-01T00:00:00.000000Z');
`;

test("a non-idempotent email dispatch blocks only while it could be sent again", async () => {
  const source = salon(from);
  source.db.exec(`${mail}
    CREATE TABLE _nileo_account_dispatch(id TEXT PRIMARY KEY);
    INSERT INTO _nileo_account_dispatch SELECT id FROM account_email_outbox;
  `);
  await blocked(source, "account_delivery_unresolved");
  source.db.exec(
    "UPDATE account_email_outbox SET status='failed',last_error='delivery_failed',payload=''",
  );
  const frames = await snapshot(source);
  expect(JSON.stringify(frames)).not.toContain("_nileo_account_dispatch");
  const target = salon(to);
  await importSqlite(target.call, stream(frames));
  expect([...target.sql.exec("SELECT status,last_error FROM account_email_outbox")]).toEqual([
    { status: "failed", last_error: "delivery_failed" },
  ]);
});

test("processing outbox rows cannot move even after a lease expires, but unclaimed work can", async () => {
  const source = salon(from);
  source.db.exec(`${mail}
    UPDATE account_email_outbox SET status='processing',locked_by='test',locked_until='2020-01-01T00:00:00.000000Z';
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec(
    "UPDATE account_email_outbox SET status='pending',locked_by=NULL,locked_until=NULL",
  );
  const frames = await snapshot(source);
  const unsafe = await replaceValue(frames, "account_email_outbox", "status", "processing");
  const target = salon(to);
  await expect(importSqlite(target.call, stream(unsafe))).rejects.toThrow("delivery_in_progress");
  expect([...target.sql.exec("SELECT id FROM account_email_outbox")]).toHaveLength(0);
  expect(await target.call({ op: "status" })).toMatchObject({ phase: "import" });
  await target.call({ op: "abort", id: (await consume(stream(unsafe))).manifest.id });
  await importSqlite(target.call, stream(frames));
});

test("a pending reminder with a dispatch marker must be reconciled before transfer", async () => {
  const source = visit();
  source.db.exec(`
    INSERT INTO reminder(id,appointment_id,kind,channel,appointment_version,scheduled_for,whatsapp_dispatch_at)
      SELECT id,id,'confirmation','whatsapp',version,starts_at,starts_at FROM appointment;
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec(
    "UPDATE reminder SET channel='email',whatsapp_dispatch_at=NULL,last_error='delivery_unknown'",
  );
  await blocked(source, "delivery_in_progress");
  source.db.exec("UPDATE reminder SET status='failed'");
  await snapshot(source);
});

test("live alarm leases and claimed deliveries must drain before taking a snapshot", async () => {
  const source = visit();
  source.db.exec(`
    CREATE TABLE _nileo_jobs(name TEXT PRIMARY KEY, phase TEXT, wake_at INTEGER);
    INSERT INTO _nileo_jobs VALUES ('hooks','running',${Date.now() + 60_000});
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec(`
    UPDATE _nileo_jobs SET phase='done';
    INSERT INTO marketing_campaign(id,name,channel,request_digest)
      SELECT id,'Test','email','test' FROM appointment;
    INSERT INTO marketing_delivery(id,campaign_id,client_id,channel,occurrence,status,scheduled_for)
      SELECT id,id,client_id,'email','test','processing',starts_at FROM appointment;
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec(`
    UPDATE marketing_delivery SET status='unknown';
    INSERT INTO push_device(id,user_id,platform,provider,token,locale)
      SELECT id,'owner','ios','apns','synthetic','es-ES' FROM appointment;
    INSERT INTO audit_log(id,action,entity) SELECT id,'test','test' FROM appointment;
    INSERT INTO push_job(id,device_id,notice_id,kind,scheduled_for,status)
      SELECT id,id,id,'new',starts_at,'processing' FROM appointment;
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec(`
    UPDATE push_job SET status='sent';
    INSERT INTO chain_stock_shipment(id,centre_name,status,lines)
      SELECT id,'Test','sending','[{}]' FROM appointment;
  `);
  await blocked(source, "delivery_in_progress");
  source.db.exec("UPDATE chain_stock_shipment SET status='delivered'");
  await snapshot(source);
});

test("only known transfer refusals reach the operator from a remote conflict", async () => {
  let error = "cloud_delivery_unresolved";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ error }, { status: 409 }),
  });
  try {
    const remote = workerTransport(new URL("/_nileo/transfer", server.url).href, "synthetic", from);
    await expect(remote({ op: "begin-export" })).rejects.toThrow(error);
    error = "invalid_text";
    await expect(remote({ op: "read" })).rejects.toThrow(/^invalid_text$/);
    error = "cloud_delivery_unresolved private-token";
    await expect(remote({ op: "begin-export" })).rejects.toThrow(/^worker_http_409$/);
  } finally {
    await server.stop(true);
  }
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
