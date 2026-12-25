import { RedisClient } from "bun";
import { createAuth } from "../../api/src/auth/auth";
import { bootstrapOwner } from "../../api/src/auth/accounts";
import { loadConfig } from "../../api/src/config";
import { updateEmailDelivery } from "../../api/src/notifications/email-delivery";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectToNamedDatabase, runMigrations } from "@sob/db";
import { seedSampleData } from "@sob/db/seed";
import { checkChaos } from "../../../k6/chaos-check";
import { readArchive, saveArchive } from "../src/transfer/archive";
import { exportPostgres, importPostgres } from "../src/transfer/postgres";
import type { Frame } from "../src/transfer/format";
import { compareRows, withRehearsalPostgres } from "../src/transfer/rehearse";
import { consume } from "../src/transfer/stream";

const client = process.argv[2];
assert(client === "desktop" || client === "web" || client === "load");
const history = process.argv[3] === "--history";
/** One Playwright project (`mobile` or `desktop`); both when omitted. */
const project = process.argv.find((arg) => arg.startsWith("--project="));

await withRehearsalPostgres(async (url, signal) => {
  const root = await mkdtemp(join(tmpdir(), `nileo-${client}-`));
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
      const valkey = new RedisClient("redis://127.0.0.1:1");
      try {
        const auth = createAuth({ db: source.db, config, valkey, seedOAuthResources: false });
        const owner = await bootstrapOwner(
          { db: source.db, auth },
          { name: "Synthetic Owner", email: "owner@example.com", password },
        );
        await updateEmailDelivery(source.db, config.notifications, owner.userId, {
          revision: null,
          settings: { provider: "inherit" },
        });
      } finally {
        valkey.close();
      }
      if (client === "desktop")
        await source.client.unsafe(await Bun.file(new URL("desktop.sql", import.meta.url)).text());
      if (history) {
        const fixture = await Bun.file(new URL("history.sql", import.meta.url)).text();
        await source.client.begin(async (tx) => {
          await tx.unsafe(fixture);
        });
      }
      await source.client.unsafe("CREATE DATABASE synthetic_return");
    } finally {
      await source.close();
    }
    const before = await saveArchive(join(root, "origin.nileo"), key, (emit) =>
      exportPostgres(url, { salonId, generation: "before-worker" }, emit),
    );
    if (history) {
      assert.equal(before.manifest.counts.appointment, 20_000);
      console.log("Historical export", {
        rows: Object.values(before.manifest.counts).reduce((sum, count) => sum + count, 0),
        bytes: Bun.file(join(root, "origin.nileo")).size,
      });
    }
    signal.throwIfAborted();
    const run = Bun.spawn(["node", "test/clients.mjs", client, ...(project ? [project] : [])], {
      detached: true,
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        TMPDIR: root,
        TEMP: root,
        TMP: root,
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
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
    // The test runner launches its client in this private process group.
    const stop = () => {
      if (run.pid <= 1) return;
      try {
        process.kill(-run.pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    signal.addEventListener("abort", stop);
    try {
      assert.equal(await run.exited, 0, `${client} test failed`);
    } finally {
      signal.removeEventListener("abort", stop);
    }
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
      assert(row);
      if (client !== "web") assert(row.appointments > 0);
      if (client === "load") {
        const refused = await Bun.file(join(root, "refused.json")).json();
        await checkChaos(target.client, refused);
      }
      if (history) assert(row.appointments > 20_000);
      console.log(`Restored all ${client} changes to a new PostgreSQL instance`, {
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
