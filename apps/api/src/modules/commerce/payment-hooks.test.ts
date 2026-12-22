import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  type Checkout,
  checkoutSchema,
  currentTerminalChargeSchema,
  paymentHookListSchema,
  paymentHookSchema,
  type TerminalCharge,
  terminalChargeSchema,
  terminalConnectionSchema,
} from "@sob/contracts";
import {
  appointment,
  appointmentService,
  counterPaymentMethod,
  paymentHook,
  paymentHookDelivery,
  terminalCharge,
  user,
} from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { signHook, verifyHook } from "./hook-request";
import { deliverPaymentHooks } from "./payment-hooks";

const CARD = "01900000-0000-7000-8000-000000000002";
const CASH = "01900000-0000-7000-8000-000000000001";
const URL_TPV = "https://tpv.example/charge";
let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
let ana: Actor;
let appointmentId: string;
let sent: { url: string; body: { id: string; type: string; data: never }; signature: string }[];
let answer: () => Response | Promise<Response>;
let hosts: Record<string, string[]>;
const hookFetch = async (url: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  sent.push({
    url,
    body: JSON.parse(String(init?.body)),
    signature: headers.get("x-nileo-signature") ?? "",
  });
  return answer();
};
const hookLookup = async (host: string) => hosts[host] ?? ["93.184.216.34"];
const deps = () => ({ db: t.db, config: t.config, hookFetch, hookLookup });
const call = (who: Actor | null, path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, who?.cookie);
const key = () => crypto.randomUUID();
const reply =
  (body: unknown, status = 200) =>
  () =>
    Response.json(body, { status });

async function sale(cents = 4500): Promise<Checkout> {
  const r = await call(owner, "/admin/commerce/checkouts", "POST", {
    idempotencyKey: key(),
    lines: [{ kind: "custom", description: "Corte", quantity: 1, unitAmountCents: cents }],
  });
  expect(r.status, await r.clone().text()).toBe(201);
  return checkoutSchema.parse(await r.json());
}
const receipt = async (id: string) =>
  checkoutSchema.parse(await (await call(owner, `/admin/commerce/checkouts/${id}`)).json());
async function connect(method = CARD) {
  const r = await call(owner, `/admin/commerce/counter-methods/${method}/terminal`, "PUT", {
    url: URL_TPV,
  });
  expect(r.status, await r.clone().text()).toBe(200);
  const connection = terminalConnectionSchema.parse(await r.json());
  if (!connection.secret) throw new Error("Missing secret");
  return connection.secret;
}
const charge = (id: string, body: Record<string, unknown> = {}, who = owner) =>
  call(who, `/admin/commerce/checkouts/${id}/terminal-charges`, "POST", {
    counterMethodId: CARD,
    amountCents: 4500,
    idempotencyKey: key(),
    ...body,
  });
async function started(id: string, body: Record<string, unknown> = {}) {
  const r = await charge(id, body);
  expect(r.status, await r.clone().text()).toBe(201);
  return terminalChargeSchema.parse(await r.json());
}
const current = async (id: string) =>
  currentTerminalChargeSchema.parse(
    await (await call(owner, `/admin/commerce/checkouts/${id}/terminal-charges/current`)).json(),
  ).charge;
async function until(id: string, status: TerminalCharge["status"]) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const found = await current(id);
    if (found?.status === status) return found;
    await Bun.sleep(20);
  }
  throw new Error(`The charge never became ${status}: ${JSON.stringify(await current(id))}`);
}
async function sentCount(count: number) {
  for (let attempt = 0; attempt < 100 && sent.length < count; attempt++) await Bun.sleep(20);
  expect(sent.length).toBe(count);
}
function callback(id: string, secret: string, body: unknown, at = new Date()) {
  const text = JSON.stringify(body);
  return t.app.request(`/payments/terminal/${id}`, {
    method: "POST",
    body: text,
    headers: {
      "content-type": "application/json",
      "x-nileo-signature": signHook(secret, text, at),
    },
  });
}

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "payhooks",
    deps: { hookFetch, hookLookup, now: () => new Date() },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  sent = [];
  hosts = {};
  answer = () => new Response(null, { status: 202 });
  const f = await seedFixtures(t.db);
  [owner, ana] = await Promise.all([
    actor(t, "owner", "owner@hooks.test"),
    actor(t, "staff", "ana@hooks.test", { staffProfileId: f.anaId }),
  ]);
  await t.db.update(user).set({ emailVerified: true });
  await t.db
    .insert(counterPaymentMethod)
    .values([
      { id: CASH, builtin: "cash", kind: "cash", position: 0 },
      { id: CARD, builtin: "external_card", kind: "card", position: 1 },
    ])
    .onConflictDoNothing();
  await t.db.update(counterPaymentMethod).set({ terminalUrl: null, terminalSecret: null });
  const [row] = await t.db
    .insert(appointment)
    .values({
      staffId: f.anaId,
      clientId: f.clientId,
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

test("only the owner connects a terminal, to a public https address, and its secret is shown once", async () => {
  const path = `/admin/commerce/counter-methods/${CARD}/terminal`;
  expect((await call(ana, path, "PUT", { url: URL_TPV })).status).toBe(403);
  expect((await call(ana, path)).status).toBe(403);
  for (const url of ["http://tpv.example/x", "https://192.168.1.20/x", "https://a:b@tpv.example/"])
    expect((await call(owner, path, "PUT", { url })).status).toBe(400);
  const secret = await connect();
  expect(secret).toStartWith("whsec_");
  expect(await (await call(owner, path)).json()).toEqual({ url: URL_TPV });
  const [stored] = await t.db
    .select()
    .from(counterPaymentMethod)
    .where(eq(counterPaymentMethod.id, CARD));
  expect(stored?.terminalSecret).not.toContain(secret);
  // Changing the address keeps the secret unless a new one is asked for.
  const moved = await (await call(owner, path, "PUT", { url: `${URL_TPV}/2` })).json();
  expect(moved).toEqual({ url: `${URL_TPV}/2` });
  // Staff only learn that the method has a terminal, never where it is.
  const capabilities = await (await call(ana, "/admin/commerce/capabilities")).text();
  expect(capabilities).toContain('"terminal":true');
  expect(capabilities).not.toContain("tpv.example");
  expect((await call(owner, path, "DELETE")).status).toBe(200);
  expect((await charge((await sale()).id)).status).toBe(409);
});

test("a terminal that answers at once records the payment", async () => {
  const secret = await connect();
  answer = reply({ status: "approved", reference: "OP-991" });
  const order = await sale();
  const first = await started(order.id);
  expect(first.status).toBe("waiting");
  const done = await until(order.id, "approved");
  expect(done.reference).toBe("OP-991");
  const paid = await receipt(order.id);
  expect(paid.status).toBe("paid");
  expect(paid.payments).toHaveLength(1);
  expect(paid.payments[0]).toMatchObject({
    id: done.paymentId ?? "",
    method: "external_card",
    counterMethodId: CARD,
    amountCents: 4500,
  });
  expect(sent[0]?.body).toMatchObject({
    id: first.id,
    type: "payment.requested",
    data: { amountCents: 4500, amount: "45.00", currency: "EUR", checkoutId: order.id },
  });
  expect(verifyHook(secret, JSON.stringify(sent[0]?.body), sent[0]?.signature)).toBe(true);
});

test("a terminal can answer later at its signed callback, only once", async () => {
  const secret = await connect();
  const order = await sale();
  const waiting = await started(order.id);
  await sentCount(1);
  expect(sent[0]?.body.data).toHaveProperty(
    "callbackUrl",
    `${t.config.auth.baseURL}/api/payments/terminal/${waiting.id}`,
  );
  // Nothing else can charge the receipt meanwhile.
  expect((await charge(order.id)).status).toBe(409);
  const manual = await call(owner, `/admin/commerce/checkouts/${order.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 4500,
    idempotencyKey: key(),
  });
  expect(manual.status).toBe(409);
  expect((await call(owner, `/admin/commerce/checkouts/${order.id}/void`, "POST", {})).status).toBe(
    409,
  );
  expect((await callback(waiting.id, "whsec_wrong", { status: "approved" })).status).toBe(401);
  const old = new Date(Date.now() - 10 * 60_000);
  expect((await callback(waiting.id, secret, { status: "approved" }, old)).status).toBe(401);
  expect((await callback(key(), secret, { status: "approved" })).status).toBe(401);
  expect((await callback(waiting.id, secret, { status: "maybe" })).status).toBe(400);
  expect((await callback(waiting.id, secret, { status: "approved" })).status).toBe(200);
  expect((await callback(waiting.id, secret, { status: "approved" })).status).toBe(200);
  expect((await callback(waiting.id, secret, { status: "declined" })).status).toBe(200);
  const paid = await receipt(order.id);
  expect([paid.status, paid.payments.length]).toEqual(["paid", 1]);
});

test("a declined card or an unreachable terminal leaves the receipt ready for another attempt", async () => {
  await connect();
  const order = await sale();
  answer = reply({ status: "declined", message: "Tarjeta rechazada" });
  await started(order.id);
  expect((await until(order.id, "declined")).message).toBe("Tarjeta rechazada");
  answer = reply({}, 500);
  await started(order.id);
  expect((await until(order.id, "failed")).message).toBe("HTTP 500");
  hosts["tpv.example"] = ["10.0.0.4"];
  sent = [];
  await started(order.id);
  expect((await until(order.id, "failed")).message).toBe("not_public");
  expect(sent).toHaveLength(0);
  expect((await receipt(order.id)).payments).toHaveLength(0);
});

test("the terminal is not asked for an amount the receipt would refuse", async () => {
  await connect();
  await connect(CASH);
  const order = await sale();
  expect((await charge(order.id, { amountCents: 4501 })).status).toBe(409);
  // Cash machines need an open drawer, like any other cash.
  expect((await charge(order.id, { counterMethodId: CASH })).status).toBe(409);
  expect(sent).toHaveLength(0);
  expect((await receipt(order.id)).payments).toHaveLength(0);
  const intent = { idempotencyKey: key() };
  const [a, b] = [await started(order.id, intent), await started(order.id, intent)];
  expect(a.id).toBe(b.id);
  await sentCount(1);
});

test("money collected after cancelling is recorded, or kept for review when it no longer fits", async () => {
  const secret = await connect();
  const first = await sale();
  const one = await started(first.id);
  await sentCount(1);
  expect(
    (await call(owner, `/admin/commerce/terminal-charges/${one.id}/cancel`, "POST", {})).status,
  ).toBe(200);
  await sentCount(2);
  expect(sent[1]?.body).toMatchObject({ type: "payment.cancelled", data: { chargeId: one.id } });
  expect((await callback(one.id, secret, { status: "approved" })).status).toBe(200);
  expect((await receipt(first.id)).status).toBe("paid");

  const second = await sale();
  const two = await started(second.id);
  await call(owner, `/admin/commerce/terminal-charges/${two.id}/cancel`, "POST", {});
  const manual = await call(owner, `/admin/commerce/checkouts/${second.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 4500,
    idempotencyKey: key(),
  });
  expect(manual.status).toBe(201);
  expect((await callback(two.id, secret, { status: "approved" })).status).toBe(200);
  expect((await current(second.id))?.status).toBe("unrecorded");
  expect((await receipt(second.id)).payments).toHaveLength(1);
  await call(owner, `/admin/commerce/terminal-charges/${two.id}/resolve`, "POST", {});
  expect((await current(second.id))?.status).toBe("resolved");

  const third = await sale();
  const three = await started(third.id);
  expect((await callback(three.id, secret, { status: "approved", amountCents: 4000 })).status).toBe(
    200,
  );
  expect(await current(third.id)).toMatchObject({
    status: "unrecorded",
    message: "amount_mismatch",
  });
  expect(
    (await call(owner, `/admin/commerce/terminal-charges/${three.id}/record`, "POST", {})).status,
  ).toBe(409);
});

test("a terminal that never answers stops blocking the receipt", async () => {
  await connect();
  const order = await sale();
  const waiting = await started(order.id);
  await t.db
    .update(terminalCharge)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(terminalCharge.id, waiting.id));
  expect((await current(order.id))?.status).toBe("expired");
  await started(order.id);
});

test("hooks tell other systems about every payment and refund, signed and with retries", async () => {
  const create = (body: unknown, who = owner) =>
    call(who, "/admin/commerce/payment-hooks", "POST", body);
  const input = {
    name: "Contabilidad",
    url: "https://hooks.example/nileo",
    events: ["payment.succeeded", "payment.refunded"],
  };
  expect((await create(input, ana)).status).toBe(403);
  expect((await create({ ...input, url: "https://localhost/x" })).status).toBe(400);
  const hook = paymentHookSchema.parse(await (await create(input)).json());
  expect(hook.secret).toStartWith("whsec_");
  const list = async () =>
    paymentHookListSchema.parse(await (await call(owner, "/admin/commerce/payment-hooks")).json())
      .hooks;
  expect((await list())[0]?.secret).toBeUndefined();

  const order = await sale();
  const pay = await call(owner, `/admin/commerce/checkouts/${order.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 4500,
    idempotencyKey: key(),
  });
  const { payment } = (await pay.json()) as { payment: { id: string } };
  answer = reply({}, 503);
  expect(await deliverPaymentHooks(deps())).toBe(1);
  expect((await list())[0]?.deliveries[0]).toMatchObject({
    status: "pending",
    attempts: 1,
    responseStatus: 503,
  });
  expect(await deliverPaymentHooks(deps())).toBe(0);
  answer = () => new Response("ok");
  const delivery = (await list())[0]?.deliveries[0];
  await call(
    owner,
    `/admin/commerce/payment-hooks/${hook.id}/deliveries/${delivery?.id}/retry`,
    "POST",
    {},
  );
  expect(await deliverPaymentHooks(deps())).toBe(1);
  expect((await list())[0]?.deliveries[0]?.status).toBe("delivered");
  expect(sent[1]?.body.id).toBe(sent[0]?.body.id ?? "");
  expect(sent[1]?.body).toMatchObject({
    type: "payment.succeeded",
    data: {
      payment: { id: payment.id, method: "external_card", amountCents: 4500 },
      receipt: { id: order.id, status: "paid", totalCents: 4500 },
    },
  });
  expect(verifyHook(hook.secret ?? "", JSON.stringify(sent[1]?.body), sent[1]?.signature)).toBe(
    true,
  );

  const refund = await call(owner, `/admin/commerce/payments/${payment.id}/refunds`, "POST", {
    amountCents: 1000,
    reason: "Producto devuelto",
    idempotencyKey: key(),
  });
  expect(refund.status, await refund.clone().text()).toBe(201);
  expect(await deliverPaymentHooks(deps())).toBe(1);
  expect(sent[2]?.body).toMatchObject({
    type: "payment.refunded",
    data: { refund: { amountCents: 1000 }, payment: { id: payment.id } },
  });

  // A switched off hook gets nothing, and the last failure is final.
  await call(owner, `/admin/commerce/payment-hooks/${hook.id}`, "PATCH", { enabled: false });
  await call(owner, `/admin/commerce/checkouts/${(await sale()).id}/payments`, "POST", {
    method: "external_card",
    amountCents: 4500,
    idempotencyKey: key(),
  });
  expect(await deliverPaymentHooks(deps())).toBe(0);
  await call(owner, `/admin/commerce/payment-hooks/${hook.id}`, "PATCH", { enabled: true });
  await t.db
    .update(paymentHookDelivery)
    .set({ attempts: 6, deliveredAt: null, nextAttemptAt: new Date() })
    .where(eq(paymentHookDelivery.event, "payment.refunded"));
  answer = reply({}, 500);
  await deliverPaymentHooks(deps());
  expect((await list())[0]?.deliveries[0]).toMatchObject({ status: "failed", nextAttemptAt: null });
  expect(
    await (await call(owner, `/admin/commerce/payment-hooks/${hook.id}/test`, "POST", {})).json(),
  ).toEqual({ ok: false, status: 500, error: "http" });
  expect((await call(owner, `/admin/commerce/payment-hooks/${hook.id}`, "DELETE")).status).toBe(
    200,
  );
  expect(await t.db.$count(paymentHook)).toBe(0);
});

test("an unpaid appointment receipt can take extras, a discount and a tip", async () => {
  const made = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: key(),
  });
  const original = checkoutSchema.parse(await made.json());
  const body = {
    lines: [{ kind: "custom", description: "Tratamiento", quantity: 1, unitAmountCents: 2000 }],
    discountCents: 1200,
    tipCents: 500,
    idempotencyKey: key(),
  };
  const revise = (id: string, input: unknown = body, who = owner) =>
    call(who, `/admin/commerce/checkouts/${id}/revise`, "POST", input);
  const r = await revise(original.id);
  expect(r.status, await r.clone().text()).toBe(201);
  const revised = checkoutSchema.parse(await r.json());
  expect(revised).toMatchObject({
    appointmentId,
    subtotalCents: 12000,
    discountCents: 1200,
    manualDiscountCents: 1200,
    tipCents: 500,
    totalCents: 11300,
  });
  expect(revised.lines.map((line) => [line.description, line.extra])).toEqual([
    ["Haircut", false],
    ["Tratamiento", true],
  ]);
  expect((await receipt(original.id)).status).toBe("void");
  // The same request again finds the same receipt; another one on the old receipt is refused.
  expect(checkoutSchema.parse(await (await revise(original.id)).json()).id).toBe(revised.id);
  expect((await revise(original.id, { ...body, idempotencyKey: key() })).status).toBe(409);
  await call(owner, `/admin/commerce/checkouts/${revised.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 1000,
    idempotencyKey: key(),
  });
  expect((await revise(revised.id, { ...body, idempotencyKey: key() })).status).toBe(409);
});

test("a revised receipt keeps the final price already agreed for a variable service", async () => {
  await t.db.update(appointmentService).set({ priceType: "variable", priceCents: 0 });
  const made = await call(owner, "/admin/commerce/checkouts", "POST", {
    appointmentId,
    idempotencyKey: key(),
  });
  const original = checkoutSchema.parse(await made.json());
  const extras = (discountCents: number) => ({
    lines: [{ kind: "custom", description: "Laca", quantity: 1, unitAmountCents: 1000 }],
    discountCents,
    tipCents: 0,
    idempotencyKey: key(),
  });
  const path = (id: string) => `/admin/commerce/checkouts/${id}/revise`;
  expect((await call(owner, path(original.id), "POST", extras(100))).status).toBe(400);
  const priced = await call(owner, `/admin/commerce/checkouts/${original.id}/prices`, "PUT", {
    version: 1,
    lines: [{ id: original.lines[0]?.id, unitAmountCents: 7000 }],
  });
  expect(priced.status, await priced.clone().text()).toBe(200);
  const revised = await call(owner, path(original.id), "POST", extras(100));
  expect(revised.status, await revised.clone().text()).toBe(201);
  expect(checkoutSchema.parse(await revised.json())).toMatchObject({
    subtotalCents: 8000,
    totalCents: 7900,
  });
});
