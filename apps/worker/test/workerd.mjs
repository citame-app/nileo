import apiPackage from "../../api/package.json" with { type: "json" };
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, randomBytes, randomUUIDv7, sign } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { start, manifest, credentials, setupCalendar, worker } from "./runtime.mjs";
import { obtainTokens } from "../../api/test/oauth.ts";

test("the uploaded Worker excludes the build machine's route directory", () => {
  const routes = fileURLToPath(new URL("../../web/src/routes/", import.meta.url));
  assert.equal(worker.includes(routes.replaceAll("\\", "/")), false);
});

test("admin-only rendering is scoped to the selected salon", async (t) => {
  const secrets = structuredClone(credentials);
  secrets.madrid.NILEO_ADMIN_ONLY = "true";
  const { mf, centre } = start({ secrets });
  t.after(() => mf.dispose());
  const [privateHome, publicHome] = await Promise.all([
    centre("madrid").request("/"),
    centre("sevilla").request("/"),
  ]);
  assert.equal(privateHome.status, 307);
  assert.match(privateHome.headers.get("location"), /\/sign-in$/);
  assert.equal(publicHome.status, 200);
  const ready = await centre("madrid").request("/api/ready");
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("x-nileo-version"), apiPackage.version);
});

test("an invalid initial salon setting cannot leave a partial installation", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "nileo-settings-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  for (const patch of [{ SALON_NAME: "" }, { SALON_TIMEZONE: "" }, null]) {
    const secrets = structuredClone(credentials);
    Object.assign(secrets.madrid, patch);
    const { mf, centre } = start({ persist, secrets });
    try {
      const a = centre("madrid");
      assert.equal((await a.request("/api/ready")).status, patch ? 503 : 200);
      assert.equal((await centre("sevilla").json("/api/salon")).name, "Nileo sevilla");
      if (!patch) {
        assert.equal((await a.json("/api/salon")).name, "Nileo madrid");
        await a.login();
      }
    } finally {
      await mf.dispose();
    }
  }
});

test("the public Worker preserves SSR, origin isolation and access controls", async (t) => {
  const secrets = structuredClone(credentials);
  secrets.sevilla.HTTP_MAX_BODY_BYTES = "4096";
  const { mf, centre } = start({ secrets });
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  assert.equal((await mf.dispatchFetch("https://unknown.example/api/health")).status, 404);
  assert.equal((await a.request("/api/metrics")).status, 404);
  assert.equal((await a.request("/api/_nileo/transfer")).status, 404);
  assert.equal((await b.request("/_nileo/transfer", { method: "POST", body: {} })).status, 404);
  assert.equal((await a.json("/api/ready")).status, "ready");
  assert.equal((await b.json("/api/salon")).name, "Nileo sevilla");
  assert.equal(
    (await a.json("/api/salon", { headers: { "x-forwarded-host": "sevilla.example" } })).name,
    "Nileo madrid",
  );
  for (const path of [
    "/api/staff",
    "/api/services",
    "/api/reviews",
    "/api/flash-offers",
    "/api/gift-offers",
  ])
    await a.json(path);
  await Promise.all(
    [a, b].map(async (salon) => {
      const root = await salon.request("/");
      assert.equal(root.status, 200);
      const policy = root.headers.get("content-security-policy");
      assert.match(policy, /script-src/);
      assert.match(policy, /upgrade-insecure-requests/);
      assert.ok(policy.includes("wss://" + new URL(salon.origin).host));
      const html = await root.text();
      assert.ok(html.includes(salon.secret.SALON_NAME));
      const other = salon === a ? b : a;
      assert.ok(!html.includes(other.secret.SALON_NAME));
      assert.ok(!html.includes(other.origin));
    }),
  );
  assert.equal((await a.request("/favicon.svg")).headers.get("content-type"), "image/svg+xml");
  const cookie = await a.login();
  assert.equal((await a.json("/api/me")).user.role, "owner");
  assert.equal((await b.request("/api/me", { cookie })).status, 401);
  assert.equal((await b.request("/sync/pull?since=0", { cookie })).status, 401);
  assert.equal(
    (
      await a.request("/api/admin/staff-accounts", {
        method: "POST",
        headers: { origin: b.origin },
        body: {},
      })
    ).status,
    403,
  );
  // A declared length over the limit is refused before the body is read. The body is small, so it is
  // already sent by then; with a large one the client could fail writing to the closed connection.
  assert.equal(
    (
      await b.request("/api/admin/clients", {
        method: "POST",
        body: { notes: "x".repeat(4096) },
      })
    ).status,
    413,
  );
  // Without a declared length the body is counted while it is read. The default limit is 1 MiB.
  const streamed = await mf.dispatchFetch(a.origin + "/api/admin/clients", {
    method: "POST",
    headers: { origin: a.origin, "content-type": "application/json" },
    body: new Blob(["x".repeat(1048577)]).stream(),
    duplex: "half",
  });
  assert.equal(streamed.status, 413);
  assert.equal(
    (await a.request("/api/sync/stream", { headers: { origin: b.origin, upgrade: "websocket" } }))
      .status,
    403,
  );
});

test("one calendar vacancy cannot be sold twice", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  const { availability, startsAt, book } = await setupCalendar(a);
  assert.ok((await a.json(availability)).slots.some((s) => s.startsAt === startsAt));
  const attempts = await Promise.all(Array.from({ length: 100 }, book));
  const accepted = attempts.filter((r) => r.status === 201);
  assert.equal(accepted.length, 1);
  for (const response of attempts.filter((r) => r.status !== 201)) {
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, "slot_taken");
  }
  const created = accepted[0].body;
  assert.ok(!(await a.json(availability)).slots.some((s) => s.startsAt === startsAt));
  const pull = await a.json("/api/sync/pull?since=0");
  assert.equal(pull.generation, "initial");
  assert.ok(pull.changes.some((c) => c.entity === "appointment" && c.id === created.id));
  const cancelled = await a.json("/api/appointments/" + created.id, {
    method: "PATCH",
    body: { version: 1, status: "cancelled" },
  });
  assert.equal(cancelled.status, "cancelled");
  assert.ok((await a.json(availability)).slots.some((s) => s.startsAt === startsAt));
});

function nextEvent(socket, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing WebSocket " + type)), 35000);
    socket.addEventListener(
      type,
      (event) => {
        clearTimeout(timer);
        resolve(event);
      },
      { once: true },
    );
  });
}

function stockUpdate(name = "Laca", id = randomUUIDv7()) {
  return {
    deviceId: "test-device",
    mutations: [
      {
        mutationId: randomUUIDv7(),
        kind: "product.create",
        createdAt: new Date().toISOString(),
        payload: { id, name, priceCents: 1290, costCents: 450, openingStock: 7 },
      },
    ],
  };
}

test("offline retries apply once, sockets carry only cursors and close on sign-out", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid"),
    b = centre("sevilla");
  const path = "/api/sync/stream";
  const request = { headers: { upgrade: "websocket" } };
  assert.equal((await a.request(path, request)).status, 401);
  const cookie = await a.login();
  assert.equal((await b.request(path, { ...request, cookie })).status, 401);
  const response = await a.request(path, request);
  assert.equal(response.status, 101);
  const socket = response.webSocket;
  const first = nextEvent(socket, "message");
  socket.accept();
  const head = JSON.parse((await first).data);
  assert.equal(head.generation, "initial");
  const body = stockUpdate();
  const id = body.mutations[0].payload.id;
  const push = () => a.json("/api/sync/push", { method: "POST", body });
  const nudge = nextEvent(socket, "message");
  const replies = await Promise.all([push(), push()]);
  const results = replies.map((reply) => reply.results[0]);
  assert.ok(results.every((r) => r.status === "applied"));
  assert.equal(results.filter((r) => r.replayed).length, 1);
  assert.equal(results[0].appliedSeq, results[1].appliedSeq);
  const hint = JSON.parse((await nudge).data);
  assert.ok(hint.seq > head.seq);
  assert.deepEqual(hint, { seq: results[0].appliedSeq, generation: "initial" });
  const product = "/api/admin/inventory/products/" + id;
  assert.equal((await a.json(product)).stockOnHand, 7);
  await b.login();
  assert.equal((await b.request(product)).status, 404);
  await b.json("/api/sync/push", { method: "POST", body: stockUpdate("Esmalte", id) });
  assert.equal((await b.json(product)).name, "Esmalte");
  assert.equal((await a.json(product)).name, "Laca");
  const close = nextEvent(socket, "close");
  await a.json("/api/auth/sign-out", { method: "POST", body: {} });
  assert.equal((await a.request(product)).status, 401);
  assert.equal((await close).code, 1008);
});

async function desktopStream(t, ttl = 900) {
  const secrets = structuredClone(credentials);
  secrets.madrid.METRICS_TOKEN = randomUUIDv7();
  secrets.madrid.OAUTH_ACCESS_TOKEN_TTL_SECONDS = String(ttl);
  const { mf, centre } = start({ secrets });
  t.after(() => mf.dispose());
  const a = centre("madrid");
  const cookie = await a.login();
  const resource = a.origin + "/api/auth/desktop";
  const { tokens } = await obtainTokens(
    {
      request: (path, init) =>
        mf.dispatchFetch(a.origin + path, {
          ...init,
          headers: { ...init.headers, origin: a.origin },
          redirect: "manual",
        }),
    },
    {
      clientId: "sob-desktop",
      scope: "desktop:sign-in",
      redirectUri: "http://127.0.0.1:63281/callback",
      cookie,
      resource,
    },
  );
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64url");
  const { deviceId } = await a.json("/api/auth/desktop/link", {
    method: "POST",
    cookie: "",
    headers: { authorization: "Bearer " + tokens.access_token },
    body: { publicKey, label: "Recepción" },
  });
  const issuedAt = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(32).toString("base64url");
  const proof = Buffer.from(
    ["citame-desktop-v1", resource, deviceId, "token", issuedAt, nonce].join("\n"),
  );
  const token = await a.json("/api/auth/desktop/token", {
    method: "POST",
    cookie: "",
    body: {
      deviceId,
      issuedAt,
      nonce,
      signature: sign(null, proof, pair.privateKey).toString("base64url"),
    },
  });
  const authorization = "Bearer " + token.access_token;
  const open = (id = "madrid", headers = {}) =>
    mf.dispatchFetch(centre(id).origin + "/api/sync/stream", {
      headers: { accept: "text/event-stream", authorization, ...headers },
    });
  const sockets = async () => {
    const r = await a.request("/_nileo/metrics", {
      headers: { authorization: "Bearer " + secrets.madrid.METRICS_TOKEN },
    });
    assert.equal(r.status, 200);
    return Number((await r.text()).match(/^sob_sync_websockets (\d+)$/m)[1]);
  };
  return { a, open, deviceId, sockets };
}

test("linked desktop SSE uses a hibernatable channel and closes when access is revoked", async (t) => {
  const { a, open, deviceId, sockets } = await desktopStream(t);
  assert.equal((await open("sevilla")).status, 401);
  assert.equal((await open("madrid", { upgrade: "websocket" })).status, 403);
  const stream = await open();
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  const reader = stream.body.getReader();
  try {
    const read = async () => {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      const message = new TextDecoder().decode(value);
      assert.match(message, /event: change/);
      return JSON.parse(message.match(/data: (.*)/)[1]);
    };
    const before = await read();
    assert.equal(await sockets(), 1);
    const pushed = await a.json("/api/sync/push", { method: "POST", body: stockUpdate() });
    const after = await read();
    assert.ok(after.seq > before.seq);
    assert.deepEqual(after, { seq: pushed.results[0].appliedSeq, generation: "initial" });
    assert.equal(
      (await a.request("/api/me/desktop-devices/" + deviceId, { method: "DELETE" })).status,
      204,
    );
    assert.equal((await reader.read()).done, true);
    assert.equal((await open()).status, 401);
  } finally {
    await reader.cancel();
  }
});

test("linked desktop SSE keeps active readers through bursts of concurrent changes", async (t) => {
  const { a, open, sockets } = await desktopStream(t);
  const readers = await Promise.all(
    Array.from({ length: 6 }, async () => {
      const stream = await open();
      assert.equal(stream.status, 200);
      return stream.body.getReader();
    }),
  );
  async function catchUp(reader, target) {
    let text = "";
    while (!text.includes(`id: ${target}\n`)) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "an active desktop lost its event stream");
      text += new TextDecoder().decode(value);
    }
  }
  try {
    for (const reader of readers) assert.equal((await reader.read()).done, false);
    for (let round = 0; round < 5; round++) {
      const pushes = await Promise.all(
        readers.map((_, i) =>
          a.json("/api/sync/push", { method: "POST", body: stockUpdate(`Laca ${round}-${i}`) }),
        ),
      );
      const head = Math.max(...pushes.map(({ results }) => results[0].appliedSeq));
      assert.ok(Number.isSafeInteger(head));
      await Promise.all(readers.map((reader) => catchUp(reader, head)));
      assert.equal(await sockets(), readers.length);
    }
  } finally {
    await Promise.all(readers.map((reader) => reader.cancel()));
  }
});

test("linked desktop SSE handles idle time, new changes and client disconnect", async (t) => {
  const { a, open, sockets } = await desktopStream(t);
  const stream = await open();
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.has("x-nileo-expires-at"), false);
  assert.match(stream.headers.get("cache-control"), /no-store/);
  const reader = stream.body.getReader();
  try {
    const text = async () => new TextDecoder().decode((await reader.read()).value);
    assert.match(await text(), /event: change/);
    assert.equal(await text(), ": ping\n\n");
    const { results } = await a.json("/api/sync/push", { method: "POST", body: stockUpdate() });
    assert.ok((await text()).includes("id: " + results[0].appliedSeq + "\n"));
  } finally {
    await reader.cancel();
  }
  const deadline = Date.now() + 20_000;
  while ((await sockets()) !== 0) {
    assert(Date.now() < deadline, "Disconnected desktop still subscribed");
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
});

test("an idle linked desktop SSE closes when its token expires", async (t) => {
  const { open } = await desktopStream(t, 5);
  const stream = await open();
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  try {
    assert.equal((await reader.read()).done, false);
    assert.equal((await reader.read()).done, true);
    assert.equal((await open()).status, 401);
  } finally {
    await reader.cancel();
  }
});

test("SSE preserves the fallback stream and stops sending cursors after sign-out", async (t) => {
  const { mf, centre } = start();
  t.after(() => mf.dispose());
  const a = centre("madrid");
  await a.login();
  const stream = await a.request("/api/sync/stream");
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /text\/event-stream/);
  const reader = stream.body.getReader();
  try {
    async function read() {
      let text = "";
      while (!text.includes("\n\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        text += new TextDecoder().decode(value);
      }
      assert.match(text, /event: change/);
      return JSON.parse(text.match(/data: (.*)/)[1]);
    }
    const before = await read();
    await a.json("/api/sync/push", { method: "POST", body: stockUpdate() });
    const after = await read();
    assert.ok(after.seq > before.seq);
    assert.equal(after.generation, "initial");
    await a.json("/api/auth/sign-out", { method: "POST", body: {} });
    const another = centre("madrid");
    await another.login();
    await another.json("/api/sync/push", { method: "POST", body: stockUpdate("Esmalte") });
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel();
  }
});

test("sessions and receipts survive cold starts, stale replicas are fenced", async (t) => {
  const persist = await mkdtemp(join(tmpdir(), "nileo-salon-"));
  t.after(() => rm(persist, { recursive: true, force: true }));
  const body = stockUpdate();
  const id = body.mutations[0].payload.id;
  const path = "/api/admin/inventory/products/" + id;
  let cookie;
  const first = start({ persist });
  try {
    const a = first.centre("madrid");
    cookie = await a.login();
    assert.equal(
      (await a.json("/api/sync/push", { method: "POST", body })).results[0].replayed,
      false,
    );
  } finally {
    await first.mf.dispose();
  }
  const secrets = structuredClone(credentials);
  delete secrets.madrid.OWNER_PASSWORD;
  delete secrets.madrid.OWNER_EMAIL;
  const second = start({ persist, secrets });
  try {
    const a = second.centre("madrid");
    assert.equal((await a.json(path, { cookie })).stockOnHand, 7);
    assert.equal(
      (await a.json("/api/sync/push", { method: "POST", body, cookie })).results[0].replayed,
      true,
    );
  } finally {
    await second.mf.dispose();
  }
  const centres = manifest.map((item) => ({ ...item, generation: "restored-2026" }));
  const third = start({ persist, secrets, centres });
  try {
    const a = third.centre("madrid");
    const result = await a.json("/api/sync/push", { method: "POST", cookie, body }, 409);
    assert.equal(result.error.code, "sync_generation_changed");
    assert.equal((await a.json("/api/sync/pull?since=0", { cookie })).generation, "restored-2026");
  } finally {
    await third.mf.dispose();
  }
});

test("the salon alarm delivers client verification using only its own mail credentials", async (t) => {
  const secrets = structuredClone(credentials);
  Object.assign(secrets.madrid, {
    NOTIFY_EMAIL_PROVIDER: "resend",
    NOTIFY_EMAIL_FROM: "Nileo <mail@madrid.example>",
    RESEND_API_KEY: crypto.randomUUID(),
    AUTH_REQUIRE_EMAIL_VERIFICATION: "true",
  });
  const calls = [];
  const sent = Promise.withResolvers();
  const { mf, centre } = start({
    secrets,
    outboundService: async (request) => {
      const args = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: await request.json(),
      };
      calls.push(args);
      sent.resolve(args);
      return Response.json({ id: crypto.randomUUID() });
    },
  });
  t.after(() => mf.dispose());
  const a = centre("madrid");
  const email = "salon-client@example.com";
  const signup = await a.request("/api/auth/sign-up/email", {
    method: "POST",
    body: {
      email,
      password: crypto.randomUUID(),
      name: "Client",
      callbackURL: "/account",
    },
  });
  assert.equal(signup.status, 200);
  assert.ok(!signup.headers.getSetCookie().some((line) => line.includes("session_token=")));
  const request = await sent.promise;
  assert.equal(request.url, "https://api.resend.com/emails");
  assert.equal(request.method, "POST");
  assert.ok(request.headers.get("authorization") === "Bearer " + secrets.madrid.RESEND_API_KEY);
  assert.match(request.headers.get("idempotency-key"), /^account-email-/);
  assert.deepEqual(request.body.to, [email]);
  assert.match(request.body.text, /https:\/\/madrid\.example\/api\/auth\/verify-email\?token=/);
  assert.ok(!request.body.text.includes("sevilla.example"));
  assert.equal(calls.length, 1);
});
