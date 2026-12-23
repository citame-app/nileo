import { RedisClient } from "bun";
import { createAuth } from "../../api/src/auth/auth";
import { bootstrapOwner } from "../../api/src/auth/accounts";
import { loadConfig } from "../../api/src/config";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectToNamedDatabase, runMigrations } from "@sob/db";
import { seedSampleData } from "@sob/db/seed";
import { readArchive, saveArchive } from "../src/transfer/archive";
import { exportPostgres, importPostgres } from "../src/transfer/postgres";
import type { Frame } from "../src/transfer/format";
import { compareRows, withRehearsalPostgres } from "../src/transfer/rehearse";
import { consume } from "../src/transfer/stream";

// A disposable upgraded PostgreSQL installation supplies the initial catalogue.
// The desktop can only talk to workerd. Restore its writes to a new PG database.
await withRehearsalPostgres(async (url) => {
  const root = await mkdtemp(join(tmpdir(), "nileo-desktop-"));
  const key = randomBytes(32);
  const password = randomBytes(24).toString("base64url");
  const secret = randomBytes(48).toString("base64url");
  const salonId = "madrid";
  try {
    const source = await connectToNamedDatabase(url);
    try {
      await runMigrations(source.db);
      await seedSampleData(source.db);
      const config = loadConfig({ BETTER_AUTH_SECRET: secret });
      // Bootstrap only needs the password hasher. Any unexpected Redis access must fail.
      const valkey = new RedisClient("redis://127.0.0.1:1");
      try {
        const auth = createAuth({ db: source.db, config, valkey, seedOAuthResources: false });
        await bootstrapOwner(
          { db: source.db, auth },
          { name: "Synthetic Owner", email: "owner@example.com", password },
        );
      } finally {
        valkey.close();
      }
      await source.client.unsafe(await Bun.file(new URL("desktop.sql", import.meta.url)).text());
      await source.client.unsafe("CREATE DATABASE synthetic_return");
    } finally {
      await source.close();
    }
    const before = await saveArchive(join(root, "origin.nileo"), key, (emit) =>
      exportPostgres(url, { salonId, generation: "before-worker" }, emit),
    );
    const run = Bun.spawn(["node", "test/desktop.mjs"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        RUSTUP_HOME: process.env.RUSTUP_HOME,
        CARGO_HOME: process.env.CARGO_HOME,
        CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR,
        NILEO_TEST_ROOT: root,
        NILEO_TEST_PASSWORD: password,
        NILEO_TEST_SECRET: secret,
        NILEO_TRANSFER_KEY: key.toString("base64"),
      },
      stdout: "inherit",
      stderr: "inherit",
    });
    assert.equal(await run.exited, 0, "Desktop test failed");
    const dest = new URL(url);
    dest.pathname = "/synthetic_return";
    const target = await connectToNamedDatabase(dest.href);
    try {
      await runMigrations(target.db);
      const identity = { salonId, generation: "after-worker" };
      const archive = join(root, "return.nileo");
      const after = await importPostgres(dest.href, identity, readArchive(archive, key));
      assert(after.manifest.cursor > before.manifest.cursor);
      const exported: Frame[] = [];
      await consume(readArchive(archive, key), async (frame) => {
        exported.push(frame);
      });
      const restored: Frame[] = [];
      const check = await exportPostgres(dest.href, identity, async (frame) => {
        restored.push(frame);
      });
      assert.equal(check.manifest.cursor, after.manifest.cursor);
      assert.deepEqual(check.manifest.counts, after.manifest.counts);
      assert.deepEqual(check.manifest.sequences, after.manifest.sequences);
      await compareRows(exported, restored);
      const [row] = await target.client`SELECT COUNT(*)::int AS appointments FROM appointment`;
      assert(row && row.appointments > 0);
      console.log("Restored all desktop changes to a new PostgreSQL instance", {
        verifiedTables: Object.keys(check.manifest.counts).length,
        appointments: row.appointments,
        cursor: after.manifest.cursor,
      });
    } finally {
      await target.close();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
