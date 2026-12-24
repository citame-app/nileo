import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  appointmentSchema,
  DESKTOP_CLIENT_ID,
  errorResponseSchema,
  pushDataSchema,
  pushDeviceListSchema,
  pushDeviceSchema,
  pushPreferencesSchema,
  pushStatusSchema,
} from "@sob/contracts";
import { desktopDevice, oauthConsent, pushDevice, pushJob, staffProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import { decodeJwt, decodeProtectedHeader } from "jose";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { loadPrincipal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Http2Request, Http2Response } from "./providers";
import { registerPushDevice } from "./service";
import { createPushWorker } from "./worker";

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const p8 = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const TOKEN_URI = "https://oauth2.example.test/token";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let ana: Actor;
let bea: Actor;
let client: Actor;

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "push",
    env: {
      FCM_SERVICE_ACCOUNT: JSON.stringify({
        type: "service_account",
        project_id: "citame-test",
        private_key_id: "kid-1",
        private_key: rsa,
        client_email: "push@citame-test.iam.gserviceaccount.com",
        token_uri: TOKEN_URI,
      }),
      APNS_KEY: p8,
      APNS_KEY_ID: "ABCDE12345",
      APNS_TEAM_ID: "TEAM123456",
      APNS_ENVIRONMENT: "sandbox",
    },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  [owner, ana, bea, client] = await Promise.all([
    actor(t, "owner", "push-owner@test.local"),
    actor(t, "staff", "push-ana@test.local", { staffProfileId: f.anaId }),
    actor(t, "staff", "push-bea@test.local", { staffProfileId: f.beaId }),
    actor(t, "client", "push-client@test.local"),
  ]);
});

const FCM_TOKEN = `fcm-${"a".repeat(70)}:APA91b${"B".repeat(100)}`;
const fcmToken = (n: number) => `${FCM_TOKEN}${n}`;
const apnsToken = (n: number) => n.toString(16).padStart(64, "0");
const code = async (res: Response) => errorResponseSchema.parse(await res.json()).error.code;
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, `/me${path}`, method, body, who?.cookie);
async function register(
  who: Actor,
  body: { platform: string; provider: string; token: string; locale: string; appDeviceId?: string },
  id: string = crypto.randomUUID(),
) {
  const res = await call(who, `/push-devices/${id}`, "PUT", body);
  expect(res.status, await res.clone().text()).toBeOneOf([200, 201]);
  return pushDeviceSchema.parse(await res.json());
}
const android = (who: Actor, n: number, locale = "en") =>
  register(who, { platform: "android", provider: "fcm", token: fcmToken(n), locale });
const iphone = (who: Actor, n: number, provider = "apns") =>
  register(who, {
    platform: "ios",
    provider,
    token: provider === "apns" ? apnsToken(n) : fcmToken(n),
    locale: "en",
  });

async function book(startsAt = MONDAY_0900) {
  const res = await json(
    t.app,
    "/appointments",
    "POST",
    { staffId: f.anaId, serviceIds: [f.haircutId], startsAt },
    client.cookie,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  return appointmentSchema.parse(await res.json());
}
const jobs = () => t.db.select().from(pushJob);

describe("push device endpoints", () => {
  test("need a session and refuse client accounts", async () => {
    expect((await call(null, "/push-devices")).status).toBe(401);
    for (const [path, method, body] of [
      ["/push-status", "GET"],
      ["/push-devices", "GET"],
      [
        `/push-devices/${crypto.randomUUID()}`,
        "PUT",
        { platform: "android", provider: "fcm", token: fcmToken(1), locale: "en" },
      ],
      [`/push-devices/${crypto.randomUUID()}`, "DELETE"],
      ["/push-preferences", "GET"],
      ["/push-preferences", "PUT", { kinds: { new: false } }],
    ] as const) {
      const res = await call(client, path, method, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await code(res)).toBe("forbidden");
    }
  });

  test("report which providers the server can use", async () => {
    const res = await call(ana, "/push-status");
    expect(res.status).toBe(200);
    expect(pushStatusSchema.parse(await res.json())).toEqual({ fcm: true, apns: true });
  });

  test("register, refresh, list and remove a device without echoing the token", async () => {
    const id = crypto.randomUUID();
    const first = await call(ana, `/push-devices/${id}`, "PUT", {
      platform: "android",
      provider: "fcm",
      token: fcmToken(1),
      locale: "es",
    });
    expect(first.status).toBe(201);
    expect(pushDeviceSchema.parse(await first.json())).toMatchObject({
      id,
      platform: "android",
      provider: "fcm",
      locale: "es-ES",
      disabledAt: null,
    });
    const again = await call(ana, `/push-devices/${id}`, "PUT", {
      platform: "android",
      provider: "fcm",
      token: fcmToken(2),
      locale: "en",
    });
    expect(again.status).toBe(200);
    const listed = await call(ana, "/push-devices");
    const body = await listed.json();
    expect(JSON.stringify(body)).not.toContain(fcmToken(2));
    expect(pushDeviceListSchema.parse(body).devices).toEqual([
      expect.objectContaining({ id, locale: "en" }),
    ]);
    const [row] = await t.db.select().from(pushDevice).where(eq(pushDevice.id, id));
    expect(row?.token).toBe(fcmToken(2));
    // Another account cannot remove it; the owner of the device can, and repeating is harmless.
    expect((await call(bea, `/push-devices/${id}`, "DELETE")).status).toBe(204);
    expect(await t.db.select().from(pushDevice)).toHaveLength(1);
    expect((await call(ana, `/push-devices/${id}`, "DELETE")).status).toBe(204);
    expect((await call(ana, `/push-devices/${id}`, "DELETE")).status).toBe(204);
    expect(
      pushDeviceListSchema.parse(await (await call(ana, "/push-devices")).json()).devices,
    ).toEqual([]);
  });

  test("validate tokens per provider and the platforms each provider reaches", async () => {
    const id = crypto.randomUUID();
    for (const body of [
      { platform: "android", provider: "fcm", token: "short", locale: "en" },
      { platform: "android", provider: "fcm", token: `${fcmToken(1)} <script>`, locale: "en" },
      { platform: "ios", provider: "apns", token: "zz".repeat(32), locale: "en" },
      { platform: "ios", provider: "apns", token: "abc", locale: "en" },
      { platform: "android", provider: "apns", token: apnsToken(1), locale: "en" },
      { platform: "linux", provider: "fcm", token: fcmToken(1), locale: "en" },
      { platform: "ios", provider: "apns", token: apnsToken(1), locale: "fr" },
      { platform: "ios", provider: "apns", token: apnsToken(1), locale: "en", extra: true },
    ]) {
      const res = await call(ana, `/push-devices/${id}`, "PUT", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(ana, "/push-devices/not-a-uuid", "PUT", {})).status).toBe(400);
    const upper = await register(ana, {
      platform: "ios",
      provider: "apns",
      token: "AB".repeat(32),
      locale: "en",
    });
    const [row] = await t.db.select().from(pushDevice).where(eq(pushDevice.id, upper.id));
    expect(row?.token).toBe("ab".repeat(32));
  });

  test("a token registered again moves to the newest device and account", async () => {
    const first = await android(ana, 1);
    const second = await android(bea, 1);
    const rows = await t.db.select().from(pushDevice);
    expect(rows.map((r) => [r.id, r.userId])).toEqual([[second.id, bea.userId]]);
    expect(first.id).not.toBe(second.id);
  });

  test("registration is refused when the server has no such provider", async () => {
    const principal = await loadPrincipal(t.db, ana.userId);
    if (!principal) throw new Error("principal");
    const attempt = registerPushDevice(t.db, principal, { fcm: undefined }, crypto.randomUUID(), {
      platform: "android",
      provider: "fcm",
      token: fcmToken(1),
      locale: "en",
    }).catch((error: unknown) => error);
    expect(await attempt).toBeInstanceOf(DomainError);
    expect(((await attempt) as DomainError).code).toBe("invalid_state");
  });
});

describe("push preferences", () => {
  test("every inbox kind is on by default and each can be switched", async () => {
    const res = await call(ana, "/push-preferences");
    expect(pushPreferencesSchema.parse(await res.json())).toEqual({
      kinds: { new: true, rescheduled: true, cancelled: true },
    });
    const changed = await call(ana, "/push-preferences", "PUT", { kinds: { cancelled: false } });
    expect(changed.status).toBe(200);
    expect(pushPreferencesSchema.parse(await changed.json()).kinds).toEqual({
      new: true,
      rescheduled: true,
      cancelled: false,
    });
    await call(ana, "/push-preferences", "PUT", { kinds: { cancelled: true, new: false } });
    expect(
      pushPreferencesSchema.parse(await (await call(ana, "/push-preferences")).json()).kinds,
    ).toEqual({ new: false, rescheduled: true, cancelled: true });
    // Preferences are per account.
    expect(
      pushPreferencesSchema.parse(await (await call(bea, "/push-preferences")).json()).kinds.new,
    ).toBe(true);
  });

  test("reject unknown kinds and empty changes", async () => {
    expect((await call(ana, "/push-preferences", "PUT", { kinds: {} })).status).toBe(400);
    expect((await call(ana, "/push-preferences", "PUT", { kinds: { other: true } })).status).toBe(
      400,
    );
    expect((await call(ana, "/push-preferences", "PUT", { kinds: { new: "no" } })).status).toBe(
      400,
    );
  });
});

describe("inbox notices enqueue push jobs", () => {
  test("for the accounts that see the notice, on active devices, for enabled kinds", async () => {
    const ownerPhone = await android(owner, 1);
    const anaPhone = await iphone(ana, 2);
    const anaOld = await android(ana, 3);
    await t.db
      .update(pushDevice)
      .set({ disabledAt: new Date() })
      .where(eq(pushDevice.id, anaOld.id));
    await android(bea, 4); // Bea only sees her own calendar.
    const booking = await book();
    const queued = await jobs();
    expect(queued.map((j) => j.deviceId).sort()).toEqual([ownerPhone.id, anaPhone.id].sort());
    expect(queued.every((j) => j.kind === "new" && j.appointmentId === booking.id)).toBe(true);
    expect(queued.every((j) => j.status === "pending")).toBe(true);

    // Switching a kind off stops new jobs of that kind for that account only.
    await call(owner, "/push-preferences", "PUT", { kinds: { cancelled: false } });
    const res = await json(
      t.app,
      `/appointments/${booking.id}`,
      "PATCH",
      { version: booking.version, status: "cancelled" },
      client.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const cancelled = (await jobs()).filter((j) => j.kind === "cancelled");
    expect(cancelled.map((j) => j.deviceId)).toEqual([anaPhone.id]);
  });

  test("staff who see every calendar get them; the person who made the change does not", async () => {
    const ownerPhone = await android(owner, 1);
    const anaPhone = await android(ana, 2);
    const beaPhone = await android(bea, 3);
    await t.db
      .update(staffProfile)
      .set({ accessPreset: "receptionist" })
      .where(eq(staffProfile.id, f.beaId));
    const booking = await book();
    expect((await jobs()).map((j) => j.deviceId).sort()).toEqual(
      [ownerPhone.id, anaPhone.id, beaPhone.id].sort(),
    );
    const moved = await json(
      t.app,
      `/appointments/${booking.id}`,
      "PATCH",
      { version: booking.version, startsAt: "2026-03-09T15:00:00.000Z" },
      owner.cookie,
    );
    expect(moved.status, await moved.clone().text()).toBe(200);
    const rescheduled = (await jobs()).filter((j) => j.kind === "rescheduled");
    expect(rescheduled.map((j) => j.deviceId).sort()).toEqual([anaPhone.id, beaPhone.id].sort());
  });

  test("a device linked to a revoked app device gets nothing", async () => {
    async function link(who: Actor) {
      const grantId = crypto.randomUUID();
      await t.db.insert(oauthConsent).values({
        id: grantId,
        clientId: DESKTOP_CLIENT_ID,
        userId: who.userId,
        scopes: ["openid"],
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const [device] = await t.db
        .insert(desktopDevice)
        .values({
          userId: who.userId,
          grantId,
          enrollmentId: crypto.randomUUID(),
          publicKey: "test",
          label: "Phone",
        })
        .returning();
      if (!device) throw new Error("link");
      return device.id;
    }
    const appDeviceId = await link(ana);
    const foreign = await link(bea);
    const refused = await call(ana, `/push-devices/${crypto.randomUUID()}`, "PUT", {
      platform: "android",
      provider: "fcm",
      token: fcmToken(9),
      locale: "en",
      appDeviceId: foreign,
    });
    expect(refused.status).toBe(400);
    const phone = await register(ana, {
      platform: "android",
      provider: "fcm",
      token: fcmToken(1),
      locale: "en",
      appDeviceId,
    });
    await book();
    expect((await jobs()).map((j) => j.deviceId)).toEqual([phone.id]);
    await t.db
      .update(desktopDevice)
      .set({ revokedAt: new Date() })
      .where(eq(desktopDevice.id, appDeviceId));
    await book("2026-03-09T16:00:00.000Z");
    expect(await jobs()).toHaveLength(1);
  });

  test("changes that do not reach the inbox enqueue nothing", async () => {
    await android(owner, 1);
    const booking = await book();
    const before = (await jobs()).length;
    const res = await json(
      t.app,
      `/appointments/${booking.id}`,
      "PATCH",
      { version: booking.version, notes: "Bring the colour chart" },
      ana.cookie,
    );
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await jobs()).toHaveLength(before);
  });
});

/** Fake FCM and Google token endpoint: records every request, answers from `fcmReply`. */
function fakeNetwork() {
  const fetches: { url: string; init: RequestInit }[] = [];
  const apns: Http2Request[] = [];
  let fcmReply: () => Response = () => Response.json({ name: "projects/citame-test/messages/0:1" });
  let apnsReply: () => Http2Response = () => ({
    status: 200,
    headers: { "apns-id": "apns-1" },
    body: "",
  });
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    fetches.push({ url: String(url), init: init ?? {} });
    if (String(url) === TOKEN_URI)
      return Response.json({ access_token: "ya29.test", expires_in: 3599 });
    return fcmReply();
  }) as typeof fetch;
  const apnsFake = async (request: Http2Request) => {
    apns.push(request);
    return apnsReply();
  };
  return {
    fetches,
    apns,
    transports: { fetch: fetchFake, apns: apnsFake },
    replyFcm: (reply: () => Response) => {
      fcmReply = reply;
    },
    replyApns: (reply: () => Http2Response) => {
      apnsReply = reply;
    },
  };
}
const worker = (net: ReturnType<typeof fakeNetwork>, push = t.config.notifications.push) =>
  createPushWorker({
    db: t.db,
    config: { ...t.config.notifications, push },
    transports: net.transports,
    log: () => {},
    random: () => 1,
  });

describe("the push worker", () => {
  test("sends Android and iOS FCM messages with the text and ids only", async () => {
    const phone = await android(ana, 1, "es-ES");
    const iosFcm = await iphone(ana, 2, "fcm");
    const booking = await book();
    const net = fakeNetwork();
    expect(await worker(net).runOnce()).toBe(2);

    const tokenCalls = net.fetches.filter((r) => r.url === TOKEN_URI);
    expect(tokenCalls).toHaveLength(1); // The access token is cached between sends.
    const form = new URLSearchParams(String(tokenCalls[0]?.init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const assertion = form.get("assertion") ?? "";
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: "RS256", kid: "kid-1" });
    expect(decodeJwt(assertion)).toMatchObject({
      iss: "push@citame-test.iam.gserviceaccount.com",
      aud: TOKEN_URI,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
    });

    const sends = net.fetches.filter((r) => r.url !== TOKEN_URI);
    expect(sends).toHaveLength(2);
    for (const send of sends) {
      expect(send.url).toBe("https://fcm.googleapis.com/v1/projects/citame-test/messages:send");
      expect((send.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.test");
    }
    const bodies = sends.map((s) => JSON.parse(String(s.init.body)).message);
    const toAndroid = bodies.find((b) => b.token === fcmToken(1));
    const toIos = bodies.find((b) => b.token === fcmToken(2));
    const [notice] = (await jobs()).filter((j) => j.deviceId === phone.id);
    const data = {
      type: "calendar_notice",
      kind: "new",
      noticeId: notice?.noticeId,
      appointmentId: booking.id,
    };
    expect(pushDataSchema.parse(toAndroid.data)).toEqual(data as never);
    expect(toAndroid.notification).toBeUndefined();
    expect(toAndroid.android.notification.title).toBe("¡Tienes una cita nueva!");
    expect(toAndroid.android.notification.body).toContain("push-client");
    expect(toAndroid.android.notification.body).toContain("Haircut");
    expect(toAndroid.android.notification.tag).toBe(notice?.noticeId);
    expect(toAndroid.apns).toBeUndefined();
    expect(toIos.data).toEqual(data);
    expect(toIos.android).toBeUndefined();
    expect(toIos.apns.payload.aps).toMatchObject({
      alert: { title: "You have a new appointment!" },
      "thread-id": "calendar-notice-new",
    });
    expect(toIos.apns.headers["apns-collapse-id"]).toBe(notice?.noticeId);
    // Client personal data stays inside the visible text: no email, no ids beyond the notice.
    expect(JSON.stringify(bodies)).not.toContain("push-client@test.local");

    const done = await jobs();
    expect(done.map((j) => j.status)).toEqual(["sent", "sent"]);
    expect(done.find((j) => j.deviceId === iosFcm.id)?.providerMessageId).toBe(
      "projects/citame-test/messages/0:1",
    );
  });

  test("sends APNs requests with token auth to the configured environment", async () => {
    const phone = await iphone(ana, 7);
    const booking = await book();
    const net = fakeNetwork();
    expect(await worker(net).runOnce()).toBe(1);
    expect(net.apns).toHaveLength(1);
    const [request] = net.apns;
    expect(request?.origin).toBe("https://api.sandbox.push.apple.com");
    expect(request?.path).toBe(`/3/device/${apnsToken(7)}`);
    expect(request?.headers).toMatchObject({
      "apns-topic": "app.citame",
      "apns-push-type": "alert",
      "apns-priority": "10",
    });
    const jwt = (request?.headers.authorization ?? "").replace(/^bearer /, "");
    expect(decodeProtectedHeader(jwt)).toMatchObject({ alg: "ES256", kid: "ABCDE12345" });
    expect(decodeJwt(jwt).iss).toBe("TEAM123456");
    const body = JSON.parse(request?.body ?? "{}");
    const [job] = await jobs();
    expect(request?.headers["apns-collapse-id"]).toBe(job?.noticeId);
    expect(body).toEqual({
      aps: {
        alert: {
          title: "You have a new appointment!",
          body: expect.stringContaining("push-client"),
        },
        sound: "default",
        "thread-id": "calendar-notice-new",
      },
      type: "calendar_notice",
      kind: "new",
      noticeId: job?.noticeId,
      appointmentId: booking.id,
    });
    expect(job).toMatchObject({ deviceId: phone.id, status: "sent", providerMessageId: "apns-1" });
  });

  test("an invalid token disables the device and ends the job", async () => {
    const fcmPhone = await android(ana, 1);
    const applePhone = await iphone(ana, 2);
    await book();
    const net = fakeNetwork();
    net.replyFcm(() =>
      Response.json(
        {
          error: {
            code: 404,
            status: "NOT_FOUND",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        },
        { status: 404 },
      ),
    );
    net.replyApns(() => ({ status: 410, headers: {}, body: '{"reason":"Unregistered"}' }));
    await worker(net).runOnce();
    const devices = await t.db.select().from(pushDevice);
    for (const id of [fcmPhone.id, applePhone.id])
      expect(devices.find((d) => d.id === id)?.disabledAt).toBeInstanceOf(Date);
    expect((await jobs()).map((j) => j.status)).toEqual(["failed", "failed"]);
    // A disabled device gets no new jobs until the app registers it again.
    await book("2026-03-09T16:00:00.000Z");
    expect(await jobs()).toHaveLength(2);
    const again = await android(ana, 1);
    expect(again.disabledAt).toBeNull();
  });

  test("a bad APNs device token disables the device", async () => {
    const phone = await iphone(ana, 3);
    await book();
    const net = fakeNetwork();
    net.replyApns(() => ({ status: 400, headers: {}, body: '{"reason":"BadDeviceToken"}' }));
    await worker(net).runOnce();
    const [row] = await t.db.select().from(pushDevice).where(eq(pushDevice.id, phone.id));
    expect(row?.disabledReason).toBe("apns_BadDeviceToken");
  });

  test("transient errors are retried with backoff, up to the attempt limit", async () => {
    await android(ana, 1);
    await book();
    const net = fakeNetwork();
    net.replyFcm(() => Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 }));
    const started = Date.now();
    await worker(net).runOnce();
    const [job] = await jobs();
    expect(job).toMatchObject({ status: "pending", attempts: 1, lastError: "fcm_503" });
    expect(job?.scheduledFor.getTime()).toBeGreaterThanOrEqual(
      started + t.config.notifications.backoffBaseSeconds * 1000 - 1000,
    );
    const [device] = await t.db.select().from(pushDevice);
    expect(device?.disabledAt).toBeNull();
    // At the last attempt the job is dead-lettered instead.
    await t.db
      .update(pushJob)
      .set({ scheduledFor: new Date(0), attempts: t.config.notifications.maxAttempts - 1 });
    await worker(net).runOnce();
    expect((await jobs())[0]?.status).toBe("failed");
  });

  test("an unconfigured server sends nothing and skips the jobs", async () => {
    await android(ana, 1);
    await iphone(ana, 2);
    await book();
    const net = fakeNetwork();
    expect(await worker(net, {}).runOnce()).toBe(2);
    expect(net.fetches).toHaveLength(0);
    expect(net.apns).toHaveLength(0);
    expect((await jobs()).map((j) => [j.status, j.lastError])).toEqual([
      ["skipped", "provider_disabled"],
      ["skipped", "provider_disabled"],
    ]);
  });

  test("checks again when sending: a kind switched off or a removed device sends nothing", async () => {
    await android(ana, 1);
    const gone = await android(ana, 2);
    await book();
    await call(ana, "/push-preferences", "PUT", { kinds: { new: false } });
    await call(ana, `/push-devices/${gone.id}`, "DELETE");
    const net = fakeNetwork();
    await worker(net).runOnce();
    expect(net.fetches.filter((r) => r.url !== TOKEN_URI)).toHaveLength(0);
    expect((await jobs()).map((j) => j.lastError)).toEqual(["kind_disabled"]);
  });
});
