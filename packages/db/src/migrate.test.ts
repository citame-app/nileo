import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import originLedger from "../drizzle/legacy/e5061d7/ledger.json";
import { createDb, DEFAULT_DATABASE_URL, NO_DB_TIMEOUTS } from "./client";
import {
  getReleaseMigrationLedger,
  migrationsFolder,
  runMigrations,
  verifyMigrationLedger,
} from "./migrate";

test("the original Cloud migration survives the two upstream migrations", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const name = `sob_test_cloud_ledger_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  const folder = await mkdtemp(join(tmpdir(), "citame-cloud-branch-"));
  try {
    // Recreate the actual fork at 0167, without later migrations from the current release.
    const journal = await Bun.file(join(migrationsFolder, "meta", "_journal.json")).json();
    const fork = journal.entries.findIndex(
      ({ tag }: { tag: string }) => tag === "0167_chain_cancellation",
    );
    expect(fork).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, fork + 1);
    journal.entries[fork].tag = "0169_cloud_visits";
    for (const { tag } of journal.entries)
      await cp(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`));
    await mkdir(join(folder, "meta"));
    await Bun.write(join(folder, "meta", "_journal.json"), JSON.stringify(journal));
    await admin.db.execute(sql`create database ${sql.identifier(name)}`);
    url.pathname = `/${name}`;
    const { db, close } = createDb(url.href, NO_DB_TIMEOUTS);
    try {
      await migrate(db, { migrationsFolder: folder });
      const original = await db.execute(sql`select 'cloud_visit'::regclass::oid as id`);
      await expect(runMigrations(db, { online: true })).rejects.toThrow(
        "requires a maintenance upgrade",
      );
      await runMigrations(db);
      await runMigrations(db);
      await verifyMigrationLedger(db);
      expect(await db.execute(sql`select 'cloud_visit'::regclass::oid as id`)).toEqual(original);
      await db.execute(
        sql`select request_hash from sync_mutation, chain_stock_cancellation limit 0`,
      );
    } finally {
      await close();
    }
  } finally {
    await admin.db.execute(sql`drop database if exists ${sql.identifier(name)}`);
    await admin.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 25000);

test("database scripts check the actual database selected by PGDATABASE", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const database = `sob_booksy_candidate_test_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  try {
    await admin.db.execute(sql`create database ${sql.identifier(database)}`);
    for (const script of ["migrate", "seed"]) {
      const path = fileURLToPath(new URL(`./scripts/${script}.ts`, import.meta.url));
      const child = Bun.spawn([process.execPath, path], {
        env: { ...process.env, DATABASE_URL: url.href, PGDATABASE: database },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(5000),
      });
      const [code, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code).toBe(1);
      expect(output).toBe("");
      expect(error).toContain("private Booksy import database");
    }
  } finally {
    try {
      await admin.db.execute(sql`drop database if exists ${sql.identifier(database)}`);
    } finally {
      await admin.close();
    }
  }
}, 25_000);

test("operational migration leaves a review database untouched while rehearsal can migrate it", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const database = `sob_test_migrate_review_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  try {
    await admin.db.execute(sql`create database ${sql.identifier(database)}`);
    url.pathname = `/${database}`;
    const target = createDb(url.href, NO_DB_TIMEOUTS);
    try {
      await target.db.execute(sql`create schema booksy_rehearsal`);
      for (const online of [false, true]) {
        await expect(runMigrations(target.db, { online })).rejects.toThrow(
          "private Booksy review archive",
        );
      }
      const [before] = await target.db.execute<{ journal: string | null }>(
        sql`select to_regclass('drizzle.__drizzle_migrations') as journal`,
      );
      expect(before?.journal).toBeNull();

      await runMigrations(target.db, { allowReviewDatabase: true });
      expect((await verifyMigrationLedger(target.db)).applied).toBeGreaterThan(0);
    } finally {
      await target.close();
    }
  } finally {
    try {
      await admin.db.execute(sql`drop database if exists ${sql.identifier(database)}`);
    } finally {
      await admin.close();
    }
  }
}, 25_000);

test("independent migrators wait before reading the journal and apply each migration once", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const database = `sob_test_migrate_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  try {
    await admin.db.execute(sql`create database ${sql.identifier(database)}`);
    url.pathname = `/${database}`;
    const options = { ...NO_DB_TIMEOUTS, poolMax: 1 };
    const gate = createDb(url.href, options);
    const left = createDb(url.href, options);
    const right = createDb(url.href, options);
    let attempts: Promise<PromiseSettledResult<void>[]> | undefined;
    let results: PromiseSettledResult<void>[] | undefined;
    try {
      await gate.db.execute(
        sql`select pg_advisory_lock(hashtextextended('sob-schema-migrations-v1', 0))`,
      );
      attempts = Promise.allSettled([runMigrations(left.db), runMigrations(right.db)]);
      let waiting = 0;
      const deadline = Date.now() + 5_000;
      while (waiting < 2 && Date.now() < deadline) {
        const [result] = await gate.db.execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_locks
          where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())
        `);
        waiting = result!.waiting;
        if (waiting < 2) await Bun.sleep(20);
      }
      expect(waiting).toBe(2);
      const [before] = await gate.db.execute<{ journal: string | null }>(
        sql`select to_regclass('drizzle.__drizzle_migrations') as journal`,
      );
      expect(before?.journal).toBeNull();
    } finally {
      await gate.close();
      results = await attempts;
      await Promise.all([left.close(), right.close()]);
    }
    expect(results).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: undefined },
    ]);

    const verification = createDb(url.href, options);
    try {
      const [applied] = await verification.db.execute<{ rows: number; unique: number }>(sql`
        select count(*)::int as rows, count(distinct created_at)::int as unique
        from drizzle.__drizzle_migrations
      `);
      const journal = await Bun.file(join(migrationsFolder, "meta", "_journal.json")).json();
      expect(applied).toEqual({ rows: journal.entries.length, unique: journal.entries.length });
      expect(await verifyMigrationLedger(verification.db)).toMatchObject({
        applied: journal.entries.length,
        headTimestamp: journal.entries.at(-1).when,
        headSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const release = await verifyMigrationLedger(verification.db);
      const newerTimestamp = release.headTimestamp + 1;
      const newerHash = "a".repeat(64);
      await verification.db.execute(sql`
        insert into drizzle.__drizzle_migrations (hash, created_at)
        values (${newerHash}, ${newerTimestamp})
      `);
      expect(await verifyMigrationLedger(verification.db, { allowNewer: true })).toEqual(release);
      await expect(verifyMigrationLedger(verification.db)).rejects.toThrow("ledger length differs");
      await verification.db.execute(sql`
        insert into drizzle.__drizzle_migrations (hash, created_at)
        values (${newerHash}, ${newerTimestamp})
      `);
      await expect(verifyMigrationLedger(verification.db, { allowNewer: true })).rejects.toThrow(
        "invalid newer entry",
      );
      await verification.db.execute(sql`
        delete from drizzle.__drizzle_migrations where created_at = ${newerTimestamp}
      `);
      await verification.db.execute(sql`
        update drizzle.__drizzle_migrations set hash = 'wrong'
        where created_at = (select min(created_at) from drizzle.__drizzle_migrations)
      `);
      await expect(verifyMigrationLedger(verification.db)).rejects.toThrow(
        "differs from the release",
      );
      await expect(verifyMigrationLedger(verification.db, { allowNewer: true })).rejects.toThrow(
        "differs from the release",
      );
      await expect(runMigrations(verification.db)).rejects.toThrow(
        "PostgreSQL migration ledger differs from the release at entry 1",
      );
    } finally {
      await verification.close();
    }
  } finally {
    try {
      await admin.db.execute(sql`drop database if exists ${sql.identifier(database)}`);
    } finally {
      await admin.close();
    }
  }
}, 25_000);

for (const prefix of ["local", "before-whatsapp", "upstream-first", "upstream-full"] as const) {
  test(`merges the ${prefix} catalogue migration history without losing rows`, async () => {
    const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
    const database = `sob_test_merge_${Bun.randomUUIDv7().replaceAll("-", "")}`;
    const admin = createDb(url.href, NO_DB_TIMEOUTS);
    const folder = await mkdtemp(join(tmpdir(), "citame-merge-migration-"));
    const legacyFolder = join(migrationsFolder, "legacy", "e5061d7");
    const legacyNames = [
      "0041_bored_yellowjacket",
      "0042_eager_patch",
      "0043_flat_mongu",
      "0044_fancy_adam_warlock",
    ];
    try {
      const journal = await Bun.file(join(migrationsFolder, "meta", "_journal.json")).json();
      journal.entries = journal.entries.slice(
        0,
        prefix === "local" ? 77 : prefix === "before-whatsapp" ? 47 : 41,
      );
      for (const row of journal.entries)
        await cp(join(migrationsFolder, row.tag + ".sql"), join(folder, row.tag + ".sql"));
      if (prefix === "upstream-first" || prefix === "upstream-full") {
        const upstream = originLedger.slice(0, prefix === "upstream-first" ? 1 : 4);
        for (const [index, entry] of upstream.entries()) {
          const tag = legacyNames[index]!;
          journal.entries.push({
            idx: 41 + index,
            version: "7",
            when: entry.legacyTimestamp,
            tag,
            breakpoints: true,
          });
          await cp(join(legacyFolder, tag + ".sql"), join(folder, tag + ".sql"));
        }
      }
      await mkdir(join(folder, "meta"));
      await Bun.write(join(folder, "meta", "_journal.json"), JSON.stringify(journal));
      await admin.db.execute(sql`create database ${sql.identifier(database)}`);
      url.pathname = "/" + database;
      const target = createDb(url.href, NO_DB_TIMEOUTS);
      try {
        await migrate(target.db, { migrationsFolder: folder });
        const id = Bun.randomUUIDv7();
        const longCategory = "Brow treatments " + "A".repeat(80);
        const category = prefix === "local" ? `  ${longCategory} ` : "Brow treatments";
        await target.db.execute(sql`
          insert into service(id, name, category, duration_minutes, price_cents)
          values (${id}, 'Preserved synthetic service', ${category}, 30, 2500)
        `);
        if (prefix === "upstream-full") {
          await target.db.execute(sql`
            update service set booking_interval_minutes=20, sort_order=4, price_type='from'
            where id=${id}
          `);
        }
        if (prefix !== "local") {
          const readJournal = () =>
            target.db.execute<{ timestamp: string; hash: string }>(sql`
            select created_at::text as timestamp, hash
            from drizzle.__drizzle_migrations order by created_at
          `);
          const before = await readJournal();
          await target.db.execute(sql`
            create function reject_whatsapp_trigger_for_test() returns event_trigger
            language plpgsql as $$
            begin
              if exists (select 1 from pg_trigger where tgname = 'sync_whatsapp_connection_live_view') then
                raise exception 'Synthetic WhatsApp migration failure';
              end if;
            end;
            $$
          `);
          await target.db.execute(sql`
            create event trigger reject_whatsapp_trigger_for_test on ddl_command_end
            when tag in ('CREATE TRIGGER') execute function reject_whatsapp_trigger_for_test()
          `);
          await expect(runMigrations(target.db)).rejects.toThrow(
            "sync_whatsapp_connection_live_view",
          );
          const after = await readJournal();
          expect(after.slice(0, before.length)).toEqual(before);
          expect(after).toHaveLength(before.length + (prefix === "before-whatsapp" ? 1 : 0));
          const [payment] = await target.db.execute(sql`
            select exists (
              select 1 from information_schema.columns
              where table_name = 'appointment_context' and column_name = 'source_payment_unverified'
            ) as applied
          `);
          expect(payment?.applied).toBe(false);
          await target.db.execute(sql`drop event trigger reject_whatsapp_trigger_for_test`);
        }
        await runMigrations(target.db);
        expect(await verifyMigrationLedger(target.db)).toEqual(getReleaseMigrationLedger());
        await runMigrations(target.db);
        const [preserved] = await target.db.execute(sql`
          select name, category, price_cents, price_type, sort_order, booking_interval_minutes
          from service where id = ${id}
        `);
        expect({ ...preserved }).toEqual({
          name: "Preserved synthetic service",
          category: category.trim(),
          price_cents: 2500,
          price_type: prefix === "upstream-full" ? "from" : "fixed",
          sort_order: prefix === "upstream-full" ? 4 : 0,
          booking_interval_minutes: prefix === "upstream-full" ? 20 : null,
        });
        await target.db.execute(
          sql`update service set category = ${longCategory} where id = ${id}`,
        );
      } finally {
        await target.close();
      }
    } finally {
      await admin.db.execute(sql`drop database if exists ${sql.identifier(database)}`);
      await admin.close();
      await rm(folder, { recursive: true, force: true });
    }
  }, 30_000);
}

test("the Booksy payment review migration requires older API readers to stop first", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const database = `sob_test_payment_review_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  const folder = await mkdtemp(join(tmpdir(), "citame-payment-review-migration-"));
  try {
    const journal = await Bun.file(join(migrationsFolder, "meta", "_journal.json")).json();
    const pending = journal.entries.findIndex(
      ({ tag }: { tag: string }) => tag === "0101_booksy_payment_review",
    );
    expect(pending).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, pending);
    for (const { tag } of journal.entries)
      await cp(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`));
    await mkdir(join(folder, "meta"));
    await Bun.write(join(folder, "meta", "_journal.json"), JSON.stringify(journal));
    await admin.db.execute(sql`create database ${sql.identifier(database)}`);
    url.pathname = `/${database}`;
    const target = createDb(url.href, NO_DB_TIMEOUTS);
    try {
      await migrate(target.db, { migrationsFolder: folder });
      await expect(runMigrations(target.db, { online: true })).rejects.toThrow(
        "Migration 0101 requires a maintenance upgrade",
      );
      await runMigrations(target.db);
      expect(await verifyMigrationLedger(target.db)).toEqual(getReleaseMigrationLedger());
      await runMigrations(target.db, { online: true });
    } finally {
      await target.close();
    }
  } finally {
    await admin.db.execute(sql`drop database if exists ${sql.identifier(database)}`);
    await admin.close();
    await rm(folder, { recursive: true, force: true });
  }
}, 30_000);

test("catalogue migration backfills imported labels and preserves product stock under maintenance", async () => {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const name = `sob_test_classifications_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = createDb(url.href, NO_DB_TIMEOUTS);
  const folder = await mkdtemp(join(tmpdir(), "citame-inventory-migration-"));
  try {
    const journal = await Bun.file(join(migrationsFolder, "meta", "_journal.json")).json();
    journal.entries = journal.entries.slice(
      0,
      journal.entries.findIndex(
        ({ tag }: { tag: string }) => tag === "0099_inventory_classification",
      ),
    );
    for (const { tag } of journal.entries)
      await cp(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`));
    await mkdir(join(folder, "meta"));
    await Bun.write(join(folder, "meta", "_journal.json"), JSON.stringify(journal));
    await admin.db.execute(sql`create database ${sql.identifier(name)}`);
    url.pathname = `/${name}`;
    const target = createDb(url.href, NO_DB_TIMEOUTS);
    try {
      await migrate(target.db, { migrationsFolder: folder });
      await target.db.execute(sql`
        insert into retail_product
           (id, name, sku, category, brand, price_cents, stock_on_hand, stock_reserved, version, idempotency_key, request_hash)
        values
           (uuidv7(), 'Imported serum', 'IMPORT-A', '  Salon Care ', 'Laboratory', 1500, 12, 2, 7, 'import-a', 'a'),
           (uuidv7(), 'Imported cream', 'IMPORT-B', 'salon care', 'laboratory', 900, 5, 0, 3, 'import-b', 'b')
      `);
      await expect(runMigrations(target.db, { online: true })).rejects.toThrow(
        "Migration 0099 requires a maintenance upgrade",
      );
      await runMigrations(target.db);
      const linked = await target.db.execute<{
        category: string;
        brand: string;
        category_id: string;
        brand_id: string;
        stock_on_hand: number;
        stock_reserved: number;
        version: number;
      }>(
        sql`select category, brand, category_id, brand_id, stock_on_hand, stock_reserved, version from retail_product order by sku`,
      );
      expect(new Set(linked.map((row) => row.category_id)).size).toBe(1);
      expect(new Set(linked.map((row) => row.brand_id)).size).toBe(1);
      expect(linked[0]?.category_id).toBeString();
      expect(linked[0]?.brand_id).toBeString();
      expect(linked.map(({ category_id: _, brand_id: __, ...original }) => original)).toEqual([
        {
          category: "  Salon Care ",
          brand: "Laboratory",
          stock_on_hand: 12,
          stock_reserved: 2,
          version: 7,
        },
        {
          category: "salon care",
          brand: "laboratory",
          stock_on_hand: 5,
          stock_reserved: 0,
          version: 3,
        },
      ]);
    } finally {
      await target.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
    try {
      await admin.db.execute(sql`drop database if exists ${sql.identifier(name)}`);
    } finally {
      await admin.close();
    }
  }
}, 25_000);
