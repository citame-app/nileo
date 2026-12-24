import { checkPaymentGateway } from "../../payments/settings";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { actor, json, setupApiTest, type Actor, type ApiTest } from "../../../test/helpers";
let t: ApiTest, owner: Actor;
const path = "/admin/settings/payment-gateways";
beforeAll(async () => {
  t = await setupApiTest({
    dbSuffix: "gateway_admin",
    env: { NOTIFY_PUBLIC_URL: "https://example.org" },
  });
  await t.reset();
  owner = await actor(t, "owner", "owner@example.com");
}, 30000);
afterAll(() => t.close());
const credentials = {
  provider: "addon",
  merchantId: "myshop",
  account: "internet",
  sharedSecret: "privateTestCredential123",
  environment: "test",
};
const save = (body: unknown) => json(t.app, path, "PUT", body, owner.cookie);
test("only owners may read, check or change gateways", async () => {
  const staff = await actor(t, "staff", "staff@example.com");
  expect((await json(t.app, path, "GET")).status).toBe(401);
  for (const method of ["GET", "POST", "PUT"]) {
    expect(
      (
        await json(
          t.app,
          path + (method === "POST" ? "/check" : ""),
          method,
          method === "GET" ? undefined : credentials,
          staff.cookie,
        )
      ).status,
    ).toBe(403);
  }
});
test("merchant checks are local and do not activate a gateway or disclose credentials", async () => {
  const checked = await json(t.app, path + "/check", "POST", credentials, owner.cookie);
  expect(await checked.json()).toEqual({
    provider: "addon",
    environment: "test",
    verification: "local",
  });
  const current = await json(t.app, path, "GET", undefined, owner.cookie);
  expect(current.headers.get("cache-control")).toContain("no-store");
  expect(await current.json()).toMatchObject({ revision: 0, active: "none" });
});
test("live requires confirmation, stale edits fail and disabling preserves credentials", async () => {
  const input = { revision: 0, active: "addon", credentials };
  expect(
    (await save({ ...input, credentials: { ...credentials, environment: "live" } })).status,
  ).toBe(400);
  const saved = await save(input);
  expect(saved.status).toBe(200);
  expect(await saved.clone().text()).not.toContain(credentials.sharedSecret);
  expect(await saved.json()).toMatchObject({ revision: 1, active: "addon" });
  expect((await save(input)).status).toBe(409);
  const off = await save({ revision: 1, active: "none" });
  expect(await off.json()).toMatchObject({ revision: 2, active: "none" });
  expect((await save({ revision: 2, active: "addon" })).status).toBe(200);
});

test("Stripe checks read access without creating a checkout or returning Stripe data", async () => {
  const stripe = {
    provider: "stripe",
    secretKey: "sk_test_1234567890",
    webhookSecret: "whsec_1234567890123456",
  } as const;
  const result = await checkPaymentGateway(t, stripe, async (url, init) => {
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions?limit=1");
    expect(init.method ?? "GET").toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + stripe.secretKey);
    return Response.json({ data: ["private"] });
  });
  expect(result).toEqual({ provider: "stripe", environment: "test", verification: "remote" });
  await expect(
    checkPaymentGateway(t, stripe, async () => new Response("private", { status: 401 })),
  ).rejects.toThrow("Could not verify Stripe Checkout access");
});
