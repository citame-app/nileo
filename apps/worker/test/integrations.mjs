import { generateKeyPairSync, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientPhotoFixture } from "../../api/test/client-photo-fixture.ts";
import { start, credentials, setupCalendar } from "./runtime.mjs";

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
  const animated =
    "UklGRsAAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GSAAAAAAAAAAAAAEAAAEAADIAAAJWUDggMAAAANABAJ0BKgIAAgACADQloAJ0ugH4AAOwAP7wxAv/ILlhdcjX/yA/5Af8gP/48gAAAEFOTUZEAAAAAAAAAAAAAQAAAQAAMgAAAFZQOCAsAAAA1AEAnQEqAgACAAAANCWgAnS6AfgAA7AA/vDo9/8guWF1yNf+bArmufmoAAA=";
  assert.equal((await upload(animated)).status, 400);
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

test("dynamic MCP clients can obtain tokens only for their own salon", async (t) => {
  const { registerClient, obtainTokens, rpc } = await import("../../api/test/oauth.ts");
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  const cookie = await a.login();
  const api = (origin) => ({
    request: (path, init = {}) =>
      mf.dispatchFetch(origin + path, {
        ...init,
        headers: { ...init.headers, origin },
        redirect: "manual",
      }),
  });
  const app = api(a.origin);
  const { res, client } = await registerClient(app);
  assert.equal(res.status, 201);
  const { tokens } = await obtainTokens(app, {
    clientId: client.client_id,
    resource: a.origin + "/mcp",
    cookie,
    scope: "mcp:read",
  });
  const list = await rpc(app, tokens.access_token, "tools/list");
  assert.equal(list.res.status, 200);
  assert.ok(list.body.result.tools.length);
  const other = await rpc(api(centre("sevilla").origin), tokens.access_token, "tools/list");
  assert.equal(other.res.status, 401);
});

test("damaged photos are rejected once without stalling later offline edits", async (t) => {
  const { mf, centre } = start({ images: true });
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  const { id } = await a.json(
    "/api/admin/inventory/products",
    {
      method: "POST",
      body: { name: "Gel", priceCents: 500, idempotencyKey: crypto.randomUUID() },
    },
    201,
  );
  const png = await readFile(new URL("../dist/web/client/icon-192.png", import.meta.url));
  const jpeg = await clientPhotoFixture();
  const webp = Buffer.from(
    "UklGRkYAAABXRUJQVlA4IDoAAABQAwCdASoYABgAPm00lkekIyIhKAgAgA2JZQB2APwAAIMoIAD+771X//z0zXmD/Jz//4VfG5CwoAAA",
    "base64",
  );
  const corrupt = (bytes, offset) => {
    const copy = Buffer.from(bytes);
    copy[offset] ^= 0xff;
    return copy;
  };
  const bad = [
    Buffer.from([255, 216, 255, 1, 1, 1, 0, 0, 0, 127, 0, 0, 5]),
    png.subarray(0, png.length / 2),
    Buffer.from("524946460e0000005745425056503820020000000101", "hex"),
    corrupt(png, png.indexOf("IDAT") + 6),
    corrupt(png, png.indexOf("IHDR") + 17),
    corrupt(jpeg, 4),
    corrupt(webp, 23),
    corrupt(webp, 40),
  ];
  const path = "/api/admin/inventory/products/" + id + "/photo";
  for (const input of bad) {
    const body = { imageBase64: input.toString("base64"), version: null };
    assert.equal((await a.request(path, { method: "PUT", body })).status, 400);
  }
  const mutations = bad.map((input) => ({
    mutationId: randomUUIDv7(),
    createdAt: new Date().toISOString(),
    kind: "product.photo",
    payload: { id, version: null, imageBase64: input.toString("base64") },
  }));
  mutations.push({
    mutationId: randomUUIDv7(),
    createdAt: new Date().toISOString(),
    kind: "product.create",
    payload: { id: randomUUIDv7(), name: "Champú", priceCents: 1200, openingStock: 2 },
  });
  const push = () =>
    a.json("/api/sync/push", { method: "POST", body: { deviceId: "desk", mutations } });
  for (const replayed of [false, true]) {
    const { results } = await push();
    assert.deepEqual(
      results.map((r) => r.status),
      [...bad.map(() => "rejected"), "applied"],
    );
    assert.ok(results.slice(0, -1).every((r) => r.reason === "invalid"));
    assert.ok(results.every((r) => r.replayed === replayed));
  }
  for (const input of [png, jpeg, webp]) {
    const body = { imageBase64: input.toString("base64"), version: null };
    const { version } = await a.json(path, { method: "PUT", body });
    await a.json(path, { method: "PUT", body: { imageBase64: null, version } });
  }
});

test("an Images outage leaves the upload retryable under the original mutation ID", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "nileo-images-"));
  let runtime = start({
    persist,
    services: { IMAGES: async () => new Response(null, { status: 503 }) },
  });
  t.after(async () => {
    await runtime.mf.dispose();
    await rm(persist, { recursive: true, force: true });
  });
  const a = runtime.centre("madrid");
  await a.login();
  const product = await a.json(
    "/api/admin/inventory/products",
    {
      method: "POST",
      body: { name: "Acondicionador", priceCents: 500, idempotencyKey: crypto.randomUUID() },
    },
    201,
  );
  const bytes = await readFile(new URL("../dist/web/client/icon-192.png", import.meta.url));
  const push = {
    method: "POST",
    body: {
      deviceId: "first",
      mutations: [
        {
          mutationId: randomUUIDv7(),
          createdAt: new Date().toISOString(),
          kind: "product.photo",
          payload: { id: product.id, version: null, imageBase64: bytes.toString("base64") },
        },
      ],
    },
  };
  const path = "/api/sync/push";
  const failed = await a.request(path, push);
  assert.equal(failed.status, 200);
  assert.equal((await failed.json()).results[0].status, "retry");
  await runtime.mf.dispose();
  runtime = start({ persist, images: true });
  const b = runtime.centre("madrid");
  await b.login();
  const { results } = await b.json(path, push);
  assert.equal(results[0].status, "applied");
  assert.equal(results[0].replayed, false);
  assert.equal((await b.json(path, push)).results[0].replayed, true);
});

test("WhatsApp signup allows incoming verification while serializing sender changes", async (t) => {
  const secrets = structuredClone(credentials);
  const token = crypto.randomUUID();
  Object.assign(secrets.madrid, {
    META_WHATSAPP_APP_ID: "123456",
    META_WHATSAPP_CONFIG_ID: "234567",
    META_WHATSAPP_APP_SECRET: crypto.randomUUID(),
    META_WHATSAPP_VERIFY_TOKEN: token,
  });
  const challenge =
    "/api/whatsapp/webhook?hub.verify_token=" + token + "&hub.mode=subscribe&hub.challenge=12345";
  const path = "/api/admin/whatsapp";
  let exchanged = 0;
  let renewal;
  let verified, other, competing;
  const { mf, centre } = start({
    secrets,
    outboundService: async (req) => {
      const endpoint = new URL(req.url).pathname;
      if (endpoint.endsWith("/oauth/access_token")) {
        exchanged++;
        if (renewal) {
          renewal.started.resolve();
          return await renewal.response.promise;
        }
        return Response.json({ access_token: "synthetic" });
      }
      if (endpoint.endsWith("/message_templates")) {
        renewal.templates.resolve();
        return Response.json({
          data: [
            {
              id: "678901",
              name: "recordatorio",
              language: "es_ES",
              status: "APPROVED",
              category: "UTILITY",
              components: [{ type: "BODY", text: "Tu cita es a las {{1}}." }],
            },
          ],
        });
      }
      if (endpoint.endsWith("/phone_numbers"))
        return Response.json({
          data: [{ id: "345678", display_phone_number: "+34 611 000 000", is_on_biz_app: true }],
        });
      if (endpoint.endsWith("/subscribed_apps")) {
        const [hook, ready, disconnect] = await Promise.all([
          a.request(challenge, { cookie: "" }),
          a.request("/api/ready"),
          a.request(path, { method: "DELETE" }),
        ]);
        verified = await hook.text();
        other = ready.status;
        competing = disconnect.status;
        return Response.json({ success: hook.ok });
      }
      return new Response(null, { status: 502 });
    },
  });
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  assert.equal((await a.request(challenge.replace(token, "invalid"), { cookie: "" })).status, 403);
  const { signupRevision } = await a.json(path);
  const connect = (revision = signupRevision) =>
    a.request(path + "/connect/reviewed", {
      method: "POST",
      body: {
        revision,
        code: "synthetic-login-code",
        wabaId: "456789",
        phoneId: "345678",
      },
    });
  const response = await connect();
  assert.equal(response.status, 200);
  assert.equal(verified, "12345");
  assert.equal(other, 200);
  assert.equal(competing, 409);
  assert.ok((await a.json(path)).connection);
  assert.equal((await connect()).status, 409);
  assert.equal(exchanged, 1);
  for (const succeeds of [true, false]) {
    const { revision } = (await a.json(path)).connection;
    renewal = {
      started: Promise.withResolvers(),
      response: Promise.withResolvers(),
      templates: Promise.withResolvers(),
    };
    const next = connect(revision);
    await Promise.race([
      renewal.started.promise,
      next.then((r) => assert.fail("Unexpected signup result " + r.status)),
    ]);
    const edit = a.request(path + "/rules/reviewed", {
      method: "PATCH",
      body: {
        revision,
        rules: [{ kind: "confirmation", templateId: "678901", variables: ["time"] }],
      },
    });
    try {
      await Promise.race([
        renewal.templates.promise,
        edit.then((r) => assert.fail("Premature edit " + r.status)),
      ]);
    } finally {
      renewal.response.resolve(
        succeeds ? Response.json({ access_token: "renewed" }) : new Response(null, { status: 400 }),
      );
    }
    assert.equal((await next).status, succeeds ? 200 : 409);
    assert.equal((await edit).status, succeeds ? 409 : 200);
  }
});

test("the salon can select Resend but cannot enable an SMTP sender in Workers", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  const legacy = "/api/admin/email-delivery";
  const path = legacy + "?capabilities=1";
  assert.deepEqual(Object.keys(await a.json(legacy)).sort(), [
    "hasSecret",
    "revision",
    "serverEmailEnabled",
    "settings",
  ]);
  assert.equal((await a.json(path)).smtpAvailable, false);
  const save = (settings, secret, status) =>
    a.json(path, { method: "PUT", body: { settings, secret, revision: null } }, status);
  const from = { fromName: "Salon", fromEmail: "mail@example.com" };
  await save({ ...from, provider: "gmail" }, "abcdefghijklmnop", 400);
  await save(
    {
      ...from,
      provider: "smtp",
      host: "smtp.example.com",
      port: 587,
      encryption: "starttls",
      username: "test",
    },
    "password",
    400,
  );
  const result = await save({ ...from, provider: "resend" }, "re_synthetic", 200);
  assert.equal(result.settings.provider, "resend");
  assert.equal(result.smtpAvailable, false);
  assert.equal(result.hasSecret, true);
  const saved = await a.json(legacy, {
    method: "PUT",
    body: { settings: { provider: "inherit" }, revision: result.revision },
  });
  assert.equal(saved.settings.provider, "inherit");
  assert.equal("smtpAvailable" in saved, false);
});

test("delivery statistics only count the current salon even on the same isolate", async (t) => {
  const secrets = structuredClone(credentials);
  const pem = (key) => key.privateKey.export({ type: "pkcs8", format: "pem" });
  Object.assign(secrets.madrid, {
    METRICS_TOKEN: crypto.randomUUID(),
    APNS_KEY: pem(generateKeyPairSync("ec", { namedCurve: "P-256" })),
    APNS_KEY_ID: "ABCDE12345",
    APNS_TEAM_ID: "TEAM123456",
    APNS_ENVIRONMENT: "sandbox",
    FCM_SERVICE_ACCOUNT: JSON.stringify({
      type: "service_account",
      private_key: pem(generateKeyPairSync("rsa", { modulusLength: 2048 })),
      project_id: "example",
      token_uri: "https://oauth.example/token",
      client_email: "service@example.com",
    }),
  });
  const requests = [];
  const { mf, centre } = start({
    secrets,
    outboundService: async (request) => {
      requests.push(request.url);
      if (request.url === "https://oauth.example/token")
        return Response.json({ access_token: "mock", expires_in: 3600 });
      if (request.url.startsWith("https://fcm.googleapis.com/"))
        return Response.json({ name: "test-message" });
      if (request.url.startsWith("https://api.sandbox.push.apple.com/"))
        return new Response(null, { headers: { "apns-id": crypto.randomUUID() } });
      return new Response(null, { status: 404 });
    },
  });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  await Promise.all([a.login(), b.login()]);
  const stats = async (client) => {
    const data = await client.json("/api/admin/notifications/stats");
    return { notifications: data.worker, push: data.push.worker };
  };
  const initial = await stats(b);
  for (const [platform, provider, token] of [
    ["ios", "apns", "a".repeat(64)],
    ["android", "fcm", "fcm-" + "a".repeat(160)],
  ]) {
    await a.json(
      "/api/me/push-devices/" + randomUUIDv7(),
      {
        method: "PUT",
        body: { platform, provider, token, locale: "en" },
      },
      201,
    );
  }
  const { startsAt, staffId, serviceId } = await setupCalendar(a);
  const client = await a.request("/api/auth/sign-up/email", {
    method: "POST",
    cookie: "",
    body: { email: "client@example.com", name: "Ada", password: crypto.randomUUID() },
  });
  assert.equal(client.status, 200);
  const cookie = client.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  await a.json(
    "/api/appointments",
    {
      cookie,
      method: "POST",
      body: { staffId, serviceIds: [serviceId], startsAt },
    },
    201,
  );
  let processed;
  for (let i = 0; i < 50; i++) {
    processed = await stats(a);
    if (processed.notifications.claimed && processed.push.sent === 2) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(processed.notifications.claimed > 0);
  assert.equal(processed.push.sent, 2);
  assert.deepEqual(requests.sort(), [
    "https://api.sandbox.push.apple.com/3/device/" + "a".repeat(64),
    "https://fcm.googleapis.com/v1/projects/example/messages:send",
    "https://oauth.example/token",
  ]);
  const metrics = await a.request("/_nileo/metrics", {
    headers: { authorization: "Bearer " + secrets.madrid.METRICS_TOKEN },
  });
  assert.match(await metrics.text(), /^sob_notifications_claimed_total 1$/m);
  assert.deepEqual(await stats(b), initial);
});

test("scraping a salon requires its dedicated token and exposes no peer or process totals", async (t) => {
  const secrets = structuredClone(credentials);
  const key = crypto.randomUUID();
  secrets.madrid.METRICS_TOKEN = key;
  const { mf, centre } = start({ secrets });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  const metrics = "/_nileo/metrics";
  const scrape = (client, token) =>
    client.request(metrics, { headers: { authorization: "Bearer " + token } });
  assert.equal((await a.request(metrics)).status, 404);
  assert.equal((await scrape(a, secrets.madrid.TRANSFER_TOKEN)).status, 404);
  assert.equal((await scrape(b, key)).status, 404);
  assert.equal(
    (await a.request("/api/metrics", { headers: { authorization: "Bearer " + key } })).status,
    404,
  );
  assert.equal((await b.request("/api/staff")).status, 200);
  assert.equal((await a.request("/api/salon")).status, 200);
  const response = await scrape(a, key);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const body = await response.text();
  assert.match(body, /^sob_sqlite_database_bytes [1-9]\d*/m);
  assert.match(body, /^sob_alarm_lag_seconds [\d.]+/m);
  assert.match(body, /^sob_next_alarm_timestamp_seconds [\d.]+$/m);
  assert.match(body, /^sob_reminders_due 0$/m);
  assert.match(body, /^sob_job_handlers\{phase="dead"\} 0/m);
  assert.match(body, /^sob_sync_websockets 0/m);
  assert.match(body, /^sob_db_up 1/m);
  assert.match(body, /^sob_http_requests_total\{.*route="\/salon".*\} 1/m);
  assert.doesNotMatch(
    body,
    /route="\/staff"|process_|pg_stat|sob_db_connections|sob_valkey|owner@example/,
  );
  assert.equal(body.includes(key), false);
});

test("booking origins and Turnstile belong only to the configured salon", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  const b = centre("sevilla");
  await a.login();
  const path = "/api/admin/settings/booking-access";
  const origin = "https://shop.example";
  const saved = await a.json(path, {
    method: "PUT",
    body: {
      revision: 0,
      origins: [origin],
      enabled: true,
      siteKey: "storefront",
      secret: "fixture_secret",
    },
  });
  assert.equal(saved.hasSecret, true);
  assert.equal("secret" in (await a.json(path)), false);
  const catalog = "/api/booking/v1/catalog";
  const options = { headers: { origin }, cookie: "" };
  const response = await a.request(catalog, options);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal((await response.json()).turnstileSiteKey, "storefront");
  assert.equal((await b.request(catalog, options)).status, 404);
  assert.equal(
    (
      await a.request("/api/booking/v1/code", {
        ...options,
        method: "POST",
        body: { name: "Guest", email: "guest@example.org", locale: "en" },
      })
    ).status,
    403,
  );
});
