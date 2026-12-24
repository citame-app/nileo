import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  type Campaign,
  campaignAttributionSchema,
  campaignPreviewSchema,
  campaignSchema,
  marketingOverviewSchema,
} from "@sob/contracts";
import {
  appointment,
  checkout,
  checkoutPayment,
  clientProfile,
  marketingConsent,
  marketingDelivery,
} from "@sob/db";
import { eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { FakeEmailProvider, FakeSmsProvider } from "../../notifications/providers/fake";
import { createMarketingWorker } from "./worker";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
// 06:00 in Buenos Aires (the fixture salon), a Tuesday.
let clock = new Date("2026-11-17T09:00:00Z");
let email: FakeEmailProvider;
const call = (path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, owner.cookie);
const draft = (extra: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  name: "Segment news",
  channel: "email",
  subject: "Hello {{first_name}}",
  emailBody: "Hello {{first_name}}. Book: {{booking_url}}",
  smsBody: "",
  audience: { tags: [], inactiveDays: null, noFutureAppointments: false },
  trigger: "manual",
  delayMinutes: 0,
  birthdayLeadDays: 0,
  ...extra,
});
async function create(extra: Record<string, unknown> = {}) {
  const response = await call("/admin/marketing/campaigns", "POST", draft(extra));
  expect(response.status, await response.clone().text()).toBe(201);
  return campaignSchema.parse(await response.json());
}
async function preview(campaign: Campaign) {
  const response = await call(`/admin/marketing/campaigns/${campaign.id}/preview`);
  expect(response.status, await response.clone().text()).toBe(200);
  return campaignPreviewSchema.parse(await response.json());
}
async function queue(campaign: Campaign, scheduledFor: string | null = null) {
  const audience = await preview(campaign);
  const response = await call(`/admin/marketing/campaigns/${campaign.id}/queue`, "POST", {
    version: campaign.version,
    audienceHash: audience.audienceHash,
    scheduledFor,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return campaignSchema.parse(await response.json());
}
const worker = () =>
  createMarketingWorker({
    db: t.db,
    config: t.config.notifications,
    providers: { email, sms: new FakeSmsProvider() },
    now: () => clock,
  });

/** Clients with email consent; `loyal` has three recent completed visits. */
async function clients(count: number, prefix = "client") {
  const rows = await t.db
    .insert(clientProfile)
    .values(
      Array.from({ length: count }, (_, index) => ({
        name: `${prefix} ${index}`,
        email: `${prefix}-${index}@example.com`,
      })),
    )
    .returning({ id: clientProfile.id });
  await t.db.insert(marketingConsent).values(
    rows.map(({ id }) => ({
      clientId: id,
      channel: "email" as const,
      enabled: true,
      source: "Explicit test consent",
    })),
  );
  return rows.map(({ id }) => id);
}
let hour = 0;
async function completedVisit(clientId: string, daysAgo: number) {
  const startsAt = new Date(clock.getTime() - daysAgo * 86400000 + hour++ * 3600000);
  await t.db.insert(appointment).values({
    staffId: f.anaId,
    clientId,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 1800000),
    status: "completed",
  });
}

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "marketing_segments",
    env: {
      NOTIFY_WORKER_ENABLED: "false",
      NOTIFY_EXTERNAL_WORKER_ENABLED: "true",
      NOTIFY_EMAIL_PROVIDER: "smtp",
      SMTP_URL: "smtp://127.0.0.1:1",
    },
    deps: { now: () => clock },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  owner = await actor(t, "owner", "segments-owner@example.com");
  clock = new Date("2026-11-17T09:00:00Z");
  email = new FakeEmailProvider();
  hour = 0;
});

test("an automatic group is a campaign audience and consent still applies", async () => {
  const [loyal, loyalWithoutConsent, other] = await clients(3);
  for (const id of [loyal!, loyalWithoutConsent!])
    for (const days of [50, 30, 10]) await completedVisit(id, days);
  await completedVisit(other!, 5);
  await t.db.delete(marketingConsent).where(eq(marketingConsent.clientId, loyalWithoutConsent!));
  const campaign = await create({
    audience: {
      tags: [],
      inactiveDays: null,
      noFutureAppointments: false,
      filter: { segment: "loyal" },
    },
  });
  expect(campaign.audience.filter).toEqual({ segment: "loyal" });
  const audience = await preview(campaign);
  expect(audience).toMatchObject({ eligible: 1, excluded: 1 });
  expect(audience.sample.map((row) => row.clientId)).toEqual([loyal!]);
});

test("a directory selection beyond 100 clients is stored server-side", async () => {
  const ids = await clients(130);
  await clients(5, "unselected");
  const campaign = await create({
    audience: { tags: [], inactiveDays: null, noFutureAppointments: false, clientIds: ids },
  });
  expect((await preview(campaign)).eligible).toBe(130);
  await queue(campaign);
  const deliveries = await t.db.select().from(marketingDelivery);
  expect(deliveries).toHaveLength(130);
});

test("a yearly campaign sends once on its date, in the preferred local slot", async () => {
  const [id] = await clients(1);
  // Third Tuesday of November 2026 is the 17th.
  const campaign = await create({
    trigger: "annual",
    annualRule: { kind: "weekday", month: 11, weekday: 2, nth: 3 },
    sendWindow: "morning",
  });
  expect(campaign).toMatchObject({ trigger: "annual", sendWindow: "morning" });
  await queue(campaign);
  await worker().runOnce();
  const [delivery] = await t.db.select().from(marketingDelivery);
  expect(delivery).toMatchObject({ clientId: id, occurrence: "annual:2026" });
  // 06:00 local is before the morning slot: the send waits until 09:00 local (12:00Z).
  expect(delivery?.scheduledFor.toISOString()).toBe("2026-11-17T12:00:00.000Z");
  expect(email.calls).toHaveLength(0);
  clock = new Date("2026-11-17T12:01:00Z");
  await worker().runOnce();
  expect(email.calls).toHaveLength(1);
  clock = new Date("2026-11-18T12:01:00Z");
  await worker().runOnce();
  expect(await t.db.select().from(marketingDelivery)).toHaveLength(1);
});

test("a one-off campaign queued outside its slot waits for the next one", async () => {
  await clients(1);
  // 22:00 local: the evening slot (19-21) is over, so the send moves to tomorrow 19:00 local.
  clock = new Date("2026-11-18T01:00:00Z");
  const campaign = await create({ sendWindow: "evening" });
  await queue(campaign);
  const [delivery] = await t.db.select().from(marketingDelivery);
  expect(delivery?.scheduledFor.toISOString()).toBe("2026-11-18T22:00:00.000Z");
});

test("bookings made by recipients after a delivery are attributed to the last campaign", async () => {
  const [booker, quiet] = await clients(2);
  const first = await create({ name: "First" });
  await queue(first);
  clock = new Date("2026-11-17T09:05:00Z");
  await worker().runOnce();
  expect(email.calls).toHaveLength(2);
  const sentAt = new Date("2026-11-17T09:05:00Z");
  const booked = async (days: number, status: "booked" | "cancelled" = "booked") => {
    const startsAt = new Date(sentAt.getTime() + 20 * 86400000 + hour++ * 3600000);
    const [row] = await t.db
      .insert(appointment)
      .values({
        staffId: f.anaId,
        clientId: booker!,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 1800000),
        status,
        createdAt: new Date(sentAt.getTime() + days * 86400000),
      })
      .returning();
    return row!;
  };
  const won = await booked(2);
  await booked(3, "cancelled");
  await booked(9);
  const [receipt] = await t.db
    .insert(checkout)
    .values({
      clientId: booker!,
      appointmentId: won.id,
      subtotalCents: 4000,
      totalCents: 4000,
      status: "paid",
      idempotencyKey: "attribution",
      requestHash: "attribution",
    })
    .returning();
  await t.db.insert(checkoutPayment).values({
    checkoutId: receipt!.id,
    method: "cash",
    status: "succeeded",
    amountCents: 4000,
    idempotencyKey: "attribution-payment",
    requestHash: "attribution-payment",
  });
  const response = await call(`/admin/marketing/campaigns/${first.id}/attribution`);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(campaignAttributionSchema.parse(await response.json())).toEqual({
    campaignId: first.id,
    days: 7,
    sent: 2,
    clients: 1,
    appointments: 1,
    netCents: 4000,
  });
  const wider = await call(`/admin/marketing/campaigns/${first.id}/attribution?days=10`);
  expect(campaignAttributionSchema.parse(await wider.json()).appointments).toBe(2);
  const overview = marketingOverviewSchema.parse(
    await (await call("/admin/marketing/overview")).json(),
  );
  expect(overview.totals).toMatchObject({ sent: 2, appointments: 1, netCents: 4000 });
  expect(overview.campaigns.map((row) => row.name)).toEqual(["First"]);
  expect(quiet).toBeDefined();
});
