import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cancellationFeeListSchema, checkoutSchema } from "@sob/contracts";
import { auditLog, cancellationFee, clientProfile, service, staffProfile } from "@sob/db";
import { eq } from "drizzle-orm";
import {
  type Actor,
  actor,
  type Fixtures,
  json,
  MONDAY_0900,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { updateAppointment } from "../appointments/service";

let t: Awaited<ReturnType<typeof setupApiTest>>;
let f: Fixtures;
let owner: Actor;
let client: Actor;
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);
const policy = {
  enabled: true,
  depositKind: "percent",
  depositValue: 2500,
  holdMinutes: 15,
  cancellationWindowMinutes: 1440,
  lateCancellationBasisPoints: 2500,
  noShowBasisPoints: 5000,
  trustedExempt: true,
  version: 1,
};
async function enable() {
  const r = await call(owner, "/admin/settings/booking-policy", "PUT", policy);
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as { version: number };
}
type Booked = { id: string; version: number; protection: { checkoutId: string } };
/** A booking made at the counter without a deposit: the manager waives the signal. */
async function counterBooking(startsAt = MONDAY_0900) {
  await enable();
  const r = await call(owner, "/appointments", "POST", {
    staffId: f.anaId,
    serviceIds: [f.haircutId],
    startsAt,
    clientId: client.clientId,
    protectionWaiverReason: "Booked by phone, pays on arrival",
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()) as Booked;
}
async function close(a: Booked, status: "no_show" | "cancelled", now = new Date(MONDAY_0900)) {
  await updateAppointment(
    t.db,
    a.id,
    { version: a.version, status },
    { userId: owner.userId },
    { now },
  );
}
const fees = async (who = owner, query = "") => {
  const r = await call(who, `/admin/commerce/cancellation-fees${query}`);
  expect(r.status, await r.clone().text()).toBe(200);
  return cancellationFeeListSchema.parse(await r.json()).fees;
};

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "cancellation_fees" });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  f = await seedFixtures(t.db);
  await t.db.update(service).set({ currency: "EUR" });
  [owner, client] = await Promise.all([
    actor(t, "owner", "owner@fees.test"),
    actor(t, "client", "buyer@fees.test"),
  ]);
});

test("a no-show without a deposit leaves the whole fee pending, listed with the visit", async () => {
  const a = await counterBooking();
  await close(a, "no_show");
  const [fee] = await fees();
  expect(fee).toMatchObject({
    appointmentId: a.id,
    clientId: client.clientId,
    staffId: f.anaId,
    kind: "no_show",
    feeCents: 5000,
    coveredCents: 0,
    amountCents: 5000,
    status: "pending",
    checkoutId: null,
    serviceNames: ["Haircut"],
  });
  expect(await fees(owner, `?appointmentId=${a.id}&status=all`)).toHaveLength(1);
});

test("a deposit covers part of the fee and only the remainder stays pending", async () => {
  const p = await enable();
  const booked = await call(client, "/appointments", "POST", {
    staffId: f.anaId,
    serviceIds: [f.haircutId],
    startsAt: MONDAY_0900,
    protectionAcceptedTotalCents: 10000,
    protectionAcceptedVersion: p.version,
  });
  const a = (await booked.json()) as Booked;
  const paid = await call(
    owner,
    `/admin/commerce/checkouts/${a.protection.checkoutId}/payments`,
    "POST",
    {
      method: "external_card",
      amountCents: 2500,
      idempotencyKey: crypto.randomUUID(),
    },
  );
  expect(paid.status).toBe(201);
  await close({ ...a, version: a.version + 1 }, "no_show");
  expect(await fees()).toMatchObject([
    { feeCents: 5000, coveredCents: 2500, amountCents: 2500, status: "pending" },
  ]);
});

test("early cancellations and trusted clients owe nothing", async () => {
  const early = await counterBooking();
  await close(early, "cancelled", new Date("2026-03-02T12:00:00Z"));
  await t.db
    .update(clientProfile)
    .set({ bookingAccess: "trusted" })
    .where(eq(clientProfile.id, client.clientId ?? ""));
  const r = await call(client, "/appointments", "POST", {
    staffId: f.anaId,
    serviceIds: [f.haircutId],
    startsAt: "2026-03-09T14:00:00.000Z",
  });
  expect(r.status, await r.clone().text()).toBe(201);
  await close((await r.json()) as Booked, "no_show", new Date("2026-03-09T15:00:00Z"));
  expect(await fees(owner, "?status=all")).toHaveLength(0);
});

test("a late cancellation is collected at the counter once and then counts as paid", async () => {
  const a = await counterBooking();
  await close(a, "cancelled", new Date("2026-03-09T06:00:00Z"));
  const [fee] = await fees();
  expect(fee).toMatchObject({ kind: "late_cancellation", amountCents: 2500 });
  if (!fee) throw new Error("missing fee");
  const charge = () =>
    call(owner, `/admin/commerce/cancellation-fees/${fee.id}/checkout`, "POST", {
      idempotencyKey: "fee-charge-1",
    });
  const first = await charge();
  expect(first.status, await first.clone().text()).toBe(201);
  const receipt = checkoutSchema.parse(await first.json());
  expect(receipt).toMatchObject({
    clientId: client.clientId,
    staffId: f.anaId,
    appointmentId: null,
    totalCents: 2500,
    status: "open",
    lines: [{ kind: "cancellation_fee", quantity: 1, unitAmountCents: 2500, taxBasisPoints: 0 }],
  });
  expect(checkoutSchema.parse(await (await charge()).json()).id).toBe(receipt.id);
  const pay = await call(owner, `/admin/commerce/checkouts/${receipt.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 2500,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(pay.status).toBe(201);
  expect(await fees()).toHaveLength(0);
  expect(await fees(owner, "?status=all")).toMatchObject([
    { status: "paid", checkoutId: receipt.id },
  ]);
  const waive = await call(owner, `/admin/commerce/cancellation-fees/${fee.id}/waive`, "POST", {
    reason: "Too late to waive",
  });
  expect(waive.status).toBe(409);
});

test("waiving needs a reason and refund access, voids an unpaid charge and is audited", async () => {
  const a = await counterBooking();
  await close(a, "no_show");
  const [fee] = await fees();
  if (!fee) throw new Error("missing fee");
  const started = await call(
    owner,
    `/admin/commerce/cancellation-fees/${fee.id}/checkout`,
    "POST",
    {
      idempotencyKey: "fee-charge-2",
    },
  );
  const receipt = checkoutSchema.parse(await started.json());
  const professional = await actor(t, "staff", "pro@fees.test", { staffProfileId: f.anaId });
  await t.db
    .update(staffProfile)
    .set({ accessPreset: "professional" })
    .where(eq(staffProfile.id, f.anaId));
  const path = `/admin/commerce/cancellation-fees/${fee.id}/waive`;
  expect((await call(professional, path, "POST", { reason: "Family emergency" })).status).toBe(403);
  expect((await call(owner, path, "POST", { reason: "" })).status).toBe(400);
  const waived = await call(owner, path, "POST", { reason: "Family emergency" });
  expect(waived.status, await waived.clone().text()).toBe(200);
  expect(await waived.json()).toMatchObject({ status: "waived", waiverReason: "Family emergency" });
  expect(await fees()).toHaveLength(0);
  expect(await (await call(owner, `/admin/commerce/checkouts/${receipt.id}`)).json()).toMatchObject(
    { status: "void" },
  );
  const [row] = await t.db.select().from(cancellationFee);
  expect(row?.waivedBy).toBe(owner.userId);
  const audits = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.cancellation_fee_waived"));
  expect(audits).toHaveLength(1);
  expect(audits[0]?.metadata).toMatchObject({ reason: "Family emergency", amountCents: 5000 });
});
