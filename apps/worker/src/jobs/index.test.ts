import { expect, test } from "bun:test";
import {
  accountEmailOutbox,
  appointment,
  checkout,
  checkoutPayment,
  clientProfile,
  cloudClient,
  cloudVisit,
  giftCard,
  integrationApiKey,
  marketingCampaign,
  marketingConsent,
  marketingDelivery,
  paymentHook,
  paymentHookDelivery,
  reminder,
  retailProduct,
  salonSettings,
  staffProfile,
  stockLot,
  user,
} from "@sob/db";
import { enqueueAccountEmail } from "../../../api/src/auth/outbox";
import { loadConfig } from "../../../api/src/config";
import { sealHookSecret, verifyHook } from "../../../api/src/modules/commerce/hook-request";
import { giftCode, giftCodeHash } from "../../../api/src/modules/gift-cards/code";
import { FakeEmailProvider } from "../../../api/src/notifications/providers/fake";
import {
  TransientProviderError,
  UnknownDeliveryError,
} from "../../../api/src/notifications/providers/types";
import { createWorkerDb } from "../database";
import { sqliteStorage } from "../database/fixture.test-support";
import { schemaDDL } from "../schema";
import { salonDeadlines } from "./deadlines";
import { createSalonJobs } from "./index";
import { testStorage } from "./test-storage";

const config = loadConfig({
  BETTER_AUTH_SECRET: "salon-jobs-test-account-secret-0123456789",
  NOTIFY_WORKER_ENABLED: "true",
  NOTIFY_EMAIL_PROVIDER: "smtp",
  SMTP_URL: "smtp://unused.invalid",
  MAINTENANCE_ENABLED: "false",
});
const letter = {
  kind: "verify_email",
  to: "customer@example.test",
  url: "https://salon.example.test/verify?token=private",
  locale: "en",
  expiresInMinutes: 60,
  idempotencyKey: "verify-1",
} as const;

function fixture() {
  const local = sqliteStorage();
  local.db.exec(schemaDDL.join(";\n"));
  const salon = testStorage(undefined, local.db);
  const db = createWorkerDb(local, () => {});
  const email = new FakeEmailProvider();
  const options = {
    db,
    storage: salon.storage,
    now: () => new Date(salon.now()),
    config,
    providers: { email, sms: null },
  };
  return {
    ...salon,
    db,
    email,
    options,
    create: () => createSalonJobs(options),
    sqlite: local.db,
    [Symbol.dispose]: () => local[Symbol.dispose](),
  };
}

test("all job sources are valid on the salon schema and an empty salon stays asleep", async () => {
  using salon = fixture();
  const deadlines = salonDeadlines(salon.storage.sql, salon.now, {
    warningDays: 30,
    invoiceLimit: 40_000,
    hookRetentionDays: 30,
  });
  const { aeat, ...remaining } = deadlines;
  for (const [name, next] of Object.entries(remaining)) expect(next(null), name).toBeNull();
  expect(aeat("test")).toBeNull();
  expect(await salon.create().schedule()).toBeNull();
  await salon.create().alarm();
  expect(salon.next()).toBeNull();
});

test("a replacement alarm retries encrypted account mail using one provider key", async () => {
  using salon = fixture();
  const now = salon.options.now();
  const enqueue = () =>
    enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, { now });
  expect(await enqueue()).toBe("queued");
  expect(await enqueue()).toBe("duplicate");
  salon.email.failNext(1, new TransientProviderError("secret-token"));
  await salon.create().schedule();
  salon.fire();
  await salon.create().alarm();
  const [delayed] = await salon.db.select().from(accountEmailOutbox);
  expect(delayed?.status).toBe("pending");
  expect(delayed?.lastError).toBe("delivery_retry");
  expect(salon.next()).toBe(delayed!.scheduledFor.getTime());
  expect(salon.next()).toBeGreaterThan(salon.now());
  salon.fire();
  await salon.create().alarm();
  await salon.create().alarm();
  expect(salon.next()).toBeNull();
  expect(salon.email.calls.map((mail) => mail.idempotencyKey)).toEqual([
    `account-email-${delayed?.id}`,
    `account-email-${delayed?.id}`,
  ]);
  expect(salon.email.delivered.size).toBe(1);
  expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([
    { status: "sent", payload: "", attempts: 2 },
  ]);
});

async function visit(salon: ReturnType<typeof fixture>) {
  const [staff] = await salon.db.insert(staffProfile).values({ displayName: "Ana" }).returning();
  const [client] = await salon.db
    .insert(clientProfile)
    .values({ name: "Customer", email: letter.to })
    .returning();
  await salon.db.insert(salonSettings).values({ name: "Nileo", timezone: "Europe/Madrid" });
  const [booked] = await salon.db
    .insert(appointment)
    .values({
      clientId: client!.id,
      staffId: staff!.id,
      startsAt: new Date(salon.now() + 86_400_000),
      endsAt: new Date(salon.now() + 90_000_000),
    })
    .returning();
  return booked!.id;
}

test("the reminder wakes at its deadline and never repeats after a duplicate alarm", async () => {
  using salon = fixture();
  const appointmentId = await visit(salon);
  const scheduledFor = new Date(salon.now() + 300_123);
  const [row] = await salon.db
    .insert(reminder)
    .values({
      appointmentId,
      appointmentVersion: 1,
      kind: "reminder_2h",
      channel: "email",
      scheduledFor,
    })
    .returning();
  expect(await salon.create().schedule()).toBe(scheduledFor.getTime());
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(0);
  salon.fire();
  await salon.create().alarm();
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(1);
  expect(salon.email.calls[0]).toMatchObject({ to: letter.to, idempotencyKey: row?.id });
  expect(await salon.db.select().from(reminder)).toMatchObject([{ status: "sent", attempts: 1 }]);
  expect(salon.next()).toBeNull();
});

test("an interrupted non-idempotent dispatch is never sent twice", async () => {
  using salon = fixture();
  const appointmentId = await visit(salon);
  const lockedUntil = new Date(salon.now() + 120_000);
  await salon.db.insert(reminder).values({
    appointmentId,
    appointmentVersion: 1,
    kind: "confirmation",
    channel: "email",
    scheduledFor: salon.options.now(),
    lockedUntil,
    lockedBy: "old-worker",
    status: "processing",
    attempts: 1,
    lastError: "delivery_unknown",
  });
  expect(await salon.create().schedule()).toBe(lockedUntil.getTime() + 1);
  salon.fire();
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(0);
  expect(await salon.db.select().from(reminder)).toMatchObject([
    { status: "failed", lastError: "delivery_unknown" },
  ]);
  expect(salon.next()).toBeNull();
});

test.each([true, false])(
  "a lost acknowledgement suppresses duplicates when the next provider needs a marker (%s)",
  async (requiresMarker) => {
    using salon = fixture();
    const email = Object.assign(salon.email, { requiresDispatchMarker: true });
    await enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, {
      now: salon.options.now(),
    });
    email.beforeDeliver = () => {
      salon.sqlite.exec(`CREATE TRIGGER lose_reply BEFORE UPDATE ON account_email_outbox
      BEGIN SELECT RAISE(ABORT, 'process interrupted'); END`);
    };
    await salon.create().alarm();
    expect(email.calls).toHaveLength(1);
    expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([
      { status: "processing" },
    ]);
    salon.sqlite.exec("DROP TRIGGER lose_reply");
    email.requiresDispatchMarker = requiresMarker;
    salon.fire();
    await salon.create().alarm();
    expect(email.calls).toHaveLength(1);
    expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([
      { status: "failed", payload: "", attempts: 2 },
    ]);
    expect(salon.next()).toBeNull();
  },
);

test("only explicit temporary rejections permit another non-idempotent account send", async () => {
  using salon = fixture();
  const email = Object.assign(salon.email, { requiresDispatchMarker: true });
  await enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, {
    now: salon.options.now(),
  });
  email.failNext(1, new TransientProviderError("throttled"));
  await salon.create().alarm();
  salon.fire();
  email.failNext(1, new UnknownDeliveryError("unconfirmed"));
  await salon.create().alarm();
  expect(email.calls).toHaveLength(2);
  expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([
    { status: "failed", payload: "", attempts: 2 },
  ]);
  expect(salon.next()).toBeNull();
});

async function owner(salon: ReturnType<typeof fixture>) {
  await salon.db.insert(user).values({
    id: "owner",
    role: "owner",
    email: "owner@example.test",
    emailVerified: true,
    name: "Owner",
  });
}

test("stock and gifts enqueue once on the correct local dates across daylight saving time", async () => {
  using salon = fixture();
  await owner(salon);
  await salon.db.insert(salonSettings).values({ name: "Nileo", timezone: "Europe/Madrid" });
  const [product] = await salon.db
    .insert(retailProduct)
    .values({
      name: "Shampoo",
      sku: "B001",
      priceCents: 1000,
      stockOnHand: 1,
      idempotencyKey: "p",
      requestHash: "p",
    })
    .returning();
  await salon.db.insert(stockLot).values({
    productId: product!.id,
    receivedQuantity: 1,
    quantity: 1,
    expiresOn: "2026-04-28",
  });
  const id = crypto.randomUUID();
  const code = giftCode(config.auth.secret, id, "nonce");
  await salon.db.insert(giftCard).values({
    id,
    codeNonce: "nonce",
    codeHash: giftCodeHash(code),
    codeLast4: code.slice(-4),
    amountCents: 2000,
    balanceCents: 2000,
    idempotencyKey: "g",
    requestHash: "g",
    status: "active",
    recipientName: "Marta",
    recipientEmail: letter.to,
    sendOn: "2026-03-30",
  });
  expect(await salon.create().schedule()).toBe(Date.parse("2026-03-28T23:00:00Z"));
  salon.fire();
  await salon.create().alarm();
  expect(salon.next()).toBe(salon.now());
  salon.fire();
  await salon.create().alarm();
  expect(salon.email.calls.map((mail) => mail.to)).toEqual(["owner@example.test"]);
  expect(salon.next()).toBe(Date.parse("2026-03-29T22:00:00Z"));
  salon.fire();
  await salon.create().alarm();
  salon.fire();
  await salon.create().alarm();
  await salon.create().alarm();
  expect(salon.email.calls.map((mail) => mail.to)).toEqual(["owner@example.test", letter.to]);
  expect(salon.email.calls[1]?.text).toContain(code);
  expect(salon.next()).toBeNull();
});

async function cloudAppointment(salon: ReturnType<typeof fixture>) {
  const id = await visit(salon);
  await owner(salon);
  const [client] = await salon.db.select().from(clientProfile);
  const [key] = await salon.db
    .insert(integrationApiKey)
    .values({
      name: "Cloud",
      prefix: "test",
      cloud: true,
      keyHash: "ab".repeat(32),
      scopes: [],
      createdBy: "owner",
    })
    .returning();
  await salon.db.insert(cloudClient).values({ subject: "client", clientId: client!.id });
  await salon.db
    .insert(cloudVisit)
    .values({ appointmentId: id, subject: "client", keyId: key!.id });
  return { id, keyId: key!.id };
}

test("Nileo Cloud waits for acknowledgement and retries only the undelivered version", async () => {
  using salon = fixture();
  const { id } = await cloudAppointment(salon);
  const received: unknown[] = [];
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      received.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: received.length === 1 ? 503 : 204 });
    },
    { preconnect: fetch.preconnect },
  );
  const create = () => createSalonJobs({ ...salon.options, fetch: request });
  await create().alarm();
  expect(salon.next()).toBe(salon.now() + 15_000);
  await create().alarm();
  expect(received).toHaveLength(1);
  salon.fire();
  await create().alarm();
  await create().alarm();
  expect(received).toMatchObject([
    { id, version: 1 },
    { id, version: 1 },
  ]);
  expect(await salon.db.select().from(cloudVisit)).toMatchObject([{ delivered: 1 }]);
  expect(salon.next()).toBeNull();
});

test("one exhausted Cloud visit does not consume another visit's retry budget", async () => {
  using salon = fixture();
  const { id, keyId } = await cloudAppointment(salon);
  const received: string[] = [];
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const event = JSON.parse(String(init?.body));
      received.push(event.id);
      return new Response(null, { status: event.id === id && event.version === 1 ? 503 : 204 });
    },
    { preconnect: fetch.preconnect },
  );
  const create = () => createSalonJobs({ ...salon.options, fetch: request });
  await create().schedule();
  for (let i = 0; i < 5; i++) {
    salon.fire();
    await create().alarm();
  }
  expect(salon.next()).toBeNull();
  const [booked] = await salon.db.select().from(appointment);
  const [newer] = await salon.db
    .insert(appointment)
    .values({
      clientId: booked!.clientId,
      staffId: booked!.staffId,
      startsAt: booked!.endsAt,
      endsAt: new Date(booked!.endsAt.getTime() + 3_600_000),
    })
    .returning();
  await salon.db.insert(cloudVisit).values({ appointmentId: newer!.id, subject: "client", keyId });
  expect(await create().schedule()).toBe(salon.now());
  salon.fire();
  await create().alarm();
  expect(received).toEqual([id, id, id, id, id, newer!.id]);
  expect(salon.next()).toBeNull();
  salon.sqlite.query("update appointment set version=version+1 where id=?").run(id);
  expect(await create().schedule()).toBe(salon.now());
  salon.fire();
  await create().alarm();
  await create().alarm();
  expect(received).toEqual([id, id, id, id, id, newer!.id, id]);
  expect(salon.next()).toBeNull();
});

test("signed payment webhooks are delivered once and retained until cleanup is due", async () => {
  using salon = fixture();
  const [sale] = await salon.db
    .insert(checkout)
    .values({
      subtotalCents: 500,
      totalCents: 500,
      idempotencyKey: "sale",
      requestHash: "sale",
      status: "paid",
    })
    .returning();
  const [payment] = await salon.db
    .insert(checkoutPayment)
    .values({
      checkoutId: sale!.id,
      amountCents: 500,
      method: "external_card",
      status: "succeeded",
      idempotencyKey: "payment",
      requestHash: "payment",
    })
    .returning();
  const [hook] = await salon.db
    .insert(paymentHook)
    .values({
      name: "Register",
      url: "https://cash.example.test/receive",
      events: ["payment.succeeded"],
      secret: sealHookSecret(salon.options, "hook-secret"),
    })
    .returning();
  const createdAt = salon.options.now();
  const [delivery] = await salon.db
    .insert(paymentHookDelivery)
    .values({
      hookId: hook!.id,
      paymentId: payment!.id,
      event: "payment.succeeded",
      nextAttemptAt: createdAt,
      createdAt,
    })
    .returning();
  const received: string[] = [];
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (!verifyHook("hook-secret", String(init?.body), headers.get("x-nileo-signature")))
        return new Response(null, { status: 401 });
      received.push(headers.get("x-nileo-delivery") ?? "");
      return new Response(null, { status: 204 });
    },
    { preconnect: fetch.preconnect },
  );
  const create = () =>
    createSalonJobs({ ...salon.options, fetch: request, lookup: async () => ["93.184.216.34"] });
  await create().alarm();
  await create().alarm();
  expect(received).toEqual([delivery!.id]);
  expect(await salon.db.select().from(paymentHookDelivery)).toMatchObject([
    { attempts: 1, responseStatus: 204, nextAttemptAt: null },
  ]);
  expect(salon.next()).toBe(createdAt.getTime() + 30 * 86_400_000 + 1);
  salon.fire();
  await create().alarm();
  expect(await salon.db.select().from(paymentHookDelivery)).toEqual([]);
  expect(salon.next()).toBeNull();
});

test("expired account links are scrubbed before their next retry, even after a restart", async () => {
  using salon = fixture();
  const now = salon.options.now();
  await enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, { now });
  await salon.db
    .update(accountEmailOutbox)
    .set({ scheduledFor: new Date(salon.now() + 7_200_000) });
  expect(await salon.create().schedule()).toBe(salon.now() + 3_600_000);
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([
    { status: "skipped", payload: "", lastError: "link_expired", attempts: 0 },
  ]);
  expect(salon.email.calls).toHaveLength(0);
  expect(salon.next()).toBeNull();
});

test("disabled delivery leaves messages untouched for an explicitly enabled worker", async () => {
  using salon = fixture();
  await enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, {
    now: salon.options.now(),
  });
  const disabled = createSalonJobs({
    ...salon.options,
    config: { ...config, notifications: { ...config.notifications, workerEnabled: false } },
  });
  expect(await disabled.schedule()).toBeNull();
  await disabled.alarm();
  expect(salon.email.calls).toHaveLength(0);
  expect(await salon.db.select().from(accountEmailOutbox)).toMatchObject([{ status: "pending" }]);
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(1);
});

test("periodic maintenance resumes after missed cycles without replaying the backlog", async () => {
  using salon = fixture();
  const create = () =>
    createSalonJobs({
      ...salon.options,
      config: {
        ...config,
        maintenance: { ...config.maintenance, enabled: true, intervalHours: 24 },
      },
    });
  expect(await create().schedule()).toBe(salon.now());
  await create().alarm();
  expect(salon.next()).toBe(salon.now() + 86_400_000);
  await create().alarm();
  expect(salon.next()).toBe(salon.now() + 86_400_000);
  salon.fire();
  await create().alarm();
  expect(salon.next()).toBe(salon.now() + 86_400_000);
});

test("review deadlines follow eligibility and consent is rechecked before delivery", async () => {
  using salon = fixture();
  const id = await visit(salon);
  const [booked] = await salon.db.update(appointment).set({ status: "completed" }).returning();
  await salon.db
    .update(salonSettings)
    .set({ reviewRequestsSince: salon.options.now(), reviewRequestDelayHours: 2 });
  await salon.db.insert(user).values({
    id: "client",
    role: "client",
    name: "Client",
    email: letter.to,
    emailVerified: true,
  });
  await salon.db.update(clientProfile).set({ userId: "client" });
  expect(await salon.create().schedule()).toBeNull();
  await salon.db.insert(marketingConsent).values({
    clientId: booked!.clientId,
    channel: "email",
    enabled: true,
    source: "client",
  });
  expect(await salon.create().schedule()).toBe(booked!.endsAt.getTime() + 7_200_000);
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
    { reviewAppointmentId: id, status: "pending" },
  ]);
  expect(salon.next()).toBe(salon.now());
  await salon.db.update(marketingConsent).set({ enabled: false });
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
    { status: "skipped", reason: "marketing_permission_withdrawn" },
  ]);
  expect(salon.email.calls).toHaveLength(0);
  expect(salon.next()).toBeNull();
});

test("approval expiration cancels a stale booking only when its window closes", async () => {
  using salon = fixture();
  await visit(salon);
  const approvalExpiresAt = new Date(salon.now() + 60_000);
  await salon.db.update(appointment).set({ approvalState: "pending", approvalExpiresAt });
  expect(await salon.create().schedule()).toBe(approvalExpiresAt.getTime());
  await salon.create().alarm();
  expect(await salon.db.select().from(appointment)).toMatchObject([{ status: "booked" }]);
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(appointment)).toMatchObject([{ status: "cancelled" }]);
});

test("an account backlog drains in capped batches across replacement workers", async () => {
  using salon = fixture();
  for (let i = 0; i < 12; i++)
    await enqueueAccountEmail(
      salon.db,
      config.notifications.signingSecret,
      { ...letter, idempotencyKey: String(i), to: `client-${i}@example.test` },
      { now: salon.options.now() },
    );
  await salon.create().schedule();
  for (const delivered of [5, 10, 12]) {
    expect(salon.next()).toBe(salon.now());
    salon.fire();
    await salon.create().alarm();
    expect(salon.email.delivered.size).toBe(delivered);
  }
  expect(salon.next()).toBeNull();
  expect(salon.email.calls).toHaveLength(12);
});

test("first-visit campaigns wake at the configured delay and send once per appointment", async () => {
  using salon = fixture();
  const id = await visit(salon);
  const now = salon.options.now();
  const [booked] = await salon.db
    .update(appointment)
    .set({ status: "completed", updatedAt: now })
    .returning();
  await salon.db.insert(marketingConsent).values({
    clientId: booked!.clientId,
    channel: "email",
    enabled: true,
    source: "client",
  });
  await salon.db.insert(marketingCampaign).values({
    name: "Welcome",
    subject: "Thank you for visiting",
    emailBody: "Hope to see you again soon",
    channel: "email",
    trigger: "first_visit",
    status: "active",
    delayMinutes: 60,
    scheduledFor: now,
    activatedAt: now,
    evaluatedAt: now,
    requestDigest: "welcome",
  });
  expect(await salon.create().schedule()).toBe(booked!.endsAt.getTime() + 3_600_000);
  salon.fire();
  await salon.create().alarm();
  await salon.create().alarm();
  expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
    { occurrence: `first:${id}`, status: "sent" },
  ]);
  expect(salon.email.calls).toHaveLength(1);
  expect(salon.next()).toBeNull();
});
