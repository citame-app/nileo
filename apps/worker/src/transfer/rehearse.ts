import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { connectToNamedDatabase, runMigrations } from "@sob/db";
import { seedSampleData } from "@sob/db/seed";
import { installInvariants, validateCommit } from "../invariants";
import { columnTypes, installSchema } from "../schema";
import { columns, hash, tables, type Frame } from "./format";
import { transfer } from "./index";
import { bunStorage } from "./local";
import { exportPostgres, importPostgres } from "./postgres";
import { exportSqlite, importSqlite, produce } from "./stream";

function docker(args: string[], password?: string) {
  const result = Bun.spawnSync(["docker", "--host=unix:///var/run/docker.sock", ...args], {
    env: { PATH: process.env.PATH, POSTGRES_PASSWORD: password },
  });
  assert(
    result.success,
    `Local Docker command failed (${args[0]}). This rehearsal needs a cached postgres:18-alpine image.`,
  );
  return result.stdout.toString().trim();
}

async function* stream(frames: Frame[]) {
  yield* frames;
}

export async function compareRows(before: Frame[], after: Frame[]) {
  // PostgreSQL normalizes JSONB whitespace and key order. Preserve array order,
  // nulls and all other column representations, including exact currency values.
  const normalize = (_: string, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value;
  const rows = (frames: Frame[], table: string) =>
    frames
      .flatMap((frame) =>
        frame.kind === "page" && frame.table === table
          ? frame.rows.map((row) =>
              JSON.stringify(
                row.map((v, i) => {
                  const type = columnTypes[table]![columns[table]![i]!];
                  if (typeof v === "string" && (type === "jsonb" || type?.startsWith("_")))
                    return JSON.stringify(JSON.parse(v), normalize);
                  return v;
                }),
              ),
            )
          : [],
      )
      .sort();
  for (const table of tables) {
    assert.equal(
      await hash(rows(before, table)),
      await hash(rows(after, table)),
      `Row mismatch in ${table}`,
    );
  }
}

async function rehearse(url: string) {
  const identity = { salonId: "isolated-synthetic", generation: "initial" };
  const migrated = { ...identity, generation: "worker-pilot" };
  const returned = { ...identity, generation: "restored-pg" };
  const source = await connectToNamedDatabase(url);
  const targetUrl = new URL(url);
  targetUrl.pathname = "/synthetic_return";
  try {
    await runMigrations(source.db);
    await seedSampleData(source.db);
    const sql = await Bun.file(new URL("./fixtures.sql", import.meta.url)).text();
    await source.client.begin(async (tx) => {
      await tx.unsafe(sql);
    });
    await source.client.unsafe("CREATE DATABASE synthetic_return");
    await source.client.begin(async (tx) => {
      await tx.unsafe("LOCK TABLE public.appointment IN ROW EXCLUSIVE MODE");
      await assert.rejects(
        exportPostgres(url, identity, async () => {}),
        { errno: "55P03" },
      );
    });
    await source.client`
      INSERT INTO account_email_outbox(id,idempotency_key,throttle_key,payload,expires_at,scheduled_for,status,locked_until)
        VALUES (uuidv7(),'synthetic','test','private',now() + interval '1 day',now(),'processing',now())`;
    await assert.rejects(
      exportPostgres(url, identity, async () => assert.fail("export started with a claimed email")),
      /delivery_in_progress/,
    );
    await source.client`UPDATE account_email_outbox SET status='pending',locked_until=NULL`;
    // ANALYZE and ordinary VACUUM briefly take this lock. The snapshot must follow it.
    const locked = Promise.withResolvers<void>();
    const maintenance = source.client.begin(async (tx) => {
      await tx.unsafe("LOCK TABLE public.audit_log IN SHARE UPDATE EXCLUSIVE MODE");
      locked.resolve();
      const deadline = Date.now() + 5_000;
      while (true) {
        const [waiting] = await tx`
          SELECT 1 FROM pg_locks WHERE relation = 'public.audit_log'::regclass
            AND mode = 'ShareLock' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
        if (waiting) break;
        assert(Date.now() < deadline, "export did not wait for maintenance");
        await Bun.sleep(10);
      }
      await tx`INSERT INTO audit_log(id,actor_user_id,action,entity,metadata)
        VALUES (uuidv7(),'staff-demo','before-snapshot','staff','{}')`;
    });
    const [, snapshot] = await Promise.all([
      maintenance,
      locked.promise.then(() => exportPostgres(url, identity, async () => {})),
    ]);
    const [current] = await source.client`SELECT count(*)::int AS n FROM public.audit_log`;
    assert.equal(snapshot.manifest.counts.audit_log, current.n);
  } finally {
    await source.close();
  }
  const input: Frame[] = [];
  const original = await exportPostgres(url, identity, async (f) => {
    input.push(f);
  });
  assert.equal(original.manifest.sequences.sync_change_seq_seq, 1000);
  assert.equal(original.manifest.sequences.stock_receipt_number_seq, 809);
  const db = new Database(":memory:");
  const output: Frame[] = [];
  try {
    const storage = bunStorage(db);
    storage.transactionSync(() => {
      installSchema(storage.sql);
      installInvariants(storage.sql);
    });
    const call = (request: unknown) => transfer(storage, migrated, request);
    const restored = await importSqlite(call, stream(input));
    assert.deepEqual(restored, original);
    assert.deepEqual(db.query("SELECT expires_at FROM session WHERE id='sess'").values(), [
      ["2027-07-26T14:00:00.000000Z"],
    ]);
    await call({ op: "release", id: restored.manifest.id, digest: restored.seal.digest });
    const unchanged: Frame[] = [];
    const validated = await exportSqlite(call, migrated, async (f) => {
      unchanged.push(f);
    });
    await compareRows(input, unchanged);
    await call({ op: "release", id: validated.manifest.id });
    storage.transactionSync(() => {
      db.exec(`
      UPDATE service_combination SET id=upper(id),fixed_staff_ids=upper(fixed_staff_ids);
      INSERT INTO appointment(id,staff_id,client_id,starts_at,ends_at)
        SELECT '0198f5a0-7b1c-7000-8000-00000000a102',staff_id,client_id,
          '2026-12-16T08:00:00.000000Z','2026-12-16T08:50:00.000000Z' FROM appointment;
      INSERT INTO checkout(id,appointment_id,total_cents,subtotal_cents,idempotency_key,request_hash)
        VALUES ('0198f5a0-7b1c-7000-8000-00000000c002','0198f5a0-7b1c-7000-8000-00000000a102',500,500,'new','synthetic');
      INSERT INTO checkout_payment(id,checkout_id,amount_cents,status,method,idempotency_key,request_hash)
        VALUES ('0198f5a0-7b1c-7000-8000-00000000c003','0198f5a0-7b1c-7000-8000-00000000c002',500,'succeeded','cash','new','synthetic');
      INSERT INTO fiscal_journal(position,occurred_at,event,hash,previous_hash,document)
        VALUES (2,'2026-12-16T09:00:00.000900Z','synthetic','h2','h1','B');
      `);
      validateCommit(storage.sql);
    });
    const backup = await exportSqlite(call, migrated, async (f) => {
      output.push(f);
    });
    assert(backup.manifest.cursor >= 1001);
    assert.equal(backup.manifest.counts.staff_reservation, 2);
    assert.equal(backup.manifest.counts.payment_hook_delivery, 2);
  } finally {
    db.close();
  }
  const target = await connectToNamedDatabase(targetUrl.href);
  try {
    await runMigrations(target.db);
    for (const code of ["invalid_cursor", "delivery_in_progress"]) {
      const broken: Frame[] = [];
      const manifest = { ...original.manifest };
      if (code === "invalid_cursor") manifest.cursor--;
      await produce(
        manifest,
        async function* (table) {
          for (const frame of input) {
            if (frame.kind !== "page" || frame.table !== table) continue;
            if (code === "delivery_in_progress" && table === "account_email_outbox") {
              const rows = structuredClone(frame.rows);
              rows[0]![columns[table]!.indexOf("status")] = "processing";
              yield rows;
            } else yield frame.rows;
          }
        },
        async (f) => {
          broken.push(f);
        },
      );
      await assert.rejects(importPostgres(targetUrl.href, returned, stream(broken)), { code });
    }
    const [rollback] = await target.client`
      SELECT (SELECT count(*)::int FROM appointment) AS appointments,
        (SELECT count(*)::int FROM counter_payment_method) AS defaults,
        (SELECT last_value::int FROM sync_change_seq_seq) AS next,
        (SELECT count(*)::int FROM pg_constraint WHERE contype='f' AND condeferrable) AS modified,
        (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal AND tgenabled<>'O') AS disabled`;
    assert.deepEqual(rollback, { appointments: 0, defaults: 2, next: 1, modified: 0, disabled: 0 });
    const result = await importPostgres(targetUrl.href, returned, stream(output));
    await assert.rejects(
      importPostgres(targetUrl.href, returned, stream(output)),
      /target_not_empty/,
    );
    const readback: Frame[] = [];
    const validated = await exportPostgres(targetUrl.href, returned, async (f) => {
      readback.push(f);
    });
    await compareRows(output, readback);
    assert.deepEqual(validated.manifest.sequences, result.manifest.sequences);
    const [totals] = await target.client`
      SELECT (SELECT count(*)::int FROM appointment) AS appointments,
        (SELECT sum(amount_cents)::int FROM checkout_payment) AS cents,
        (SELECT count(*)::int FROM payment_hook_delivery) AS webhooks,
        (SELECT stock_on_hand FROM retail_product) AS stock,
        (SELECT count(*)::int FROM fiscal_journal) AS journal,
        (SELECT length(image) FROM staff_portrait) AS bytes,
        (SELECT next_number FROM inventory_numbering_status('receipts')) AS next_receipt,
        nextval('sync_change_seq_seq')::int AS next_change`;
    assert.deepEqual(totals, {
      appointments: 2,
      cents: 4000,
      webhooks: 2,
      stock: 20,
      journal: 2,
      bytes: 880000,
      next_receipt: 810,
      next_change: result.manifest.cursor + 1,
    });
    console.log(JSON.stringify({ result: "PASS", tables: tables.length, ...totals }));
  } finally {
    await target.close();
  }
}

export async function withRehearsalPostgres(
  run: (url: string, signal: AbortSignal) => Promise<void>,
) {
  for (const name of Object.keys(process.env)) {
    if (/^(DATABASE_URL|PG|POSTGRES|NILEO_TRANSFER_)/.test(name)) delete process.env[name];
  }
  const password = randomBytes(32).toString("hex");
  const container = docker(
    [
      "run",
      "--rm",
      "--detach",
      "--pull=never",
      "--env",
      "POSTGRES_PASSWORD",
      "--publish",
      "127.0.0.1::5432",
      "--tmpfs",
      "/var/lib/postgresql:rw,size=768m",
      "postgres:18-alpine",
    ],
    password,
  );
  assert.match(container, /^[a-f0-9]{64}$/);
  const cancellation = new AbortController();
  const remove = () => docker(["rm", "--force", container]);
  function interrupt(code: number) {
    if (cancellation.signal.aborted) return;
    cancellation.abort(code);
    remove();
  }
  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    const port = docker(["port", container, "5432/tcp"]).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    assert(port);
    for (let i = 0; ; i++) {
      const probe = docker([
        "exec",
        container,
        "sh",
        "-c",
        "pg_isready -h 127.0.0.1 -U postgres || true",
      ]);
      if (probe.includes("accepting connections")) break;
      assert(i < 100, "Isolated PostgreSQL failed to start");
      await Bun.sleep(200);
    }
    const admin = await connectToNamedDatabase(
      `postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
    );
    const ownerPassword = randomBytes(32).toString("hex");
    try {
      await admin.client.unsafe(
        `CREATE ROLE fixture_owner NOSUPERUSER LOGIN CREATEDB PASSWORD '${ownerPassword}'`,
      );
      await admin.client.unsafe("CREATE DATABASE synthetic_source OWNER fixture_owner");
    } finally {
      await admin.close();
    }
    await run(
      `postgres://fixture_owner:${ownerPassword}@127.0.0.1:${port}/synthetic_source`,
      cancellation.signal,
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    if (cancellation.signal.aborted) process.exit(cancellation.signal.reason);
    remove();
  }
}

if (import.meta.main) await withRehearsalPostgres(rehearse);
