import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ChainCentre, ChainClientSearch, ChainPayment, ChainSettlement } from "@sob/contracts";
import { chainCentre, chainRedemption, checkoutRefund, giftCard, passUnit, service } from "@sob/db";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import {
  type Actor,
  type ApiTest,
  actor,
  json,
  seedFixtures,
  setupApiTest,
} from "../../../test/helpers";
import { giftCode, giftCodeHash } from "../gift-cards/code";
import { settleChainPayments } from "./redeem";

/**
 * The other centre is this same app: a balance spent "there" comes out of this database, so the
 * test sees both the issuing and the paying side of each redemption.
 */
let t: ApiTest;
let owner: Actor;
let marta: Actor;
let mode: "ok" | "down" | "late";
let clock: Date;
const lookup = async () => ["93.184.216.34"];
async function remote(url: string, init?: RequestInit) {
  if (mode === "down") throw new Error("ECONNREFUSED");
  const { pathname, search } = new URL(url);
  const response = await (t.app as Hono).request(
    `${pathname.replace(/^\/api/, "")}${search}`,
    init,
  );
  if (mode === "late" && pathname.endsWith("/redemptions")) {
    mode = "ok";
    clock = new Date(clock.getTime() + 180000);
    await settleChainPayments(deps());
  }
  return response;
}
const deps = () => ({
  db: t.db,
  secret: t.config.auth.secret,
  now: () => clock,
  fetch: remote,
  lookup,
  ownOrigin: "https://centro1.example",
});

beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "chainredeem",
    deps: { now: () => clock, chainLookup: lookup, chainFetch: remote },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  await seedFixtures(t.db);
  owner = await actor(t, "owner", "owner@example.com");
  marta = await actor(t, "client", "marta@example.com");
  mode = "ok";
  clock = new Date("2026-03-02T12:00:00Z");
});

const call = (path: string, method = "GET", body?: unknown) =>
  json(t.app, path, method, body, owner.cookie);

async function centre() {
  const res = await call("/admin/api-keys", "POST", {
    name: "Cadena",
    scopes: ["chain:redeem", "chain:clients"],
  });
  const { secret } = (await res.json()) as { secret: string };
  const added = await call("/admin/chain/centres", "POST", {
    name: "Centro 2",
    url: "https://centro2.example",
    apiKey: secret,
  });
  expect(added.status).toBe(201);
  return (await added.json()) as ChainCentre;
}

async function sale(cents: number) {
  const res = await call("/admin/commerce/checkouts", "POST", {
    clientId: marta.clientId,
    lines: [{ kind: "custom", description: "Tratamiento", quantity: 1, unitAmountCents: cents }],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function card(balanceCents: number) {
  const id = crypto.randomUUID();
  const nonce = "nonce";
  const code = giftCode(t.config.auth.secret, id, nonce);
  await t.db.insert(giftCard).values({
    id,
    amountCents: 5000,
    balanceCents,
    status: "active",
    codeHash: giftCodeHash(code),
    codeNonce: nonce,
    codeLast4: code.slice(-4),
    idempotencyKey: crypto.randomUUID(),
    requestHash: "test",
  });
  return { id, code };
}

const pay = (body: Record<string, unknown>) =>
  call("/admin/chain/payments", "POST", { idempotencyKey: crypto.randomUUID(), ...body });

const receipt = async (id: string) =>
  (await (await call(`/admin/commerce/checkouts/${id}`)).json()) as {
    status: string;
    balanceCents: number;
    payments: { id: string; method: string; amountCents: number }[];
  };

test("a gift card and points of another centre pay here, and the centres settle what they owe", async () => {
  const { id: centreId } = await centre();
  const gift = await card(2000);
  const checkoutId = await sale(3000);

  const res = await pay({
    kind: "gift_card",
    code: gift.code,
    checkoutId,
    centreId,
    amountCents: 3000,
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const first = (await res.json()) as ChainPayment;
  expect(first).toMatchObject({ status: "redeemed", valueCents: 2000, label: gift.code.slice(-4) });
  const [spent] = await t.db.select().from(giftCard).where(eq(giftCard.id, gift.id));
  expect(spent?.balanceCents).toBe(0);
  expect((await receipt(checkoutId)).balanceCents).toBe(1000);
  // The card is empty now: the other centre declines it and nothing is recorded.
  const empty = (await (
    await pay({ kind: "gift_card", code: gift.code, checkoutId, centreId, amountCents: 1000 })
  ).json()) as ChainPayment;
  expect(empty).toMatchObject({ status: "failed", lastError: "declined", paymentId: null });

  expect(
    (
      await call("/admin/rewards/policy", "PUT", {
        enabled: true,
        earnEveryCents: 100,
        pointsPerStep: 1,
        redeemValueCents: 10,
        maximumDiscountBasisPoints: 2000,
        expiryDays: 365,
        version: 1,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call(`/admin/rewards/clients/${marta.clientId}/adjustments`, "POST", {
        points: 300,
        reason: "Bienvenida",
        idempotencyKey: crypto.randomUUID(),
      })
    ).status,
  ).toBeLessThan(300);
  const found = (await (
    await call("/admin/chain/clients/search", "POST", { email: "marta@example.com" })
  ).json()) as ChainClientSearch;
  const there = found.centres[0]?.clients[0];
  expect(there).toMatchObject({ points: 300, pointsValueCents: 3000 });
  const points = (await (
    await pay({ kind: "points", clientRef: there?.ref, checkoutId, centreId, amountCents: 1000 })
  ).json()) as ChainPayment;
  expect(points).toMatchObject({ status: "redeemed", valueCents: 1000, label: "100" });
  expect((await receipt(checkoutId)).status).toBe("paid");

  const settlement = (await (
    await call("/admin/chain/settlement?from=2026-03-01&to=2026-03-31")
  ).json()) as ChainSettlement;
  expect(settlement.totals).toEqual({ owedToUsCents: 3000, owedByUsCents: 3000, netCents: 0 });
  expect(settlement.centres.find((row) => row.centreId === centreId)).toMatchObject({
    owedToUsCents: 3000,
    owedToUsCount: 2,
  });

  // A refund gives the whole balance back to the centre that issued it.
  const giftPayment = (await receipt(checkoutId)).payments.find(
    (payment) => payment.id === first.paymentId,
  );
  expect(giftPayment?.method).toBe("chain");
  const refund = (amountCents: number) =>
    call(`/admin/commerce/payments/${first.paymentId}/refunds`, "POST", {
      amountCents,
      reason: "Clienta no satisfecha",
      idempotencyKey: crypto.randomUUID(),
    });
  expect((await refund(500)).status).toBe(409);
  const queued = await refund(2000);
  expect(queued.status).toBe(201);
  expect(await queued.json()).toMatchObject({ status: "dispatched" });
  const [reservation] = await t.db.select().from(checkoutRefund);
  if (!reservation) throw new Error("Missing refund");
  await t.db
    .update(checkoutRefund)
    .set({ updatedAt: new Date(Date.now() - 120000) })
    .where(eq(checkoutRefund.id, reservation.id));
  const pending = await call(`/admin/commerce/checkouts/${checkoutId}`);
  expect(await pending.json()).toMatchObject({
    refundedCents: 0,
    refunds: [{ status: "dispatched" }],
  });
  expect(
    (
      await call(`/admin/commerce/refunds/${reservation.id}/reconcile`, "POST", {
        outcome: "succeeded",
        reference: "Manual bank confirmation",
      })
    ).status,
  ).toBe(409);
  expect(await settleChainPayments(deps())).toBe(1);
  const completed = await call(`/admin/commerce/checkouts/${checkoutId}`);
  expect(await completed.json()).toMatchObject({
    refundedCents: 2000,
    refunds: [{ status: "succeeded" }],
  });
  const [back] = await t.db.select().from(giftCard).where(eq(giftCard.id, gift.id));
  expect(back?.balanceCents).toBe(2000);
  const after = (await (
    await call("/admin/chain/settlement?from=2026-03-01&to=2026-03-31")
  ).json()) as ChainSettlement;
  expect(after.totals).toEqual({ owedToUsCents: 1000, owedByUsCents: 1000, netCents: 0 });
});

test("one use of a pass of another centre pays a service here", async () => {
  const { id: centreId } = await centre();
  const [haircut] = await t.db.update(service).set({ currency: "EUR" }).returning();
  const plan = await call("/admin/benefit-plans", "POST", {
    name: "Tres visitas",
    kind: "package",
    priceCents: 3000,
    includedUses: 3,
    serviceIds: [haircut?.id],
    idempotencyKey: crypto.randomUUID(),
  });
  expect(plan.status, await plan.clone().text()).toBe(201);
  const bought = await call("/admin/passes", "POST", {
    planId: ((await plan.json()) as { id: string }).id,
    clientId: marta.clientId,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(bought.status, await bought.clone().text()).toBe(201);
  const { checkout } = (await bought.json()) as { checkout: { id: string } };
  const paid = await call(`/admin/commerce/checkouts/${checkout.id}/payments`, "POST", {
    method: "external_card",
    amountCents: 3000,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(paid.status, await paid.clone().text()).toBe(201);

  const found = (await (
    await call("/admin/chain/clients/search", "POST", { email: "marta@example.com" })
  ).json()) as ChainClientSearch;
  const there = found.centres[0]?.clients[0];
  const pass = there?.passes[0];
  expect(pass).toMatchObject({ name: "Tres visitas", availableUses: 3 });
  const checkoutId = await sale(4500);
  const used = (await (
    await pay({
      kind: "pass",
      clientRef: there?.ref,
      passRef: pass?.ref,
      checkoutId,
      centreId,
      amountCents: 4500,
    })
  ).json()) as ChainPayment;
  expect(used).toMatchObject({ status: "redeemed", valueCents: 1000, label: "Tres visitas" });
  const units = await t.db.select().from(passUnit);
  expect(units.filter((unit) => unit.status === "used")).toHaveLength(1);
});

test("a centre that does not answer gets the request reversed, and a late request is refused", async () => {
  const { id: centreId } = await centre();
  const gift = await card(2000);
  const checkoutId = await sale(1000);
  mode = "down";
  const lost = (await (
    await pay({ kind: "gift_card", code: gift.code, checkoutId, centreId, amountCents: 1000 })
  ).json()) as ChainPayment;
  expect(lost).toMatchObject({ status: "reversing", lastError: "unreachable" });
  expect(await settleChainPayments(deps())).toBe(0);
  mode = "ok";
  clock = new Date(clock.getTime() + 61_000);
  expect(await settleChainPayments(deps())).toBe(1);
  const [tombstone] = await t.db
    .select()
    .from(chainRedemption)
    .where(eq(chainRedemption.id, lost.id));
  expect(tombstone).toMatchObject({ status: "reversed", kind: null });
  const [still] = await t.db.select().from(giftCard).where(eq(giftCard.id, gift.id));
  expect(still?.balanceCents).toBe(2000);
  expect((await receipt(checkoutId)).balanceCents).toBe(1000);
});

test("a chain gift card cannot pay for a new gift card", async () => {
  const c = await centre();
  const gift = await card(1000);
  const b = await call("/admin/gift-cards", "POST", {
    amountCents: 1000,
    idempotencyKey: crypto.randomUUID(),
  });
  expect(b.status).toBe(201);
  const { checkout } = (await b.json()) as { checkout: { id: string } };
  const r = await pay({
    kind: "gift_card",
    code: gift.code,
    checkoutId: checkout.id,
    centreId: c.id,
    amountCents: 1000,
  });
  expect(r.status).toBe(409);
  expect(await t.db.select().from(chainRedemption)).toHaveLength(0);
  expect((await receipt(checkout.id)).status).toBe("open");
});
test("a late chain response cannot pay a receipt after reversal", async () => {
  const c = await centre();
  const gift = await card(1000);
  const checkoutId = await sale(1000);
  mode = "late";
  const r = await pay({
    kind: "gift_card",
    code: gift.code,
    checkoutId,
    centreId: c.id,
    amountCents: 1000,
  });
  const [spent] = await t.db.select().from(giftCard).where(eq(giftCard.id, gift.id));
  expect(spent?.balanceCents).toBe(1000);
  expect((await receipt(checkoutId)).status).toBe("open");
  expect(r.status).toBe(409);
});
test.each([true, false])(
  "a chain balance needs a linked centre until reversed (legacy unlink %s)",
  async (legacy) => {
    const c = await centre();
    const gift = await card(1000);
    const checkoutId = await sale(1000);
    const payment = (await (
      await pay({
        kind: "gift_card",
        code: gift.code,
        checkoutId,
        centreId: c.id,
        amountCents: 1000,
      })
    ).json()) as ChainPayment;
    expect(payment.status).toBe("redeemed");
    const remove = () => call(`/admin/chain/centres/${c.id}`, "DELETE");
    if (legacy) await t.db.delete(chainCentre).where(eq(chainCentre.id, c.id));
    else expect((await remove()).status).toBe(409);
    const refund = await call(`/admin/commerce/payments/${payment.paymentId}/refunds`, "POST", {
      amountCents: 1000,
      reason: "Customer return",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(refund.status).toBe(legacy ? 409 : 201);
    if (legacy) return;
    expect((await remove()).status).toBe(409);
    expect(await settleChainPayments(deps())).toBe(1);
    expect((await remove()).ok).toBe(true);
  },
);
