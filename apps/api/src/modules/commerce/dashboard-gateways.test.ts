import { afterAll, beforeAll, expect, test } from "bun:test";
import { actor, json, seedFixtures, setupApiTest } from "../../../test/helpers";
import { addonHash } from "../../payments/addon";
import { writePaymentSettings } from "../../payments/settings-store";

let t: Awaited<ReturnType<typeof setupApiTest>>;

beforeAll(async () => {
  t = await setupApiTest({ dbSuffix: "dashboard_gateways" });
  await t.reset();
  await seedFixtures(t.db);
});
afterAll(async () => {
  await t.close();
});

test("checkout and notifications pick up dashboard changes without restarting", async () => {
  const owner = await actor(t, "owner", "dashboard-owner@example.com");
  const call = (path: string, data?: unknown) =>
    json(t.app, path, data ? "POST" : "GET", data, owner.cookie);
  const capabilities = async () => (await call("/admin/commerce/capabilities")).json();
  expect(await capabilities()).toMatchObject({ provider: "none", card: false });
  const credentials = {
    addon: {
      provider: "addon",
      merchantId: "testmerchant",
      account: "internet",
      sharedSecret: "test-only-secret",
      environment: "test",
    },
  } as const;
  await writePaymentSettings(
    t.db,
    t.config.auth.secret,
    0,
    { active: "addon", credentials },
    owner.userId,
  );
  expect(await capabilities()).toMatchObject({ provider: "addon", card: true, recurring: false });
  expect(await (await call("/me/commerce/capabilities")).json()).toMatchObject({
    provider: "addon",
  });
  const sale = await call("/admin/commerce/checkouts", {
    lines: [{ kind: "custom", description: "Treatment", quantity: 1, unitAmountCents: 2500 }],
    idempotencyKey: crypto.randomUUID(),
  });
  const { id } = (await sale.json()) as { id: string };
  const payment = await call(`/admin/commerce/checkouts/${id}/payments`, {
    amountCents: 2500,
    method: "online_card",
    idempotencyKey: crypto.randomUUID(),
  });
  const started = (await payment.json()) as { form: { fields: { ORDER_ID: string } } };
  expect(started).toMatchObject({
    form: { fields: { MERCHANT_ID: "testmerchant" } },
  });
  await writePaymentSettings(
    t.db,
    t.config.auth.secret,
    1,
    { active: "none", credentials },
    owner.userId,
  );
  expect(await capabilities()).toMatchObject({ provider: "none", card: false });
  const fields = {
    TIMESTAMP: "20260302120000",
    MERCHANT_ID: credentials.addon.merchantId,
    ORDER_ID: started.form.fields.ORDER_ID,
    RESULT: "00",
    MESSAGE: "AUTHORISED",
    PASREF: "123",
    AUTHCODE: "456",
  };
  const body = new URLSearchParams({
    ...fields,
    SHA1HASH: addonHash(credentials.addon.sharedSecret, Object.values(fields)),
  });
  const callback = await t.app.request("/payments/addon/notify", { method: "POST", body });
  expect(callback.status).toBe(200);
  const receipt = await (await call(`/admin/commerce/checkouts/${id}`)).json();
  expect(receipt).toMatchObject({ status: "paid", canDispatchBankRefunds: true });
  expect(receipt).not.toHaveProperty("bankTenders");
  // Signature validation still runs on callbacks for payments created before disabling.
  expect((await t.app.request("/payments/addon/notify", { method: "POST" })).status).toBe(400);
});
