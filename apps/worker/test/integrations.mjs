import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./runtime.mjs";

test("linked salons use scoped API keys and enforce revocation within one deployment", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  await Promise.all([a.login(), b.login()]);
  const key = (scope) =>
    b.json(
      "/api/admin/api-keys",
      {
        method: "POST",
        body: { name: "Madrid", scopes: [scope] },
      },
      201,
    );
  const link = (apiKey, status) =>
    a.json(
      "/api/admin/chain/centres",
      {
        method: "POST",
        body: { name: "Sevilla", url: b.origin, apiKey },
      },
      status,
    );
  const overview = () => a.json("/api/admin/chain/overview?from=2026-03-01&to=2026-03-31");
  await link((await key("catalog:read")).secret, 400);
  const { id, secret } = await key("chain:read");
  const peer = await link(secret, 201);
  assert.equal(peer.url, b.origin);
  const both = await overview();
  assert.equal(both.totals.centres, 2);
  assert.equal(both.centres[1].error, null);
  assert.equal(both.centres[1].centreId, peer.id);
  assert.equal((await b.request("/api/admin/api-keys/" + id, { method: "DELETE" })).status, 204);
  const after = await overview();
  assert.equal(after.centres[1].error, "rejected");
  assert.equal(after.centres[1].summary, null);
  assert.equal(after.totals.centres, 1);
});

test("Images converts a product photo into a private, versioned JPEG", async (t) => {
  const { mf, centre } = start({ images: true });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  await Promise.all([a.login(), b.login()]);
  const products = "/api/admin/inventory/products";
  const { id } = await a.json(
    products,
    {
      method: "POST",
      body: {
        name: "Champú",
        priceCents: 500,
        idempotencyKey: crypto.randomUUID(),
      },
    },
    201,
  );
  const path = products + "/" + id + "/photo";
  const upload = (imageBase64) =>
    a.request(path, { method: "PUT", body: { imageBase64, version: null } });
  assert.equal((await upload(Buffer.from("<svg/>").toString("base64"))).status, 400);
  const image = await readFile(new URL("../dist/web/client/icon-192.png", import.meta.url));
  const result = await upload(image.toString("base64"));
  assert.equal(result.status, 200);
  const { version } = await result.json();
  const url = path + "/" + version;
  const jpeg = await a.request(url);
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.headers.get("content-type"), "image/jpeg");
  assert.match(jpeg.headers.get("cache-control"), /private/);
  assert.deepEqual([...new Uint8Array(await jpeg.arrayBuffer()).slice(0, 3)], [255, 216, 255]);
  assert.equal((await a.request(url, { cookie: "" })).status, 401);
  assert.equal((await b.request(url)).status, 404);
  assert.equal(
    (await a.request(path, { method: "PUT", body: { imageBase64: null, version } })).status,
    200,
  );
  assert.equal((await a.request(url)).status, 404);
});

test("campaign headers can be normalized and edited through the Images binding", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "nileo-campaign-"));
  let runtime = start({ images: true, persist });
  t.after(async () => {
    await runtime.mf.dispose();
    await rm(persist, { recursive: true, force: true });
  });
  const a = runtime.centre("madrid");
  await a.login();
  const path = "/api/admin/marketing/campaigns";
  const imageBase64 = (
    await readFile(new URL("../dist/web/client/icon-192.png", import.meta.url))
  ).toString("base64");
  const emailLayout = {
    heading: "",
    preheader: "",
    blocks: [{ kind: "paragraph", text: "News", emphasis: "none" }],
    headerImage: { imageBase64, alt: "The salon" },
  };
  const draft = {
    name: "Test header",
    channel: "email",
    subject: "News",
    emailBody: "News",
    emailLayout,
    smsBody: "",
    audience: {},
    trigger: "manual",
    delayMinutes: 0,
    birthdayLeadDays: 0,
  };
  const id = crypto.randomUUID();
  const created = await a.json(path, { method: "POST", body: { ...draft, id } }, 201);
  assert.match(created.emailLayout.headerImage.imageBase64, /^\/9j\//);
  const updated = await a.json(path + "/" + id, {
    method: "PATCH",
    body: { ...draft, subject: "News 2", version: created.version },
  });
  assert.match(updated.emailLayout.headerImage.imageBase64, /^\/9j\//);
  assert.equal(updated.subject, "News 2");
  await runtime.mf.dispose();
  runtime = start({ persist, images: false });
  const caller = runtime.centre("madrid");
  await caller.login();
  const replay = await caller.json(path, { method: "POST", body: { ...draft, id } }, 201);
  assert.equal(replay.version, updated.version);
  assert.equal(replay.subject, updated.subject);
  assert.deepEqual(replay.emailLayout.headerImage, updated.emailLayout.headerImage);
  const layout = { ...emailLayout, headerImage: undefined };
  const edited = await caller.json(path + "/" + id, {
    method: "PATCH",
    body: { ...draft, subject: "News 3", emailLayout: layout, version: updated.version },
  });
  assert.equal(edited.subject, "News 3");
  const saved = await caller.json(path + "/" + id + "?emailLayout=1&headerImages=1");
  assert.deepEqual(saved.emailLayout.headerImage, updated.emailLayout.headerImage);
});
