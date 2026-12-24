import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start, manifest, credentials } from "./runtime.mjs";

const exec = promisify(execFile);
const maintenance = (generation) =>
  manifest.map((c) => (c.id === "madrid" ? { ...c, generation, mode: "maintenance" } : c));

async function operator(runtime, generation, key) {
  const url = await runtime.localOperator("madrid");
  const env = {
    PATH: process.env.PATH,
    NILEO_TRANSFER_KEY: key,
    NILEO_TRANSFER_URL: url,
    NILEO_TRANSFER_TOKEN: credentials.madrid.TRANSFER_TOKEN,
    NILEO_TRANSFER_SALON_ID: "madrid",
    NILEO_TRANSFER_GENERATION: generation,
  };
  return async (...args) => {
    const { stdout } = await exec("bun", ["--no-env-file", "src/transfer/operator.ts", ...args], {
      env,
      cwd: new URL("../", import.meta.url),
      timeout: 20000,
    });
    return JSON.parse(stdout);
  };
}

test("maintenance fences clients but permits recovery despite a broken HTTP limit", async (t) => {
  const { mf, centre } = start({
    centres: maintenance("initial"),
    secrets: {
      madrid: { TRANSFER_TOKEN: credentials.madrid.TRANSFER_TOKEN, HTTP_MAX_BODY_BYTES: "bad" },
      sevilla: credentials.sevilla,
    },
  });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  for (const path of ["/", "/api/ready", "/api/salon", "/favicon.svg"])
    assert.equal((await a.request(path)).status, 503);
  assert.equal((await b.json("/api/salon")).name, "Nileo sevilla");
  const path = "/_nileo/transfer";
  const request = (key, body = { op: "status" }) =>
    a.request(path, { method: "POST", body, headers: { authorization: "Bearer " + key } });
  assert.equal((await request(b.secret.TRANSFER_TOKEN)).status, 404);
  assert.equal((await a.request(path)).status, 404);
  const response = await request(a.secret.TRANSFER_TOKEN);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), { phase: "idle" });
  const wrong = await request(a.secret.TRANSFER_TOKEN, {
    op: "status",
    salonId: "sevilla",
    generation: "initial",
  });
  assert.equal(wrong.status, 409);
  assert.deepEqual(await wrong.json(), { error: "identity_changed" });
});

test("the release CLI restores a locked live salon to fresh storage", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nileo-worker-restore-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = join(root, "snapshot.nileo");
  const key = randomBytes(32).toString("base64");
  const source = join(root, "source"),
    dest = join(root, "destination");
  const id = randomUUIDv7();
  const generation = "restored-2";
  const product = "/api/admin/inventory/products/" + id;
  const access = "/api/admin/settings/booking-access";
  const origins = ["https://shop.example"];
  const live = start({ persist: source });
  try {
    const a = live.centre("madrid");
    await a.login();
    await a.json(access, {
      method: "PUT",
      body: { revision: 0, origins, enabled: true, siteKey: "shop", secret: "fixture_secret" },
    });
    const batch = await a.json("/api/sync/push", {
      method: "POST",
      body: {
        deviceId: "backup-test",
        mutations: [
          {
            mutationId: randomUUIDv7(),
            createdAt: new Date().toISOString(),
            kind: "client.create",
            payload: { id: randomUUIDv7(), name: "One", notes: "Entrada\0Salida" },
          },
          {
            mutationId: randomUUIDv7(),
            createdAt: new Date().toISOString(),
            kind: "product.create",
            payload: { id, name: "Crema", priceCents: 3500, costCents: 1200, openingStock: 8 },
          },
        ],
      },
    });
    assert.deepEqual(
      batch.results.map((r) => r.status),
      ["rejected", "applied"],
    );
    assert.equal(batch.results[0].reason, "invalid");
    assert.equal((await a.json(product)).stockOnHand, 8);
  } finally {
    await live.mf.dispose();
  }
  const origin = start({ centres: maintenance("initial"), persist: source });
  let exported;
  try {
    const run = await operator(origin, "initial", key);
    assert.deepEqual(await run("status-worker"), { phase: "idle" });
    exported = await run("export-worker", archive);
    assert.equal(exported.tables, 162);
    assert.ok(exported.rows > 0);
    assert.equal((await run("verify", archive)).digest, exported.digest);
    assert.equal((await run("status-worker")).phase, "export");
  } finally {
    await origin.mf.dispose();
  }
  const fenced = start({ persist: source });
  try {
    assert.equal((await fenced.centre("madrid").request("/api/salon")).status, 503);
  } finally {
    await fenced.mf.dispose();
  }
  const target = start({ centres: maintenance(generation), persist: dest });
  try {
    const run = await operator(target, generation, key);
    const imported = await run("import-worker", archive);
    assert.equal(imported.digest, exported.digest);
    assert.equal((await run("status-worker")).phase, "ready");
    assert.equal((await run("release-worker", exported.id, exported.digest)).phase, "idle");
  } finally {
    await target.mf.dispose();
  }
  const stale = start({ persist: dest });
  try {
    assert.equal((await stale.centre("madrid").request("/api/ready")).status, 503);
  } finally {
    await stale.mf.dispose();
  }
  const broken = start({
    centres: manifest.map((c) => ({ ...c, generation })),
    persist: dest,
    secrets: { ...credentials, madrid: { ...credentials.madrid, NOTIFY_EMAIL_PROVIDER: "smtp" } },
  });
  try {
    assert.equal((await broken.centre("madrid").request("/api/ready")).status, 503);
  } finally {
    await broken.mf.dispose();
  }
  const unrelated = start({
    centres: manifest.map((c) => ({ ...c, generation: "unauthorized" })),
    persist: dest,
  });
  try {
    assert.equal((await unrelated.centre("madrid").request("/api/ready")).status, 503);
  } finally {
    await unrelated.mf.dispose();
  }
  const restored = start({ centres: manifest.map((c) => ({ ...c, generation })), persist: dest });
  try {
    const a = restored.centre("madrid");
    await a.login();
    assert.equal((await a.json(product)).stockOnHand, 8);
    const settings = await a.json(access);
    assert.deepEqual(settings.origins, origins);
    assert.equal(settings.enabled, true);
    assert.equal(settings.hasSecret, true);
    assert.equal((await a.json("/api/sync/pull?since=0")).generation, generation);
  } finally {
    await restored.mf.dispose();
  }
  const downgrade = start({ persist: dest });
  try {
    assert.equal((await downgrade.centre("madrid").request("/api/ready")).status, 503);
  } finally {
    await downgrade.mf.dispose();
  }
});
