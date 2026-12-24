import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { bookingAccessSettings, salonSettings } from "@sob/db";
import {
  type ApiTest,
  type Fixtures,
  actor,
  json,
  MONDAY,
  seedFixtures,
  setupApiTest,
  TEST_SECRET,
} from "../../../test/helpers";
import { loadConfig } from "../../config";

const origin = "https://booking.example.org";
const second = "https://studio.example.org";
const api = "/booking/v1";
const mail: string[] = [];
const customer = { name: "Visitor", email: "visitor@example.org", locale: "en" };
let t: ApiTest;
let fixtures: Fixtures;

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "booking_routes",
    env: {
      NILEO_BOOKING_ORIGINS: `${origin}/, ${second},http://localhost:3000`,
      RATE_LIMIT_AUTH_MAX: "2",
    },
    deps: {
      turnstileFetch: async (url, init) => {
        expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
        const values = new URLSearchParams(String(init.body));
        const token = values.get("response");
        if (token === "down") throw new Error("offline");
        return Response.json({
          success: token !== "expired" && values.get("secret") === "secret_for_testing_only",
          hostname: token === "other" ? "wrong.example.org" : "booking.example.org",
          action: token === "different" ? "other" : "nileo_booking",
        });
      },
      emailProvider: {
        async send(message) {
          mail.push(message.text);
          return { messageId: "booking-test" };
        },
      },
    },
  });
}, 30000);
beforeEach(async () => {
  mail.length = 0;
  await t.reset();
  fixtures = await seedFixtures(t.db);
}, 30000);
afterAll(async () => {
  await t?.close();
});

const get = (path: string, headers: Record<string, string> = { origin }) =>
  t.app.request(api + path, { headers });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(api + path, {
    method: "POST",
    headers: { origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const preflight = (path: string, method: string, headers: string, site = origin) =>
  t.app.request(api + path, {
    method: "OPTIONS",
    headers: {
      origin: site,
      "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": headers,
    },
  });

test("booking access is off by default and invalid origin lists fail at startup", async () => {
  const base = { BETTER_AUTH_SECRET: TEST_SECRET, AUTH_REQUIRE_EMAIL_VERIFICATION: "false" };
  for (const value of [
    "*",
    "null",
    "https://*.example.org",
    "https://booking.example.org/path",
    "https://a@example.org",
    "http://booking.example.org",
    "https://example.org?",
    "https://example.org#x",
    "https://example.org/../",
  ]) {
    expect(() => loadConfig({ ...base, NILEO_BOOKING_ORIGINS: value })).toThrow(
      "NILEO_BOOKING_ORIGINS",
    );
  }
  expect(() =>
    loadConfig({ ...base, NILEO_BOOKING_ORIGINS: "http://localhost:3000", NODE_ENV: "production" }),
  ).toThrow("NILEO_BOOKING_ORIGINS");
  const off = await setupApiTest({ dbSuffix: "booking_off", env: { TRUSTED_ORIGINS: origin } });
  try {
    const response = await off.app.request(api + "/catalog", { headers: { origin } });
    expect(response.status).toBe(404);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(response.headers.get("cache-control")).toContain("no-store");
  } finally {
    await off.close();
  }
}, 30000);

test("only exact origins and scoped preflights are accepted, without credentialed CORS", async () => {
  const allowed = await preflight("/bookings", "POST", "authorization, content-type");
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(origin);
  expect(allowed.headers.get("vary")).toContain("Origin");
  expect(allowed.headers.has("access-control-allow-credentials")).toBe(false);
  expect(allowed.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
    "authorization",
  );
  for (const bad of [
    "null",
    "https://booking.example.org.attacker.test",
    "https://booking.example.org:444",
    "https://x.booking.example.org",
    origin + "/",
  ]) {
    for (const response of [
      await preflight("/code", "POST", "content-type", bad),
      await get("/catalog", { origin: bad }),
      await post("/code", customer, { origin: bad }),
    ]) {
      expect(response.status).toBe(403);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  }
  expect((await preflight("/code", "POST", "X-Operator")).status).toBe(403);
  expect((await preflight("/code", "DELETE", "content-type")).status).toBe(403);
  expect(
    (
      await t.app.request(api + "/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(customer),
      })
    ).status,
  ).toBe(403);
  expect(mail).toHaveLength(0);
  const admin = await t.app.request("/admin/settings", { method: "PUT", headers: { origin } });
  expect(admin.status).toBe(403);
  expect(admin.headers.has("access-control-allow-origin")).toBe(false);
});

test("malformed, non-JSON and oversized requests never dispatch email or reflect input", async () => {
  for (const [response, status] of [
    [await post("/code", customer, { "Content-Type": "text/plain" }), 415],
    [await post("/code", { ...customer, name: "x".repeat(9000) }), 413],
    [await post("/code", { ...customer, privateValue: "sensitive-custom-value" }), 400],
  ] as const) {
    expect(response.status).toBe(status);
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.text()).not.toContain("sensitive-custom-value");
  }
  expect(mail).toHaveLength(0);
});

test("pausing online bookings prevents code delivery but still authenticates status reads", async () => {
  await t.db.update(salonSettings).set({ onlineBookingEnabled: false });
  const paused = await post("/code", customer);
  expect(paused.status).toBe(409);
  expect(await paused.json()).toMatchObject({ error: { code: "online_booking_paused" } });
  expect(mail).toHaveLength(0);
  expect((await get("/bookings/" + crypto.randomUUID())).status).toBe(401);
});

test("email sends are limited by IP across addresses and allowed origins", async () => {
  for (let n = 0; n < 2; n++) {
    expect((await post("/code", { ...customer, email: `client${n}@example.org` })).ok).toBe(true);
  }
  const limit = await post("/code", customer, { origin: second });
  expect(limit.status).toBe(429);
  expect(limit.headers.get("retry-after")).toBeTruthy();
  expect(limit.headers.get("access-control-allow-origin")).toBe(second);
  expect(mail).toHaveLength(2);
});

test("a verified booking token stays bound to its storefront and cannot authorize account APIs", async () => {
  const catalog = await get("/catalog");
  expect(catalog.status).toBe(200);
  expect(catalog.headers.get("access-control-allow-origin")).toBe(origin);
  expect(catalog.headers.has("access-control-allow-credentials")).toBe(false);
  expect(catalog.headers.has("set-cookie")).toBe(false);
  expect((await get("/catalog", {})).ok).toBe(true);
  const serviceId = fixtures.haircutId;
  const slots = await get(`/slots?date=${MONDAY}&serviceId=${serviceId}`);
  const { staffId, startsAt } = (
    (await slots.json()) as { slots: { staffId: string; startsAt: string }[] }
  ).slots[0]!;
  const selection = { staffId, startsAt, serviceId };
  const { review } = (await (await post("/quote", selection)).json()) as { review: string };
  const input = {
    ...selection,
    review,
    requestId: crypto.randomUUID(),
    method: "cash",
    accepted: true,
  };
  const owner = await actor(t, "owner", "owner@example.org");
  expect((await post("/bookings", input, { cookie: owner.cookie })).status).toBe(401);
  const challenge = await post("/code", customer);
  const { challengeId } = (await challenge.json()) as { challengeId: string };
  const code = mail[0]?.match(/\b\d{6}\b/)?.[0];
  const verified = await post("/verify", { challengeId, code });
  expect(verified.headers.has("set-cookie")).toBe(false);
  const { token } = (await verified.json()) as { token: string };
  const authorization = "Bearer " + token;
  expect((await t.app.request("/me", { headers: { authorization } })).status).toBe(401);
  const result = await post("/bookings", input, { authorization });
  expect(result.status).toBe(201);
  expect(await result.json()).toMatchObject({
    id: input.requestId,
    state: "confirmed",
    form: null,
  });
  const path = "/bookings/" + input.requestId;
  expect((await get(path, { origin: second, authorization })).status).toBe(401);
  await t.db.update(salonSettings).set({ onlineBookingEnabled: false });
  const status = await get(path, { origin, authorization });
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ id: input.requestId, state: "confirmed" });
}, 30000);

test("owner can replace, clear and restore storefronts and enforce Turnstile before email", async () => {
  const path = "/admin/settings/booking-access";
  const owner = await actor(t, "owner", "manager@example.org");
  const staff = await actor(t, "staff", "member@example.org");
  const save = (data: unknown) => json(t.app, path, "PUT", data, owner.cookie);
  const secret = "secret_for_testing_only";
  const data = {
    revision: 0,
    origins: [origin],
    enabled: true,
    siteKey: "public_site_key",
    secret,
  };
  expect((await json(t.app, path, "GET", undefined, staff.cookie)).status).toBe(403);
  expect((await json(t.app, path, "PUT", data, staff.cookie)).status).toBe(403);
  expect((await save({ ...data, origins: ["https://*.example.org"] })).status).toBe(400);
  expect((await save({ ...data, secret: undefined })).status).toBe(400);
  const saved = await save(data);
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toContain(secret);
  expect(JSON.stringify(await t.db.select().from(bookingAccessSettings))).not.toContain(secret);
  expect(await (await json(t.app, path, "GET", undefined, owner.cookie)).text()).not.toContain(
    secret,
  );
  expect((await save(data)).status).toBe(409);
  expect((await get("/catalog", { origin: second })).status).toBe(403);
  const catalog = await get("/catalog");
  expect(await catalog.json()).toMatchObject({ turnstileSiteKey: data.siteKey });
  expect((await post("/code", customer)).status).toBe(403);
  expect(mail).toHaveLength(0);
  expect((await post("/code", { ...customer, turnstileToken: "valid" })).status).toBe(200);
  expect(mail).toHaveLength(1);
  expect((await save({ ...data, revision: 1, origins: [], secret: undefined })).ok).toBe(true);
  expect((await get("/catalog")).status).toBe(404);
  expect((await save({ revision: 2, origins: null, enabled: false, siteKey: "" })).ok).toBe(true);
  expect((await get("/catalog", { origin: second })).status).toBe(200);
}, 30000);

for (const [token, status] of [
  ["expired", 403],
  ["other", 403],
  ["different", 403],
  ["down", 503],
] as const) {
  test("Turnstile fails closed before dispatching email: " + token, async () => {
    const owner = await actor(t, "owner", "manager@example.org");
    const saved = await json(
      t.app,
      "/admin/settings/booking-access",
      "PUT",
      {
        revision: 0,
        origins: null,
        enabled: true,
        siteKey: "public_site_key",
        secret: "secret_for_testing_only",
      },
      owner.cookie,
    );
    expect(saved.status).toBe(200);
    expect((await post("/code", { ...customer, turnstileToken: token })).status).toBe(status);
    expect(mail).toHaveLength(0);
  });
}
