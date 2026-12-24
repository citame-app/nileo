import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  checkoutSchema,
  counterPaymentMethodListSchema,
  counterPaymentMethodSchema,
  paymentCapabilitiesSchema,
} from "@sob/contracts";
import {
  appointment,
  appointmentService,
  auditLog,
  checkoutLine,
  clientProfile,
  commissionAccrual,
  staffProfile,
  user,
} from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { mailTo } from "../../../test/mail";
import { FakeEmailProvider } from "../../notifications/providers/fake";

const email = new FakeEmailProvider();
let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let ana: Actor;
let bea: Actor;
let client: Actor;
let appointmentId: string;
const key = () => crypto.randomUUID();
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(
    new Date(),
  );
async function sale(body: Record<string, unknown>, who = owner) {
  const r = await call(who, "/admin/commerce/checkouts", "POST", {
    idempotencyKey: key(),
    ...body,
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return checkoutSchema.parse(await r.json());
}
const pay = (id: string, body: Record<string, unknown>, who = owner) =>
  call(who, `/admin/commerce/checkouts/${id}/payments`, "POST", {
    idempotencyKey: key(),
    ...body,
  });
const methods = async () =>
  counterPaymentMethodListSchema.parse(
    await (await call(owner, "/admin/commerce/counter-methods")).json(),
  ).methods;
const capabilities = async (who = owner) =>
  paymentCapabilitiesSchema.parse(await (await call(who, "/admin/commerce/capabilities")).json());
const commissionPolicy = (staffId: string | null) =>
  call(owner, `/admin/accounting/staff/${staffId}/policy`, "PUT", {
    serviceBasisPoints: 1000,
    productBasisPoints: 1000,
    version: null,
  });

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "counter", deps: { emailProvider: email } });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  email.calls.length = 0;
  const f = await seedFixtures(t.db);
  [owner, ana, bea, client] = await Promise.all([
    actor(t, "owner", "owner@counter.test"),
    actor(t, "staff", "ana@counter.test", { staffProfileId: f.anaId }),
    actor(t, "staff", "bea@counter.test", { staffProfileId: f.beaId }),
    actor(t, "client", "client@counter.test"),
  ]);
  await t.db.update(user).set({ emailVerified: true });
  const [row] = await t.db
    .insert(appointment)
    .values({
      staffId: f.anaId,
      clientId: client.clientId ?? f.clientId,
      startsAt: new Date("2026-03-09T12:00:00Z"),
      endsAt: new Date("2026-03-09T13:00:00Z"),
    })
    .returning();
  if (!row) throw new Error("Missing appointment");
  appointmentId = row.id;
  await t.db.insert(appointmentService).values({
    appointmentId,
    serviceId: f.haircutId,
    position: 0,
    name: "Haircut",
    durationMinutes: 45,
    bufferMinutes: 15,
    priceCents: 10000,
    currency: "EUR",
  });
});

test("the owner renames and disables built-in counter methods and adds new ones", async () => {
  const initial = await methods();
  expect(initial.map((m) => [m.builtin, m.kind, m.enabled, m.name])).toEqual([
    ["cash", "cash", true, null],
    ["external_card", "card", true, null],
  ]);
  const create = (body: unknown, who = owner) =>
    call(who, "/admin/commerce/counter-methods", "POST", body);
  expect((await create({ name: "Bizum", kind: "other" }, ana)).status).toBe(403);
  expect((await create({ name: " ", kind: "other" })).status).toBe(400);
  const bizum = await create({ name: "Bizum", kind: "other" });
  expect(bizum.status, await bizum.clone().text()).toBe(201);
  expect(counterPaymentMethodSchema.parse(await bizum.json())).toMatchObject({
    builtin: null,
    name: "Bizum",
    kind: "other",
    enabled: true,
  });
  const [cash, card] = initial;
  const patch = (id: string | undefined, body: unknown) =>
    call(owner, `/admin/commerce/counter-methods/${id}`, "PATCH", body);
  expect((await patch(cash?.id, { name: "Efectivo en caja" })).status).toBe(200);
  expect((await patch(card?.id, { enabled: false })).status).toBe(200);
  const listed = await capabilities(ana);
  expect(listed.counterMethods?.map((m) => [m.name, m.enabled])).toEqual([
    ["Efectivo en caja", true],
    [null, false],
    ["Bizum", true],
  ]);
  expect((await patch(cash?.id, { name: null })).status).toBe(200);
  expect((await methods())[0]?.name).toBeNull();
  const audits = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.entity, "counter_payment_method"));
  expect(audits.length).toBe(4);
});

test("counter payments keep their method name and reports group by it", async () => {
  const transfer = counterPaymentMethodSchema.parse(
    await (
      await call(owner, "/admin/commerce/counter-methods", "POST", {
        name: "Transferencia",
        kind: "other",
      })
    ).json(),
  );
  const amex = counterPaymentMethodSchema.parse(
    await (
      await call(owner, "/admin/commerce/counter-methods", "POST", { name: "Amex", kind: "card" })
    ).json(),
  );
  const receipt = await sale({
    lines: [{ kind: "custom", description: "Mascarilla", quantity: 1, unitAmountCents: 3000 }],
  });
  expect((await pay(receipt.id, { method: "external_other", amountCents: 1000 })).status).toBe(400);
  expect(
    (
      await pay(receipt.id, {
        method: "external_card",
        counterMethodId: transfer.id,
        amountCents: 1000,
      })
    ).status,
  ).toBe(400);
  const first = await pay(receipt.id, {
    method: "external_other",
    counterMethodId: transfer.id,
    amountCents: 1000,
  });
  expect(first.status, await first.clone().text()).toBe(201);
  expect(
    (
      await pay(receipt.id, {
        method: "external_card",
        counterMethodId: amex.id,
        amountCents: 2000,
      })
    ).status,
  ).toBe(201);
  const paid = checkoutSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${receipt.id}`)).json(),
  );
  expect(paid.status).toBe("paid");
  expect(paid.payments.map((p) => [p.method, p.methodLabel, p.counterMethodId])).toEqual([
    ["external_other", "Transferencia", transfer.id],
    ["external_card", "Amex", amex.id],
  ]);
  await call(owner, `/admin/commerce/counter-methods/${transfer.id}`, "PATCH", {
    enabled: false,
  });
  const other = await sale({
    lines: [{ kind: "custom", description: "Laca", quantity: 1, unitAmountCents: 500 }],
  });
  expect(
    (
      await pay(other.id, {
        method: "external_other",
        counterMethodId: transfer.id,
        amountCents: 500,
      })
    ).status,
  ).toBe(409);
  const report = (await (
    await call(owner, `/admin/accounting/sales?from=${today()}&to=${today()}`)
  ).json()) as { methods: { method: string; label?: string | null; collectedCents: number }[] };
  expect(report.methods).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: "external_other",
        label: "Transferencia",
        collectedCents: 1000,
      }),
      expect.objectContaining({ method: "external_card", label: "Amex", collectedCents: 2000 }),
    ]),
  );
});

test("a disabled built-in method is refused and a cash-kind method uses the cash drawer", async () => {
  const [cash] = await methods();
  await call(owner, `/admin/commerce/counter-methods/${cash?.id}`, "PATCH", { enabled: false });
  const receipt = await sale({
    lines: [{ kind: "custom", description: "Cera", quantity: 1, unitAmountCents: 1000 }],
  });
  await call(owner, "/admin/commerce/cash-sessions", "POST", { openingCents: 0 });
  expect((await pay(receipt.id, { method: "cash", amountCents: 1000 })).status).toBe(409);
  const tin = counterPaymentMethodSchema.parse(
    await (
      await call(owner, "/admin/commerce/counter-methods", "POST", { name: "Bote", kind: "cash" })
    ).json(),
  );
  const paid = await pay(receipt.id, {
    method: "cash",
    counterMethodId: tin.id,
    amountCents: 1000,
  });
  expect(paid.status, await paid.clone().text()).toBe(201);
  const session = (await (await call(owner, "/admin/commerce/cash-sessions/current")).json()) as {
    session: { expectedCents: number };
  };
  expect(session.session.expectedCents).toBe(1000);
});

test("tips can be switched off and the receipt footer reaches the counter", async () => {
  expect(await capabilities()).toMatchObject({ tipsEnabled: true, receiptFooter: null });
  const update = await call(owner, "/admin/settings", "PATCH", {
    tipsEnabled: false,
    receiptFooter: "  Gracias por tu visita  ",
  });
  expect(update.status, await update.clone().text()).toBe(200);
  expect(await update.json()).toMatchObject({
    tipsEnabled: false,
    receiptFooter: "Gracias por tu visita",
  });
  expect(await capabilities(ana)).toMatchObject({
    tipsEnabled: false,
    receiptFooter: "Gracias por tu visita",
  });
  const tipped = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    tipCents: 500,
    idempotencyKey: key(),
  });
  expect(tipped.status).toBe(400);
  await sale({ appointmentId });
  expect((await call(owner, "/admin/settings", "PATCH", { receiptFooter: "" })).status).toBe(200);
  expect((await capabilities()).receiptFooter).toBeNull();
  expect(
    (await call(owner, "/admin/settings", "PATCH", { receiptFooter: "x".repeat(501) })).status,
  ).toBe(400);
});

test("each line credits its own professional, and reassigning keeps the amounts", async () => {
  expect((await commissionPolicy(ana.staffId)).status).toBe(200);
  expect((await commissionPolicy(bea.staffId)).status).toBe(200);
  const receipt = await sale({
    staffId: ana.staffId,
    lines: [
      { kind: "custom", description: "Peinado", quantity: 1, unitAmountCents: 2000 },
      {
        kind: "custom",
        description: "Champú",
        quantity: 1,
        unitAmountCents: 1000,
        staffId: bea.staffId,
      },
    ],
  });
  expect(receipt.lines.map((line) => line.staffId)).toEqual([ana.staffId, bea.staffId]);
  // Custom lines earn no commission: switch them to catalog kinds to accrue.
  await t.db
    .update(checkoutLine)
    .set({ kind: "service" })
    .where(eq(checkoutLine.checkoutId, receipt.id));
  expect((await pay(receipt.id, { method: "external_card", amountCents: 3000 })).status).toBe(201);
  const earned = async () =>
    (await t.db.select().from(commissionAccrual))
      .sort((a, b) => a.earnedCents - b.earnedCents)
      .map((row) => `${row.staffId}:${row.earnedCents}`);
  expect(await earned()).toEqual([`${bea.staffId}:100`, `${ana.staffId}:200`]);
  const [first, second] = receipt.lines;
  const path = `/admin/commerce/checkouts/${receipt.id}/attribution`;
  const body = { lines: [{ id: first?.id, staffId: bea.staffId }] };
  expect((await call(ana, path, "PUT", body)).status).toBe(403);
  expect(
    (await call(owner, path, "PUT", { lines: [{ id: crypto.randomUUID(), staffId: bea.staffId }] }))
      .status,
  ).toBe(404);
  const moved = await call(owner, path, "PUT", body);
  expect(moved.status, await moved.clone().text()).toBe(200);
  const after = checkoutSchema.parse(await moved.json());
  expect(after.lines.map((line) => [line.id, line.staffId])).toEqual([
    [first?.id, bea.staffId],
    [second?.id, bea.staffId],
  ]);
  expect(after.totalCents).toBe(receipt.totalCents);
  expect(after.taxCents).toBe(receipt.taxCents);
  expect(await earned()).toEqual([`${bea.staffId}:100`, `${bea.staffId}:200`]);
  const [audit] = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.checkout_attribution_changed"));
  expect(audit?.metadata).toMatchObject({
    lines: [{ id: first?.id, fromStaffId: ana.staffId, toStaffId: bea.staffId }],
  });
});

test("appointment lines default to the booked professional and a staff sale filter includes lines", async () => {
  const receipt = await sale({ appointmentId });
  expect(receipt.lines.map((line) => line.staffId)).toEqual([ana.staffId]);
  const counter = await sale({
    staffId: ana.staffId,
    lines: [
      {
        kind: "custom",
        description: "Uñas",
        quantity: 1,
        unitAmountCents: 1500,
        staffId: bea.staffId,
      },
    ],
  });
  expect((await pay(counter.id, { method: "external_card", amountCents: 1500 })).status).toBe(201);
  const report = (await (
    await call(
      owner,
      `/admin/accounting/sales?from=${today()}&to=${today()}&staffId=${bea.staffId}`,
    )
  ).json()) as { collectedCents: number };
  expect(report.collectedCents).toBe(1500);
});

test("a receipt goes by email to the client or another address, audited and limited", async () => {
  await call(owner, "/admin/settings", "PATCH", { receiptFooter: "IBAN para reservas: ES00" });
  const receipt = await sale({ appointmentId });
  expect((await pay(receipt.id, { method: "external_card", amountCents: 10000 })).status).toBe(201);
  const path = `/admin/commerce/checkouts/${receipt.id}/email`;
  const recipient = await call(owner, path);
  expect(await recipient.json()).toEqual({ email: "client@counter.test" });
  const sent = await call(owner, path, "POST", {});
  expect(sent.status, await sent.clone().text()).toBe(202);
  expect(await sent.json()).toEqual({ status: "queued", email: "client@counter.test" });
  const message = await mailTo(email, "client@counter.test");
  expect(message.text).toContain("Haircut");
  expect(message.text).toContain("100.00");
  expect(message.text).toContain("IBAN para reservas: ES00");
  expect((await call(owner, path, "POST", { email: "not-an-email" })).status).toBe(400);
  const other = await call(owner, path, "POST", { email: "family@counter.test" });
  expect(other.status).toBe(202);
  await mailTo(email, "family@counter.test");
  expect((await call(owner, path, "POST", { email: "family@counter.test" })).status).toBe(429);
  const audits = await t.db
    .select()
    .from(auditLog)
    .where(eq(auditLog.action, "commerce.receipt_emailed"));
  expect(audits.map((row) => row.metadata)).toEqual([
    { toClientEmail: true },
    { toClientEmail: false },
  ]);
  await t.db
    .update(clientProfile)
    .set({ userId: null, email: null })
    .where(eq(clientProfile.id, client.clientId ?? ""));
  expect(await (await call(owner, path)).json()).toEqual({ email: null });
  expect((await call(owner, path, "POST", {})).status).toBe(409);
  await t.db.update(staffProfile).set({ accessPreset: "restricted" });
  expect((await call(bea, path, "POST", {})).status).toBe(403);
});
