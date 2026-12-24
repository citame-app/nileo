import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { checkoutSchema, paymentCapabilitiesSchema, startedPaymentSchema } from "@sob/contracts";
import { checkoutPayment } from "@sob/db";
import { eq } from "drizzle-orm";
import { type Actor, actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { addonHash } from "../../payments/addon";
import { StripeGateway, stripeSignature } from "../../payments/stripe";

const stripeConfig = {
  secretKey: "sk_test_51Fixture0000000000",
  webhookSecret: "whsec_fixture000000000000000000",
  publicURL: "http://localhost:3000",
};
const stripeCalls: { url: string; body: URLSearchParams }[] = [];
const gateway = new StripeGateway(stripeConfig, async (url, init) => {
  const body = new URLSearchParams(String(init.body ?? ""));
  stripeCalls.push({ url, body });
  if (url.endsWith("/checkout/sessions"))
    return Response.json({
      id: "cs_test_1",
      object: "checkout.session",
      url: `https://checkout.stripe.com/c/pay/cs_test_${body.get("client_reference_id")}`,
    });
  return Response.json({
    id: "re_1",
    object: "refund",
    amount: Number(body.get("amount")),
    currency: "eur",
    payment_intent: body.get("payment_intent"),
    status: "succeeded",
  });
});

let t: Awaited<ReturnType<typeof setupApiTest>>;
let owner: Actor;
const call = (path: string, body?: unknown) =>
  json(t.app, path, body ? "POST" : "GET", body, owner.cookie);

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "payment_providers",
    env: {
      PAYMENT_PROVIDER: "stripe",
      STRIPE_SECRET_KEY: stripeConfig.secretKey,
      STRIPE_WEBHOOK_SECRET: stripeConfig.webhookSecret,
      // Configured but not active: it only answers for orders it holds.
      ADDON_MERCHANT_ID: "citametest",
      ADDON_SHARED_SECRET: "secret",
    },
    deps: { paymentGateway: gateway },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  owner = await actor(t, "owner", "providers-owner@example.com");
  stripeCalls.length = 0;
});

async function startCardPayment() {
  const sale = await call("/admin/commerce/checkouts", {
    lines: [{ kind: "custom", description: "Treatment", quantity: 1, unitAmountCents: 2500 }],
    idempotencyKey: crypto.randomUUID(),
  });
  const checkoutId = ((await sale.json()) as { id: string }).id;
  const response = await call(`/admin/commerce/checkouts/${checkoutId}/payments`, {
    amountCents: 2500,
    method: "online_card",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return { checkoutId, started: startedPaymentSchema.parse(await response.json()) };
}

function webhook(order: string, type = "checkout.session.completed") {
  const body = JSON.stringify({
    id: "evt_1",
    object: "event",
    livemode: false,
    type,
    data: {
      object: {
        object: "checkout.session",
        client_reference_id: order,
        payment_status: "paid",
        amount_total: 2500,
        currency: "eur",
        payment_intent: "pi_3Fixture0001",
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  return t.app.request("/payments/stripe/notify", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${ts},v1=${stripeSignature(stripeConfig.webhookSecret, ts, body)}`,
    },
    body,
  });
}

test("capabilities name the active provider without Bizum", async () => {
  const capabilities = paymentCapabilitiesSchema.parse(
    await (await call("/admin/commerce/capabilities")).json(),
  );
  expect(capabilities).toMatchObject({ provider: "stripe", card: true, bizum: false });
  const bizum = await call(
    `/admin/commerce/checkouts/${(await startCardPayment()).checkoutId}/payments`,
    { amountCents: 100, method: "online_bizum", idempotencyKey: crypto.randomUUID() },
  );
  expect(bizum.status).toBe(503);
});

test("a Stripe card payment settles only through the signed webhook and refunds its intent", async () => {
  const { checkoutId, started } = await startCardPayment();
  const order = started.payment.order ?? "";
  expect(started.form).toEqual({
    method: "GET",
    action: `https://checkout.stripe.com/c/pay/cs_test_${order}`,
    fields: {},
  });
  const [stored] = await t.db
    .select()
    .from(checkoutPayment)
    .where(eq(checkoutPayment.id, started.payment.id));
  expect(stored?.provider).toBe("stripe");
  expect(stored?.status).toBe("pending");

  // Unsigned or wrongly signed callbacks change nothing.
  const forged = await t.app.request("/payments/stripe/notify", {
    method: "POST",
    headers: { "stripe-signature": "t=1,v1=00" },
    body: "{}",
  });
  expect(forged.status).toBe(400);

  expect((await webhook(order)).status).toBe(200);
  expect((await webhook(order)).status).toBe(200); // Stripe retries are idempotent.
  const receipt = checkoutSchema.parse(
    await (await call(`/admin/commerce/checkouts/${checkoutId}`)).json(),
  );
  expect(receipt.status).toBe("paid");
  expect(receipt.payments[0]).toMatchObject({ provider: "stripe", status: "succeeded" });

  const refund = await call(`/admin/commerce/payments/${started.payment.id}/refunds`, {
    amountCents: 700,
    reason: "Customer requested",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refund.status, await refund.clone().text()).toBe(201);
  const { id } = (await refund.json()) as { id: string };
  const executed = await call(`/admin/commerce/refunds/${id}/execute`, {});
  expect(executed.status, await executed.clone().text()).toBe(200);
  expect(((await executed.json()) as { status: string }).status).toBe("succeeded");
  const sent = stripeCalls.find((entry) => entry.url.endsWith("/refunds"));
  expect(sent?.body.get("payment_intent")).toBe("pi_3Fixture0001");
  expect(sent?.body.get("amount")).toBe("700");
});

test("resuming a pending Stripe order reopens its hosted page", async () => {
  const { checkoutId, started } = await startCardPayment();
  const resumed = await call(
    `/admin/commerce/checkouts/${checkoutId}/payments/${started.payment.id}/continue`,
    {},
  );
  expect(resumed.status).toBe(200);
  expect(((await resumed.json()) as { method: string }).method).toBe("GET");
});

test("another provider's valid signature cannot settle a Stripe order", async () => {
  const { started } = await startCardPayment();
  const order = started.payment.order ?? "";
  const fields: Record<string, string> = {
    TIMESTAMP: "20261206100005",
    MERCHANT_ID: "citametest",
    ORDER_ID: order,
    RESULT: "00",
    MESSAGE: "AUTHORISED",
    PASREF: "1",
    AUTHCODE: "1",
  };
  fields.SHA1HASH = addonHash("secret", [
    fields.TIMESTAMP ?? "",
    "citametest",
    order,
    "00",
    "AUTHORISED",
    "1",
    "1",
  ]);
  const response = await t.app.request("/payments/addon/notify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  expect(response.status).toBe(400);
  const [stored] = await t.db
    .select()
    .from(checkoutPayment)
    .where(eq(checkoutPayment.id, started.payment.id));
  expect(stored?.status).toBe("pending");
  // Providers without credentials are not reachable at all.
  expect((await t.app.request("/payments/redsys/notify", { method: "POST" })).status).toBe(503);
  expect((await t.app.request("/payments/paypal/notify", { method: "POST" })).status).toBe(503);
});

test("a late signed Stripe success unlocks a reconciled refund without crediting twice", async () => {
  const { checkoutId, started } = await startCardPayment();
  const { id, order } = started.payment;
  await t.db
    .update(checkoutPayment)
    .set({ updatedAt: new Date(Date.now() - 61_000) })
    .where(eq(checkoutPayment.id, id));
  const reconciled = await call(`/admin/commerce/payments/${id}/reconcile`, {
    outcome: "succeeded",
    reference: "Verified payment in Stripe",
  });
  expect(reconciled.status, await reconciled.clone().text()).toBe(200);
  const refund = await call(`/admin/commerce/payments/${id}/refunds`, {
    amountCents: 700,
    reason: "Customer requested",
    idempotencyKey: crypto.randomUUID(),
  });
  expect(refund.status, await refund.clone().text()).toBe(201);
  const { id: refundId } = (await refund.json()) as { id: string };
  const execute = () => call(`/admin/commerce/refunds/${refundId}/execute`, {});
  expect((await webhook(order ?? "", "checkout.session.expired")).status).toBe(200);
  expect((await execute()).status).toBe(409);
  expect(stripeCalls.filter((entry) => entry.url.endsWith("/refunds"))).toHaveLength(0);

  expect((await webhook(order ?? "")).status).toBe(200);
  expect((await webhook(order ?? "")).status).toBe(200);
  const sale = checkoutSchema.parse(
    await (await call(`/admin/commerce/checkouts/${checkoutId}`)).json(),
  );
  expect(sale.paidCents).toBe(2500);
  expect(sale.payments).toHaveLength(1);
  expect(sale.refunds[0]?.status).toBe("requested");
  expect(await (await execute()).json()).toMatchObject({ status: "succeeded" });
  const calls = stripeCalls.filter((entry) => entry.url.endsWith("/refunds"));
  expect(calls).toHaveLength(1);
  expect(calls[0]?.body.get("payment_intent")).toBe("pi_3Fixture0001");
});
