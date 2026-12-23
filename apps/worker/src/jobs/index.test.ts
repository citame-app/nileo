import { expect, setSystemTime, test } from "bun:test";
import {
  accountEmailOutbox,
  appointment,
  benefitPlan,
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
  passContract,
  passPeriod,
  paymentHook,
  paymentHookDelivery,
  reminder,
  retailProduct,
  salonSettings,
  service,
  serviceStaff,
  staffProfile,
  stockLot,
  user,
  waitlistEntry,
  waitlistOffer,
  waitlistPolicy,
} from "@sob/db";
import { enqueueAccountEmail } from "../../../api/src/auth/outbox";
import { loadConfig } from "../../../api/src/config";
import { DEFAULT_BOOKING_POLICY } from "../../../api/src/modules/booking-protection/policy";
import { sealHookSecret, verifyHook } from "../../../api/src/modules/commerce/hook-request";
import { fiscalPlatform } from "../../../api/src/modules/fiscal/context";
import { deliveryConfig, sendFiscalRecord } from "../../../api/src/modules/fiscal/delivery";
import { giftCode, giftCodeHash } from "../../../api/src/modules/gift-cards/code";
import { FakeEmailProvider, FakeSmsProvider } from "../../../api/src/notifications/providers/fake";
import {
  TransientProviderError,
  UnknownDeliveryError,
} from "../../../api/src/notifications/providers/types";
import { appConfig } from "../centres";
import { createWorkerDb } from "../database";
import { sqliteStorage } from "../database/fixture.test-support";
import { installSchema } from "../schema";
import { transfer } from "../transfer";
import { bunStorage } from "../transfer/local";
import { exportSqlite, importSqlite } from "../transfer/stream";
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
  const storage = bunStorage(local.db);
  storage.transactionSync(() => installSchema(storage.sql));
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
    sms: new FakeSmsProvider(),
    options,
    create: () => createSalonJobs(options),
    sqlite: local.db,
    transfer: (generation: string) => (request: unknown) =>
      transfer(storage, { salonId: "test", generation }, request),
    [Symbol.dispose]: () => local[Symbol.dispose](),
  };
}

test("all job sources are valid on the salon schema and an empty salon stays asleep", async () => {
  using salon = fixture();
  const deadlines = salonDeadlines(salon.storage.sql, {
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

async function waiting(salon: ReturnType<typeof fixture>, state: "waiting" | "offered") {
  await owner(salon);
  await visit(salon);
  const [booked] = await salon.db.select().from(appointment);
  const [item] = await salon.db
    .insert(service)
    .values({ name: "Cut", durationMinutes: 30, priceCents: 1500 })
    .returning();
  await salon.db.insert(serviceStaff).values({ serviceId: item!.id, staffId: booked!.staffId });
  await salon.db.insert(waitlistPolicy).values({ terms: { enabled: true, offerMinutes: 30 } });
  const [entry] = await salon.db
    .insert(waitlistEntry)
    .values({
      clientId: booked!.clientId,
      serviceIds: [item!.id],
      serviceNames: ["Cut"],
      fromDate: "2026-03-03",
      toDate: "2026-03-04",
      fromTime: "09:00",
      toTime: "17:00",
      timezone: "Europe/Madrid",
      selectionHash: "cut",
      requestHash: "cut",
      createdBy: "owner",
      idempotencyKey: "cut",
      notBefore: salon.options.now(),
      state,
    })
    .returning();
  if (state === "offered")
    await salon.db.insert(waitlistOffer).values({
      entryId: entry!.id,
      staffId: booked!.staffId,
      startsAt: new Date(salon.now() + 3_600_000),
      endsAt: new Date(salon.now() + 5_400_000),
      expiresAt: new Date(salon.now() + 1_800_000),
      services: [
        {
          id: item!.id,
          name: "Cut",
          durationMinutes: 30,
          bufferMinutes: 0,
          priceCents: 1500,
          currency: "EUR",
        },
      ],
      policy: DEFAULT_BOOKING_POLICY,
      catalogHash: "cut",
      priceCents: 1500,
      currency: "EUR",
    });
}

test("imported microsecond deadlines wake on the first eligible millisecond", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: true });
  salon.sqlite.exec("update waitlist_entry set not_before='2026-03-02T12:00:00.000100Z'");
  expect(await salon.create().schedule()).toBe(salon.now() + 1);
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
  await enqueueAccountEmail(salon.db, config.notifications.signingSecret, letter, {
    now: salon.options.now(),
  });
  salon.sqlite.exec("update account_email_outbox set scheduled_for='2026-03-02T12:00:00.091900Z'");
  expect(await salon.create().schedule()).toBe(salon.now() + 92);
});

test("an enabled waitlist imported from Bun schedules its first scan", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: true });
  salon.sqlite.exec("update waitlist_policy set terms=json_quote(terms)");
  expect(await salon.create().schedule()).toBe(salon.now());
  expect(await salon.db.select().from(waitlistPolicy)).toMatchObject([
    { terms: { enabled: true } },
  ]);
});

test("a paused waitlist expires requests at local midnight without scanning open dates", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
  const midnight = Date.parse("2026-03-04T23:00:00Z");
  expect(await salon.create().schedule()).toBe(midnight);
  salon.advance(midnight - salon.now() - 1);
  await salon.create().alarm();
  expect(salon.next()).toBe(midnight);
  expect(await salon.db.select().from(waitlistEntry)).toMatchObject([
    { state: "waiting", lastScannedAt: null },
  ]);
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(waitlistEntry)).toMatchObject([{ state: "expired" }]);
  expect(salon.next()).toBeNull();
});

test("a paused waitlist drains more than one expired batch without backoff", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
  const [entry] = await salon.db.select().from(waitlistEntry);
  await salon.db.insert(waitlistEntry).values(
    Array.from({ length: 20 }, (_, i) => ({
      ...entry!,
      id: crypto.randomUUID(),
      selectionHash: `request-${i}`,
      idempotencyKey: `request-${i}`,
    })),
  );
  const midnight = Date.parse("2026-03-04T23:00:00Z");
  expect(await salon.create().schedule()).toBe(midnight);
  for (const remaining of [1, 0]) {
    salon.fire();
    await salon.create().alarm();
    const entries = await salon.db.select().from(waitlistEntry);
    expect(entries.filter((row) => row.state === "waiting")).toHaveLength(remaining);
    expect(salon.next()).toBe(remaining ? midnight : null);
  }
});

test("paused expiry respects policy and not-before times across a clock change", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
  const deferred = new Date("2026-03-30T06:00:00Z");
  await salon.db.update(waitlistEntry).set({ toDate: "2026-03-28", notBefore: deferred });
  const [entry] = await salon.db.select().from(waitlistEntry);
  await salon.db.insert(waitlistEntry).values({
    ...entry!,
    id: crypto.randomUUID(),
    toDate: "2026-03-29",
    notBefore: salon.options.now(),
    selectionHash: "late",
    idempotencyKey: "late",
  });
  const policy = (enabled: boolean) =>
    salon.db.update(waitlistPolicy).set({ terms: { enabled, offerMinutes: 30 } });
  await policy(false);
  expect(await salon.create().schedule()).toBeNull();
  await policy(true);
  expect(await salon.create().schedule()).toBe(Date.parse("2026-03-29T22:00:00Z"));
  salon.fire();
  await salon.create().alarm();
  expect(salon.next()).toBe(deferred.getTime());
  salon.fire();
  await salon.create().alarm();
  expect((await salon.db.select().from(waitlistEntry)).map((row) => row.state)).toEqual([
    "expired",
    "expired",
  ]);
  expect(salon.next()).toBeNull();
});

test("reopening online booking wakes a waitlist after an extended pause", async () => {
  using salon = fixture();
  await waiting(salon, "waiting");
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
  await salon.db.update(service).set({ active: false });
  await salon.create().schedule();
  const resume = salon.now() + 3_600_000;
  for (let i = 0; i < 5 && (salon.next() ?? Infinity) < resume; i++) {
    salon.fire();
    await salon.create().alarm();
  }
  salon.advance(resume - salon.now());
  await salon.db.update(salonSettings).set({ onlineBookingEnabled: true });
  expect(await salon.create().schedule()).toBe(resume);
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(waitlistEntry)).toMatchObject([{ state: "unavailable" }]);
  expect(salon.next()).toBeNull();
});

test.each(["service", "assignment", "staff", "client"])(
  "a paused waitlist withdraws an invalid offer after a %s change",
  async (change) => {
    using salon = fixture();
    await waiting(salon, "offered");
    await salon.db.update(salonSettings).set({ onlineBookingEnabled: false });
    await salon.create().alarm();
    expect(salon.next()).toBe(salon.now() + 1_800_000);
    if (change === "service") await salon.db.update(service).set({ active: false });
    if (change === "assignment") await salon.db.delete(serviceStaff);
    if (change === "staff") await salon.db.update(staffProfile).set({ active: false });
    if (change === "client") await salon.db.update(clientProfile).set({ bookingAccess: "blocked" });
    expect(await salon.create().schedule()).toBe(salon.now());
    salon.fire();
    await salon.create().alarm();
    expect(await salon.db.select().from(waitlistOffer)).toMatchObject([{ state: "cancelled" }]);
    expect(await salon.db.select().from(waitlistEntry)).toMatchObject([{ state: "unavailable" }]);
    expect(salon.next()).toBeNull();
  },
);

async function campaignClient(salon: ReturnType<typeof fixture>) {
  await salon.db.insert(salonSettings).values({ name: "Nileo", timezone: "Europe/Madrid" });
  const [client] = await salon.db
    .insert(clientProfile)
    .values({
      name: "Marta",
      email: letter.to,
      contactDetails: { birthday: { month: 3, day: 2 } },
    })
    .returning();
  await salon.db.insert(marketingConsent).values({
    clientId: client!.id,
    channel: "email",
    enabled: true,
    source: "client",
  });
  return client!.id;
}

const birthday = {
  name: "Birthday",
  subject: "Happy birthday",
  emailBody: "Have a wonderful day",
  channel: "email",
  trigger: "birthday",
  birthdayLeadDays: 0,
  status: "active",
  requestDigest: "birthday",
} as const;

const day = 86_400_000;
const everyone = { tags: [], inactiveDays: null, noFutureAppointments: false };

async function completedVisit(salon: ReturnType<typeof fixture>, daysAgo: number) {
  const clientId = await campaignClient(salon);
  const [staff] = await salon.db.insert(staffProfile).values({ displayName: "Ana" }).returning();
  const endsAt = new Date(salon.now() - daysAgo * day);
  const [visit] = await salon.db
    .insert(appointment)
    .values({
      clientId,
      staffId: staff!.id,
      status: "completed",
      startsAt: new Date(endsAt.getTime() - 3_600_000),
      endsAt,
      updatedAt: endsAt,
    })
    .returning();
  return visit!;
}

const resend = { NOTIFY_EMAIL_PROVIDER: "resend", RESEND_API_KEY: "test-key" };
const twilio = {
  NOTIFY_SMS_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "test-account",
  TWILIO_AUTH_TOKEN: "test-token",
  TWILIO_FROM: "+15550000001",
};

function marketingJobs(salon: ReturnType<typeof fixture>, channels: Record<string, string>) {
  const config = appConfig(
    { id: "test", mode: "active", generation: "initial", origin: "https://salon.example.test" },
    {
      BETTER_AUTH_SECRET: salon.options.config.auth.secret,
      AUTH_REQUIRE_EMAIL_VERIFICATION: "false",
      MAINTENANCE_ENABLED: "false",
      ...channels,
    },
  );
  return createSalonJobs({
    ...salon.options,
    config,
    providers: {
      email: config.notifications.email.provider === "none" ? null : salon.email,
      sms: config.notifications.sms.provider === "none" ? null : salon.sms,
    },
  });
}

test.each([
  ["email", "optimized"],
  ["sms", "optimized"],
  ["sms", "sms"],
] as const)(
  "enabling %s after a restart wakes today's %s birthday campaign once",
  async (recipient, channel) => {
    using salon = fixture();
    await campaignClient(salon);
    if (recipient === "sms") {
      await salon.db.update(clientProfile).set({ phone: "+15550000002" });
      await salon.db.update(marketingConsent).set({ channel: "sms" });
    }
    await salon.db.insert(marketingCampaign).values({
      ...birthday,
      channel,
      smsBody: "Happy birthday",
      scheduledFor: salon.options.now(),
    });
    const midnight = Date.parse("2026-03-02T23:00:00Z");
    const initial = recipient === "email" ? twilio : resend;
    await marketingJobs(salon, initial).alarm();
    expect(await salon.db.select().from(marketingDelivery)).toHaveLength(0);
    expect(await marketingJobs(salon, initial).schedule()).toBe(midnight);
    const both = { ...resend, ...twilio };
    expect(await marketingJobs(salon, both).schedule()).toBe(salon.now() + 60_000);
    salon.fire();
    await marketingJobs(salon, both).alarm();
    expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
      { occurrence: "birthday:2026", channel: recipient, status: "sent" },
    ]);
    expect(salon[recipient].calls).toHaveLength(1);
    const rotated = { ...both, RESEND_API_KEY: "new-key", TWILIO_AUTH_TOKEN: "new-token" };
    expect(await marketingJobs(salon, rotated).schedule()).toBe(midnight);
  },
);

test("re-enabling email recovers an inactive client after a channel outage", async () => {
  using salon = fixture();
  const visit = await completedVisit(salon, 61);
  const scheduledFor = new Date(salon.now() + 120_000);
  await salon.db.insert(marketingCampaign).values({
    ...birthday,
    trigger: "inactive",
    audience: { ...everyone, inactiveDays: 60 },
    scheduledFor,
    activatedAt: scheduledFor,
  });
  expect(await marketingJobs(salon, resend).schedule()).toBe(scheduledFor.getTime());
  salon.fire();
  await marketingJobs(salon, {}).alarm();
  expect(await salon.db.select().from(marketingDelivery)).toHaveLength(0);
  expect(salon.next()).toBeNull();
  salon.advance(61_000);
  expect(await marketingJobs(salon, resend).schedule()).toBe(salon.now());
  salon.fire();
  await marketingJobs(salon, resend).alarm();
  expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
    { occurrence: `inactive:${visit.id}`, channel: "email", status: "sent" },
  ]);
  expect(salon.email.calls).toHaveLength(1);
  expect(await marketingJobs(salon, resend).schedule()).toBeNull();
  expect(await marketingJobs(salon, { ...resend, ...twilio }).schedule()).toBeNull();
});

test("an upgrade rechecks previously evaluated campaigns once without a channel history", async () => {
  using salon = fixture();
  await campaignClient(salon);
  salonDeadlines(salon.storage.sql, {
    warningDays: 30,
    invoiceLimit: 40_000,
    hookRetentionDays: 30,
  });
  const now = salon.options.now();
  await salon.db
    .insert(marketingCampaign)
    .values({ ...birthday, scheduledFor: now, evaluatedAt: now });
  expect(await marketingJobs(salon, resend).schedule()).toBe(salon.now() + 60_000);
  salon.fire();
  await marketingJobs(salon, resend).alarm();
  expect(salon.email.calls).toHaveLength(1);
  expect(await marketingJobs(salon, resend).schedule()).toBe(Date.parse("2026-03-02T23:00:00Z"));
});

test.each([
  ["first_visit", "fresh"],
  ["inactive", "fresh"],
  ["first_visit", "initialized"],
  ["inactive", "initialized"],
] as const)(
  "restored %s campaigns recover late consent once with %s storage",
  async (trigger, destination) => {
    using source = fixture();
    const visit = await completedVisit(source, 1);
    await source.db.update(marketingConsent).set({ enabled: false });
    const scheduledFor = new Date(source.now() - 2 * day);
    await source.db.insert(marketingCampaign).values({
      ...birthday,
      trigger,
      scheduledFor,
      activatedAt: scheduledFor,
      delayMinutes: 60,
    });
    await source.create().alarm();
    expect(source.email.calls).toHaveLength(0);
    await source.db.update(marketingConsent).set({ enabled: true });
    expect(await source.create().schedule()).toBe(source.now() + 60_000);
    using target = fixture();
    const initialized = destination === "initialized" ? target.create() : null;
    if (initialized) expect(await initialized.schedule()).toBeNull();
    const frames: unknown[] = [];
    const { manifest, seal } = await exportSqlite(
      source.transfer("initial"),
      { salonId: "test", generation: "initial" },
      async (frame) => {
        frames.push(frame);
      },
    );
    const restore = target.transfer("restored");
    await importSqlite(
      restore,
      (async function* () {
        yield* frames;
      })(),
    );
    await restore({ op: "release", id: manifest.id, digest: seal.digest });
    if (destination === "fresh") target.advance(300_000);
    const expected = Math.max(source.now() + 60_000, target.now());
    if (initialized) expect(await initialized.schedule()).toBe(expected);
    expect(await target.create().schedule()).toBe(expected);
    target.fire();
    await target.create().alarm();
    expect(await target.db.select().from(marketingDelivery)).toMatchObject([
      {
        occurrence: `${trigger === "first_visit" ? "first" : trigger}:${visit.id}`,
        status: "sent",
      },
    ]);
    expect(await target.create().schedule()).toBeNull();
    expect(target.email.calls).toHaveLength(1);
  },
);

test.each(["sale", "balance", "expiry", "contract", "period", "renewal", "blocked"])(
  "birthday recipients are rechecked before midnight after a change to %s",
  async (change) => {
    using salon = fixture();
    const clientId = await campaignClient(salon);
    const now = salon.options.now();
    const yesterday = new Date(salon.now() - day);
    const gift = {
      buyerClientId: clientId,
      amountCents: 1000,
      balanceCents: change === "balance" ? 0 : 1000,
      expiresAt: change === "expiry" ? yesterday : null,
      status: "active",
      codeHash: "synthetic",
      codeLast4: "1234",
      codeNonce: "fixture",
      idempotencyKey: "gift",
      requestHash: "gift",
    } as const;
    if (change === "balance" || change === "expiry") await salon.db.insert(giftCard).values(gift);
    const pass = ["contract", "period", "renewal"].includes(change);
    const contractId = crypto.randomUUID();
    const period = {
      contractId,
      index: 1,
      status: "active",
      priceCents: 1000,
      endsAt: change === "renewal" ? yesterday : null,
    };
    if (pass) {
      const terms = {
        name: "Pack",
        kind: "package",
        includedUses: 2,
        serviceIds: [crypto.randomUUID()],
        priceCents: 1000,
        taxBasisPoints: 0,
        discountBasisPoints: 0,
        requestHash: "pass",
        idempotencyKey: "pass",
      };
      const [plan] = await salon.db.insert(benefitPlan).values(terms).returning();
      await salon.db.insert(passContract).values({
        ...terms,
        id: contractId,
        planId: plan!.id,
        clientId,
        status: change === "contract" ? "pending" : "active",
        timezone: "Europe/Madrid",
      });
      if (change !== "period") await salon.db.insert(passPeriod).values(period);
    }
    const segment = pass ? "pass" : change === "blocked" ? "blocked" : "gift_card";
    await salon.db.insert(marketingCampaign).values({
      ...birthday,
      audience: { ...everyone, filter: { segment } },
      scheduledFor: now,
    });
    await salon.create().alarm();
    const midnight = Date.parse("2026-03-02T23:00:00Z");
    expect(await salon.create().schedule()).toBe(midnight);
    expect(salon.email.calls).toHaveLength(0);
    if (change === "sale") await salon.db.insert(giftCard).values(gift);
    if (change === "balance") await salon.db.update(giftCard).set({ balanceCents: 1000 });
    if (change === "expiry") await salon.db.update(giftCard).set({ expiresAt: null });
    if (change === "contract") await salon.db.update(passContract).set({ status: "active" });
    if (change === "period") await salon.db.insert(passPeriod).values(period);
    if (change === "renewal") await salon.db.update(passPeriod).set({ endsAt: null });
    if (change === "blocked")
      await salon.db.update(clientProfile).set({ bookingAccess: "blocked" });
    expect(await salon.create().schedule()).toBe(salon.now() + 60_000);
    salon.fire();
    await salon.create().alarm();
    expect(salon.email.calls).toHaveLength(1);
    expect(await salon.create().schedule()).toBe(midnight);
  },
);

test("upgrading existing campaign triggers watches rule edits without rechecking on every boot", async () => {
  using salon = fixture();
  await campaignClient(salon);
  salon.sqlite.exec(`create table _nileo_campaign_check(
    id text primary key references marketing_campaign(id) on delete cascade);
    create trigger _nileo_campaign_evaluated after update of evaluated_at on marketing_campaign
      begin delete from _nileo_campaign_check where id=new.id; end;
    create trigger _nileo_campaign_campaign after update of status,audience,channel,scheduled_for
      on marketing_campaign begin select 1; end`);
  await salon.db.insert(marketingCampaign).values({
    ...birthday,
    birthdayLeadDays: 1,
    scheduledFor: salon.options.now(),
  });
  await salon.create().alarm();
  const midnight = Date.parse("2026-03-02T23:00:00Z");
  expect(await salon.create().schedule()).toBe(midnight);
  await salon.db.update(marketingCampaign).set({ birthdayLeadDays: 0 });
  expect(await salon.create().schedule()).toBe(salon.now() + 60_000);
  salon.fire();
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(1);
  expect(await salon.create().schedule()).toBe(midnight);
});

test.each([
  ["inactive days", { inactiveDays: 60, noFutureAppointments: true }, day],
  ["default lapsed window", { filter: { segment: "lapsed" } }, day - 3_600_000 + 1],
  [
    "custom lapsed window",
    { filter: { segment: "lapsed", lapsedDays: 61 } },
    2 * day - 3_600_000 + 1,
  ],
  ["end of a booking", { noFutureAppointments: true }, 7_200_000],
  ["local date", { filter: { segment: "today" } }, 11 * 3_600_000],
  ["birthday window", { filter: { segment: "birthday" } }, 11 * 3_600_000],
] as const)(
  "campaigns wake at the %s boundary without another salon write",
  async (rule, filter, delay) => {
    using salon = fixture();
    const visit = await completedVisit(salon, 59);
    if (rule === "end of a booking" || rule === "local date") {
      const tomorrow = rule === "local date" ? day : 0;
      await salon.db.insert(appointment).values({
        clientId: visit.clientId,
        staffId: visit.staffId,
        startsAt: new Date(salon.now() + tomorrow + 3_600_000),
        endsAt: new Date(salon.now() + tomorrow + 7_200_000),
      });
    }
    if (rule === "birthday window")
      await salon.db
        .update(clientProfile)
        .set({ contactDetails: { birthday: { month: 3, day: 9 } } });
    await salon.db.insert(marketingCampaign).values({
      ...birthday,
      trigger: "inactive",
      delayMinutes: 0,
      scheduledFor: salon.options.now(),
      audience: { ...everyone, ...filter },
    });
    await salon.create().alarm();
    expect(salon.email.calls).toHaveLength(0);
    expect(await salon.create().schedule()).toBe(salon.now() + delay);
    salon.fire();
    await salon.create().alarm();
    expect(salon.email.calls).toHaveLength(1);
    expect(salon.next() ?? Infinity).toBeGreaterThan(salon.now() + 60_000);
  },
);

test("a loyal audience includes the third completed visit when its start time arrives", async () => {
  using salon = fixture();
  const first = await completedVisit(salon, 2);
  const now = salon.options.now();
  await salon.db.insert(appointment).values(
    [-day, 3_600_000].map((offset) => ({
      clientId: first.clientId,
      staffId: first.staffId,
      startsAt: new Date(salon.now() + offset),
      endsAt: new Date(salon.now() + offset + 1_800_000),
      status: "completed" as const,
      updatedAt: now,
    })),
  );
  await salon.db.insert(marketingCampaign).values({
    ...birthday,
    scheduledFor: now,
    audience: { ...everyone, filter: { segment: "loyal" } },
  });
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(0);
  expect(await salon.create().schedule()).toBe(salon.now() + 3_600_000);
  salon.fire();
  await salon.create().alarm();
  expect(salon.email.calls).toHaveLength(1);
});

test("the campaign that wakes the salon is evaluated ahead of older batches", async () => {
  using salon = fixture();
  await campaignClient(salon);
  const jobs = salon.create();
  const now = salon.options.now();
  await salon.db.insert(marketingCampaign).values(
    Array.from({ length: 10 }, (_, i) => ({
      ...birthday,
      audience: { tags: ["absent"], noFutureAppointments: false, inactiveDays: null },
      requestDigest: `older-${i}`,
      scheduledFor: now,
      evaluatedAt: now,
    })),
  );
  const scheduledFor = new Date(salon.now() + 300_000);
  const [due] = await salon.db
    .insert(marketingCampaign)
    .values({ ...birthday, scheduledFor })
    .returning();
  expect(await jobs.schedule()).toBe(scheduledFor.getTime());
  salon.fire();
  await salon.create().alarm();
  expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
    { campaignId: due!.id, status: "sent" },
  ]);
  expect(salon.email.calls).toHaveLength(1);
  expect(salon.next()).toBe(Date.parse("2026-03-02T23:00:00Z"));
});

test("an evaluation just before local midnight cannot skip tomorrow's birthday run", async () => {
  using salon = fixture();
  await salon.db.insert(salonSettings).values({ name: "Nileo", timezone: "Europe/Madrid" });
  const jobs = salon.create();
  await salon.db.insert(marketingCampaign).values({
    name: "Birthday",
    subject: "Birthday",
    emailBody: "Congratulations",
    trigger: "birthday",
    channel: "email",
    status: "active",
    scheduledFor: salon.options.now(),
    requestDigest: "midnight",
  });
  salon.sqlite.exec("update marketing_campaign set evaluated_at='2026-03-02T22:59:59.999900Z'");
  const midnight = Date.parse("2026-03-02T23:00:00Z");
  salon.advance(midnight - salon.now());
  expect(await jobs.schedule()).toBe(midnight + 60_000);
});

test.each(["consent", "profile", "name filter", "imported consent"])(
  "today's birthday campaign picks up a late %s change once and sleeps until midnight",
  async (change) => {
    using salon = fixture();
    await salon.db.insert(salonSettings).values({ name: "Nileo", timezone: "Europe/Madrid" });
    const [client] = await salon.db
      .insert(clientProfile)
      .values({
        name: "Marta",
        email: letter.to,
        contactDetails: change === "profile" ? {} : { birthday: { month: 3, day: 2 } },
      })
      .returning();
    await salon.db.insert(marketingCampaign).values({
      name: "Birthday",
      subject: "Happy birthday",
      emailBody: "Have a wonderful day",
      channel: "email",
      trigger: "birthday",
      audience:
        change === "name filter"
          ? {
              tags: [],
              inactiveDays: null,
              noFutureAppointments: false,
              filter: { search: "Maria" },
            }
          : undefined,
      birthdayLeadDays: 0,
      status: "active",
      scheduledFor: salon.options.now(),
      evaluatedAt: change === "imported consent" ? salon.options.now() : null,
      requestDigest: "birthday",
    });
    const consent = () =>
      salon.db.insert(marketingConsent).values({
        clientId: client!.id,
        channel: "email",
        enabled: true,
        source: "client",
      });
    if (change !== "consent") await consent();
    await salon.create().alarm();
    const midnight = Date.parse("2026-03-02T23:00:00Z");
    const firstCheck = salon.now() + 60_000;
    expect(salon.next()).toBe(change === "imported consent" ? firstCheck : midnight);
    expect(salon.email.calls).toHaveLength(0);
    await salon.db.update(clientProfile).set({ name: "Maria" });
    if (change === "profile" || change === "consent")
      expect(await salon.create().schedule()).toBe(midnight);
    if (change === "consent") await consent();
    if (change === "profile")
      await salon.db
        .update(clientProfile)
        .set({ contactDetails: { birthday: { month: 3, day: 2 } } });
    expect(await salon.create().schedule()).toBe(firstCheck);
    salon.fire();
    await salon.create().alarm();
    expect(await salon.db.select().from(marketingDelivery)).toMatchObject([
      { occurrence: "birthday:2026", status: "sent" },
    ]);
    expect(salon.next()).toBe(midnight);
    await salon.db.update(marketingConsent).set({ enabled: false });
    await salon.db.update(marketingConsent).set({ enabled: true });
    await salon.create().schedule();
    salon.fire();
    await salon.create().alarm();
    expect(salon.email.calls).toHaveLength(1);
    expect(salon.next()).toBe(midnight);
  },
);

async function addGift(salon: ReturnType<typeof fixture>, secret: string, to: string) {
  const id = crypto.randomUUID();
  const code = giftCode(secret, id, "nonce");
  await salon.db.insert(giftCard).values({
    id,
    codeNonce: "nonce",
    codeHash: giftCodeHash(code),
    codeLast4: code.slice(-4),
    amountCents: 2000,
    balanceCents: 2000,
    idempotencyKey: id,
    requestHash: id,
    status: "active",
    recipientName: "Marta",
    recipientEmail: to,
    createdAt: salon.options.now(),
  });
  return id;
}

test("restoring a gift key wakes an unchanged card exactly once", async () => {
  using salon = fixture();
  const secret = "prior-key-for-local-gift-delivery";
  const id = await addGift(salon, secret, letter.to);
  await salon.create().alarm();
  expect(salon.next()).toBeNull();
  expect(salon.email.calls).toHaveLength(0);
  const create = () =>
    createSalonJobs({ ...salon.options, config: { ...config, auth: { ...config.auth, secret } } });
  expect(await create().schedule()).toBe(salon.now());
  salon.fire();
  await create().alarm();
  await create().alarm();
  await create().alarm();
  expect(salon.email.calls).toHaveLength(1);
  expect(salon.email.calls[0]?.text).toContain(giftCode(secret, id, "nonce"));
  expect(salon.next()).toBeNull();
});

test("a full batch of gifts from a rotated key cannot block later gifts or a reissue", async () => {
  using salon = fixture();
  const first = await addGift(salon, "old", "first@example.test");
  for (let i = 1; i < 50; i++) await addGift(salon, "old", "other@example.test");
  await salon.create().schedule();
  for (let i = 0; i < 5 && salon.next() !== null; i++) {
    salon.fire();
    await salon.create().alarm();
  }
  expect(salon.next()).toBeNull();
  salon.advance(1_000);
  await addGift(salon, config.auth.secret, letter.to);
  expect(await salon.create().schedule()).toBe(salon.now());
  for (let i = 0; i < 2; i++) {
    salon.fire();
    await salon.create().alarm();
  }
  expect(salon.email.calls.map((mail) => mail.to)).toEqual([letter.to]);
  expect(salon.next()).toBeNull();
  const replacement = giftCode(config.auth.secret, first, "replacement");
  salon.sqlite
    .query(
      "update gift_card set code_nonce=?,code_hash=?,code_last4=?,version=version+1 where id=?",
    )
    .run("replacement", giftCodeHash(replacement), replacement.slice(-4), first);
  expect(await salon.create().schedule()).toBe(salon.now());
  await salon.create().alarm();
  await salon.create().alarm();
  expect(salon.email.calls.map((mail) => mail.to)).toEqual([letter.to, "first@example.test"]);
  expect(salon.email.calls[1]?.text).toContain(replacement);
  expect(salon.next()).toBeNull();
});

function outbound(salon: ReturnType<typeof fixture>, seq: number, ref: string, state = "invoice") {
  const id = crypto.randomUUID();
  salon.sqlite
    .query(
      "insert into fiscal_b2b(seq,message_id,reference,direction,state,payload) values(?,?,?,'out',?,?)",
    )
    .run(seq, id, ref, state, JSON.stringify({ id, body: { state } }));
  return id;
}

test("ten failed B2B references cannot starve the next invoice or resend a receipt", async () => {
  using salon = fixture();
  const acknowledged = outbound(salon, 1, "already sent");
  salon.sqlite
    .query("insert into fiscal_b2b_receipt(message_id,receipt) values(?,'saved')")
    .run(acknowledged);
  const failed = Array.from({ length: 10 }, (_, i) => outbound(salon, i + 2, "blocked-" + i));
  const ready = outbound(salon, 12, "ready");
  const sent: string[] = [];
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const { id } = JSON.parse(String(init?.body));
      sent.push(id);
      if (id === failed[0]) throw Error("offline");
      if (id === failed[1]) return Response.json({ id: acknowledged, receipt: "wrong invoice" });
      if (id !== ready) return new Response(null, { status: 503 });
      return Response.json({ id, receipt: "accepted" });
    },
    { preconnect: fetch.preconnect },
  );
  const create = () =>
    createSalonJobs({
      ...salon.options,
      fetch: request,
      fiscal: { exchange: { url: "https://exchange.example.test", token: "test" } },
    });
  await create().alarm();
  expect(salon.next()).toBe(salon.now());
  salon.fire();
  await create().alarm();
  await create().alarm();
  expect(sent).toHaveLength(11);
  expect(sent).toContain(ready);
  expect(sent).not.toContain(acknowledged);
  expect(
    salon.sqlite.query("select receipt from fiscal_b2b_receipt order by receipt").all(),
  ).toEqual([{ receipt: "accepted" }, { receipt: "saved" }]);
  expect(salon.next()).toBe(salon.now() + 15_000);
});

test("an unacknowledged B2B invoice only blocks its own reference across restarts", async () => {
  using salon = fixture();
  const first = outbound(salon, 1, "A");
  const later = outbound(salon, 2, "A", "paid");
  const attempts: string[] = [];
  const keys: (string | null)[] = [];
  let unavailable = true;
  const request = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const { id } = JSON.parse(String(init?.body));
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      attempts.push(id);
      if (id === first && unavailable) return new Response(null, { status: 503 });
      return Response.json({ id, receipt: "accepted" });
    },
    { preconnect: fetch.preconnect },
  );
  const create = () =>
    createSalonJobs({
      ...salon.options,
      fetch: request,
      fiscal: { exchange: { url: "https://exchange.example.test", token: "test" } },
    });
  await create().schedule();
  for (let i = 0; i < 5; i++) {
    salon.fire();
    await create().alarm();
    await create().alarm();
  }
  expect(attempts).toEqual(Array(5).fill(first));
  const other = outbound(salon, 3, "B");
  expect(await create().schedule()).toBe(salon.now());
  salon.fire();
  await create().alarm();
  expect(attempts).toEqual([...Array(5).fill(first), other]);
  expect(salon.next()).toBeGreaterThan(salon.now());
  unavailable = false;
  salon.fire();
  await create().alarm();
  salon.fire();
  await create().alarm();
  expect(attempts.slice(5)).toEqual([other, first, later]);
  expect(keys).toEqual(attempts);
  expect(salon.next()).toBeNull();
});

test("AEAT resumes the same pending record after five HTTP 503s and a restart", async () => {
  using salon = fixture();
  salon.sqlite.exec(`
    insert into checkout(id,total_cents,subtotal_cents,idempotency_key,request_hash)
      values ('0198f5a0-7b1c-7000-8000-00000000c001',3500,3500,'fixture','fake');
    insert into fiscal_invoice(id,kind,series,year,number,full_number,checkout_id,issued_at,issue_date,issuer_name,
      issuer_tax_id,issuer_address,lines,breakdown,total_cents,tax_cents,sequence,hash,record_timestamp,qr_url,aeat_payload,aeat_status)
      values ('0198f5a0-7b1c-7000-8000-00000000f001','F2','T',2026,1,'T-2026-1',
        '0198f5a0-7b1c-7000-8000-00000000c001','2026-03-02T12:00:00.000000Z','2026-03-02','Demo','B12345674','Fixture',
        '[]','[]',3500,607,1,'h1','2026-03-02T12:00:00+01:00','https://invalid.invalid/qr','<synthetic/>','pending');
    insert into fiscal_delivery(invoice_id,environment,sequence,next_attempt)
      values ('0198f5a0-7b1c-7000-8000-00000000f001','test',1,'2026-03-02T12:00:00.000000Z');
  `);
  const requests: string[] = [];
  const ns =
    "https://www2.agenciatributaria.gob.es/static_files/common/internet/dep/aplicaciones/es/aeat/tike/cont/ws/";
  await fiscalPlatform.run(
    {
      variables: {
        NILEO_VERIFACTU: "test",
        NILEO_FISCAL_ISSUER: "B12345674",
        NILEO_VENDOR_NIF: "B12345674",
        NILEO_VENDOR_NAME: "Demo",
        NILEO_FISCAL_VERSION: "1",
        NILEO_INSTALLATION: "fixture",
        NILEO_AEAT_CERT: "unused.pem",
        NILEO_AEAT_KEY: "unused.key",
      },
      async aeat(_url, init) {
        requests.push(String(init.body));
        if (requests.length <= 5) return new Response(null, { status: 503 });
        return new Response(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
        <RespuestaRegFactuSistemaFacturacion xmlns="${ns}RespuestaSuministro.xsd" xmlns:i="${ns}SuministroInformacion.xsd">
        <CSV>TEST</CSV><TiempoEsperaEnvio>60</TiempoEsperaEnvio><EstadoEnvio>Correcto</EstadoEnvio>
        <RespuestaLinea><IDFactura><i:IDEmisorFactura>B12345674</i:IDEmisorFactura>
        <i:NumSerieFactura>T-2026-1</i:NumSerieFactura><i:FechaExpedicionFactura>02-03-2026</i:FechaExpedicionFactura>
        </IDFactura><Operacion><i:TipoOperacion>Alta</i:TipoOperacion></Operacion><EstadoRegistro>Correcto</EstadoRegistro>
        </RespuestaLinea></RespuestaRegFactuSistemaFacturacion></s:Body></s:Envelope>`);
      },
    },
    async () => {
      const aeat = { config: deliveryConfig()!, post: sendFiscalRecord };
      const create = () => createSalonJobs({ ...salon.options, fiscal: { aeat } });
      await create().schedule();
      try {
        for (let i = 0; i < 5; i++) {
          salon.fire();
          setSystemTime(salon.options.now());
          await create().alarm();
          await create().alarm();
        }
        expect(requests).toHaveLength(5);
        expect(await create().schedule()).toBeGreaterThanOrEqual(salon.now() + 120_000);
        salon.fire();
        setSystemTime(salon.options.now());
        await create().alarm();
        await create().alarm();
        expect(requests).toEqual(Array(6).fill(requests[0]));
        expect(salon.sqlite.query("select aeat_status from fiscal_invoice").get()).toEqual({
          aeat_status: "accepted",
        });
        expect(salon.next()).toBeNull();
      } finally {
        setSystemTime();
      }
    },
  );
});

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
