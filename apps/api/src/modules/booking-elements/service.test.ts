import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  appointment,
  bookingPolicy,
  checkoutPayment,
  salonSettings,
  service,
  serviceStaff,
  staffProfile,
} from "@sob/db";
import { and, eq } from "drizzle-orm";
import {
  actor,
  type ApiTest,
  type Fixtures,
  MONDAY,
  MONDAY_0900,
  NOW,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import type { AppDeps } from "../../app";
import { loadPrincipal, type Principal } from "../../auth/principal";
import { addonHash } from "../../payments/addon";
import { writePaymentSettings } from "../../payments/settings-store";
import { createAppointment } from "../appointments/service";
import { DEFAULT_BOOKING_POLICY } from "../booking-protection/policy";
import {
  bookingCatalog,
  bookingQuote,
  bookingSlots,
  bookingStatus,
  submitBooking,
} from "./service";

let t: ApiTest;
let deps: AppDeps;
let client: Principal;
let f: Fixtures;
const addon = {
  provider: "addon",
  merchantId: "salon",
  account: "internet",
  sharedSecret: "test-only-credential",
  environment: "test",
} as const;
const selection = () => ({ serviceId: f.haircutId, staffId: f.anaId, startsAt: MONDAY_0900 });
async function submission(method: "cash" | "card" | "bizum" = "cash") {
  const { review } = await bookingQuote(deps, selection());
  return { ...selection(), requestId: crypto.randomUUID(), review, method, accepted: true };
}
beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "elements_service" });
  deps = { db: t.db, valkey: t.valkey.client, config: t.config, now: () => NOW };
}, 30000);
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  const a = await actor(t, "client", "client@example.com");
  const p = await loadPrincipal(t.db, a.userId);
  if (!p) throw new Error("Missing test customer");
  client = p;
});
async function enableCard() {
  await t.db.update(service).set({ currency: "EUR" });
  const owner = await actor(t, "owner", "salon@example.com");
  await writePaymentSettings(
    t.db,
    t.config.auth.secret,
    0,
    { active: "addon", credentials: { addon } },
    owner.userId,
  );
}
async function deposits() {
  const { version, ...terms } = DEFAULT_BOOKING_POLICY;
  await t.db.insert(bookingPolicy).values({ version, terms: { ...terms, enabled: true } });
}

test("catalog and slots never expose private services or staff and respect the booking switch", async () => {
  await t.db.update(service).set({ onlineBooking: false }).where(eq(service.id, f.colorId));
  await t.db
    .update(staffProfile)
    .set({ onlineBookable: false })
    .where(eq(staffProfile.id, f.beaId));
  const result = await bookingCatalog(deps);
  expect(result.services.map((s) => s.id)).toEqual([f.haircutId]);
  expect(result.staff).toEqual([{ id: f.anaId, displayName: "Ana", serviceIds: [f.haircutId] }]);
  const input = { serviceId: f.haircutId, date: MONDAY };
  const slots = await bookingSlots(deps, input);
  expect(slots.slots[0]).toMatchObject({ staffId: f.anaId, startsAt: MONDAY_0900 });
  expect(slots.slots.every((s) => s.staffId === f.anaId)).toBe(true);
  await expect(bookingSlots(deps, { ...input, serviceId: f.colorId })).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(bookingQuote(deps, { ...selection(), staffId: f.beaId })).rejects.toMatchObject({
    code: "slot_unavailable",
  });
  const request = await submission();
  await t.db.update(salonSettings).set({ onlineBookingEnabled: false });
  await expect(bookingCatalog(deps)).rejects.toMatchObject({ code: "online_booking_paused" });
  await expect(submitBooking(deps, client, request)).rejects.toMatchObject({
    code: "online_booking_paused",
  });
});

test("parallel cash retries create one unpaid visit, scoped to this flow and customer", async () => {
  const input = await submission();
  const results = await Promise.all([
    submitBooking(deps, client, input),
    submitBooking(deps, client, input),
  ]);
  const booking = {
    id: input.requestId,
    startsAt: input.startsAt,
    state: "confirmed",
    form: null,
  } as const;
  expect(results).toEqual([booking, booking]);
  expect(await t.db.select().from(appointment)).toHaveLength(1);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(0);
  expect(await bookingStatus(deps, client, booking.id)).toEqual(booking);
  const other = await actor(t, "client", "other@example.com");
  await expect(bookingStatus(deps, { ...client, ...other }, booking.id)).rejects.toMatchObject({
    code: "not_found",
  });
  await expect(submitBooking(deps, client, { ...input, method: "card" })).rejects.toMatchObject({
    code: "booking_intent_conflict",
  });
  const external = await createAppointment(
    t.db,
    {
      staffId: f.beaId,
      serviceIds: [f.haircutId],
      clientId: client.clientId!,
      startsAt: MONDAY_0900,
    },
    { userId: client.userId, role: "client" },
    { now: NOW },
  );
  await expect(bookingStatus(deps, client, external.id)).rejects.toMatchObject({
    code: "not_found",
  });
});

test("staff prices and approval terms must be re-reviewed before a slot is booked", async () => {
  const request = await submission();
  await t.db
    .update(serviceStaff)
    .set({ priceCents: 12500 })
    .where(and(eq(serviceStaff.serviceId, f.haircutId), eq(serviceStaff.staffId, f.anaId)));
  await expect(submitBooking(deps, client, request)).rejects.toMatchObject({
    code: "version_conflict",
  });
  expect(await t.db.select().from(appointment)).toHaveLength(0);
  await t.db.update(salonSettings).set({ onlineApprovalRequired: true });
  expect(await bookingQuote(deps, selection())).toMatchObject({
    totalCents: 12500,
    dueNowCents: 0,
    methods: ["cash"],
    approvalRequired: true,
  });
  const fresh = await submission();
  await expect(submitBooking(deps, client, { ...fresh, accepted: false })).rejects.toMatchObject({
    code: "validation_error",
  });
  expect(await submitBooking(deps, client, fresh)).toMatchObject({ state: "approval", form: null });
});

test("a required deposit cannot be skipped, doubled or settled by a browser return", async () => {
  await enableCard();
  await deposits();
  expect(await bookingQuote(deps, selection())).toMatchObject({
    provider: "addon",
    totalCents: 10000,
    dueNowCents: 2500,
    methods: ["card"],
    policy: { version: 1 },
  });
  const request = await submission("card");
  await expect(submitBooking(deps, client, { ...request, method: "cash" })).rejects.toMatchObject({
    code: "payment_unavailable",
  });
  expect(await t.db.select().from(appointment)).toHaveLength(0);
  const initial = await submitBooking(deps, client, request);
  expect(initial).toMatchObject({
    state: "payment",
    form: { method: "POST", fields: { AMOUNT: "2500" } },
  });
  const order = initial.form?.fields.ORDER_ID;
  if (!order) throw new Error("Missing hosted order");
  expect((await submitBooking(deps, client, request)).form?.fields.ORDER_ID).toBe(order);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(1);
  expect(await bookingStatus(deps, client, initial.id)).toMatchObject({
    state: "payment",
    form: null,
  });
  const fields = {
    TIMESTAMP: "20260302120000",
    MERCHANT_ID: addon.merchantId,
    ORDER_ID: order,
    RESULT: "00",
    MESSAGE: "AUTHORISED",
    PASREF: "123",
    AUTHCODE: "456",
  };
  const result = await t.app.request("/payments/addon/notify", {
    method: "POST",
    body: new URLSearchParams({
      ...fields,
      SHA1HASH: addonHash(addon.sharedSecret, Object.values(fields)),
    }),
  });
  expect(result.status).toBe(200);
  expect(await bookingStatus(deps, client, initial.id)).toMatchObject({
    state: "paid",
    form: null,
  });
  expect(await submitBooking(deps, client, request)).toMatchObject({ state: "paid", form: null });
});

test("configured card charges the full price when no deposit policy applies", async () => {
  await enableCard();
  expect(await bookingQuote(deps, selection())).toMatchObject({
    totalCents: 10000,
    dueNowCents: 10000,
    methods: ["cash", "card"],
    policy: null,
  });
  const request = await submission("card");
  expect(await submitBooking(deps, client, request)).toMatchObject({
    state: "payment",
    form: { fields: { AMOUNT: "10000" } },
  });
});

test("failed hosted initialization retries the same order and cannot cross from sandbox to live", async () => {
  await t.db.update(service).set({ currency: "EUR" });
  const orders: string[] = [];
  const gateway: NonNullable<AppDeps["paymentGateway"]> = {
    provider: "stripe",
    environment: "test",
    supportsBizum: false,
    async checkout({ order }) {
      orders.push(order);
      if (orders.length === 1) throw new Error("provider timed out");
      return { method: "GET", action: "https://checkout.stripe.com/c/pay/test", fields: {} };
    },
    async receive() {
      throw new Error("unexpected notification");
    },
    async refund() {
      throw new Error("unexpected refund");
    },
  };
  const testDeps = { ...deps, paymentGateway: gateway };
  const { review } = await bookingQuote(testDeps, selection());
  const input = {
    ...selection(),
    requestId: crypto.randomUUID(),
    review,
    accepted: true,
    method: "card" as const,
  };
  await expect(submitBooking(testDeps, client, input)).rejects.toMatchObject({
    code: "payment_unavailable",
  });
  expect((await bookingStatus(testDeps, client, input.requestId)).state).toBe("payment");
  expect((await submitBooking(testDeps, client, input)).form?.method).toBe("GET");
  expect(orders).toHaveLength(2);
  expect(orders[1]).toBe(orders[0]);
  expect(await t.db.select().from(appointment)).toHaveLength(1);
  expect(await t.db.select().from(checkoutPayment)).toHaveLength(1);
  const live = { ...deps, paymentGateway: { ...gateway, environment: "live" as const } };
  await expect(submitBooking(live, client, input)).rejects.toMatchObject({
    code: "payment_unavailable",
  });
  expect(orders).toHaveLength(2);
});

test("a second submitter cannot take the same slot and a missing provider cannot waive a deposit", async () => {
  await t.db.update(service).set({ currency: "EUR" });
  const input = await submission();
  const another = { ...input, requestId: crypto.randomUUID() };
  await submitBooking(deps, client, input);
  await expect(submitBooking(deps, client, another)).rejects.toMatchObject({
    code: "slot_unavailable",
  });
  await deposits();
  await expect(bookingQuote(deps, { ...selection(), staffId: f.beaId })).rejects.toMatchObject({
    code: "payment_unavailable",
  });
  expect(await t.db.select().from(appointment)).toHaveLength(1);
});

test("Redsys offers Bizum only on an enabled terminal and signs a hosted form", async () => {
  await t.db.update(service).set({ currency: "EUR" });
  const owner = await actor(t, "owner", "owner@example.com");
  const redsys = {
    provider: "redsys",
    merchantCode: "999008881",
    terminal: "001",
    environment: "test",
    secret: "test-key-1234567",
    bizumEnabled: true,
  } as const;
  await writePaymentSettings(
    t.db,
    t.config.auth.secret,
    0,
    { active: "redsys", credentials: { redsys } },
    owner.userId,
  );
  expect(await bookingQuote(deps, selection())).toMatchObject({
    provider: "redsys",
    methods: ["cash", "card", "bizum"],
  });
  const input = await submission("bizum");
  const { form } = await submitBooking(deps, client, input);
  expect(form?.action).toBe("https://sis-t.redsys.es:25443/sis/realizarPago");
  expect(form?.fields.Ds_Signature).toBeTruthy();
  const [payment] = await t.db.select().from(checkoutPayment);
  expect(payment).toMatchObject({ method: "online_bizum", amountCents: 10000, status: "pending" });
});
