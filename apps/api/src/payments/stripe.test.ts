import { describe, expect, test } from "bun:test";
import { StripeGateway, stripeEnvironment, stripeSignature } from "./stripe";

const config = {
  secretKey: "sk_test_51Fixture0000000000",
  webhookSecret: "whsec_fixture000000000000000000",
  publicURL: "http://localhost:3000",
};
const now = new Date("2026-12-06T10:00:00Z");
const unix = Math.floor(now.getTime() / 1000);

function event(type: string, session: Record<string, unknown>, livemode = false) {
  return JSON.stringify({
    id: "evt_1",
    object: "event",
    livemode,
    type,
    data: {
      object: {
        object: "checkout.session",
        client_reference_id: "1234abcd0001",
        payment_status: "paid",
        amount_total: 2500,
        currency: "eur",
        payment_intent: "pi_3Fixture0001",
        ...session,
      },
    },
  });
}
function signed(body: string, timestamp = unix, secret = config.webhookSecret) {
  return {
    body,
    headers: new Headers({
      "stripe-signature": `t=${timestamp},v1=${stripeSignature(secret, timestamp, body)}`,
    }),
  };
}

describe("Stripe configuration", () => {
  test("the key prefix decides the environment and malformed secrets are refused", () => {
    expect(stripeEnvironment("sk_live_51abcdefgh")).toBe("live");
    expect(stripeEnvironment("rk_test_51abcdefgh")).toBe("test");
    expect(() => stripeEnvironment("pk_test_51abcdefgh")).toThrow();
    expect(() => new StripeGateway({ ...config, webhookSecret: "secret" })).toThrow();
    expect(() => new StripeGateway({ ...config, secretKey: "sk_live_51abcdefgh" })).toThrow(
      "HTTPS",
    );
  });
});

describe("Stripe Checkout", () => {
  test("creates one EUR card session per order and returns its hosted page", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const gateway = new StripeGateway(config, async (url, init) => {
      requests.push({ url, init });
      return Response.json({
        id: "cs_test_1",
        object: "checkout.session",
        url: "https://checkout.stripe.com/c/pay/cs_test_1#fid",
      });
    });
    const form = await gateway.checkout({
      order: "1234abcd0001",
      amountCents: 2500,
      currency: "EUR",
      method: "card",
    });
    expect(form).toEqual({
      action: "https://checkout.stripe.com/c/pay/cs_test_1#fid",
      method: "GET",
      fields: {},
    });
    const [request] = requests;
    expect(request?.url).toBe("https://api.stripe.com/v1/checkout/sessions");
    const headers = new Headers(request?.init.headers);
    expect(headers.get("idempotency-key")).toBe("citame-checkout-1234abcd0001");
    expect(headers.get("authorization")).toBe(`Bearer ${config.secretKey}`);
    const body = new URLSearchParams(String(request?.init.body));
    expect(body.get("client_reference_id")).toBe("1234abcd0001");
    expect(body.get("line_items[0][price_data][unit_amount]")).toBe("2500");
    expect(body.get("line_items[0][price_data][currency]")).toBe("eur");
    expect(body.get("success_url")).toBe("http://localhost:3000/payments/1234abcd0001");
  });

  test("refuses Bizum, mandates, other currencies and unexpected redirect targets", async () => {
    const gateway = new StripeGateway(config, async () =>
      Response.json({ url: "https://evil.example/pay" }),
    );
    const input = { order: "1234abcd0001", amountCents: 100, currency: "EUR", method: "card" };
    await expect(gateway.checkout({ ...input, method: "bizum" })).rejects.toThrow();
    await expect(
      gateway.checkout({ ...input, method: "card", createMandate: true }),
    ).rejects.toThrow();
    await expect(gateway.checkout({ ...input, method: "card", currency: "USD" })).rejects.toThrow();
    await expect(gateway.checkout({ ...input, method: "card" })).rejects.toThrow("checkout page");
  });
});

describe("Stripe webhooks", () => {
  const gateway = new StripeGateway(config, fetch, () => now);

  test("a signed completed session settles the order with its payment intent", async () => {
    const { notification } = await gateway.receive(signed(event("checkout.session.completed", {})));
    expect(notification).toEqual({
      order: "1234abcd0001",
      amountCents: 2500,
      currency: "EUR",
      transactionType: "0",
      responseCode: "paid",
      success: true,
      authorizationCode: null,
      providerReference: "pi_3Fixture0001",
    });
  });

  test("expired sessions fail the order; unrelated events are acknowledged without effect", async () => {
    const expired = await gateway.receive(
      signed(event("checkout.session.expired", { payment_status: "unpaid" })),
    );
    expect(expired.notification?.success).toBe(false);
    const other = await gateway.receive(signed(event("customer.created", {})));
    expect(other.notification).toBeNull();
    const foreign = await gateway.receive(
      signed(event("checkout.session.completed", { client_reference_id: null })),
    );
    expect(foreign.notification).toBeNull();
    const delayed = await gateway.receive(
      signed(event("checkout.session.completed", { payment_status: "unpaid" })),
    );
    expect(delayed.notification).toBeNull();
  });

  test("rejects bad signatures, stale timestamps, live events in test mode and tampering", async () => {
    const body = event("checkout.session.completed", {});
    await expect(
      gateway.receive(signed(body, unix, "whsec_other0000000000000000")),
    ).rejects.toThrow("Invalid bank notification");
    await expect(gateway.receive(signed(body, unix - 301))).rejects.toThrow();
    await expect(
      gateway.receive(signed(event("checkout.session.completed", {}, true))),
    ).rejects.toThrow();
    const good = signed(body);
    await expect(gateway.receive({ ...good, body: body.replace("2500", "25") })).rejects.toThrow();
    await expect(gateway.receive({ body, headers: new Headers() })).rejects.toThrow();
  });
});

describe("Stripe refunds", () => {
  test("refunds the captured intent once per refund id", async () => {
    let seen: RequestInit | undefined;
    const gateway = new StripeGateway(config, async (_url, init) => {
      seen = init;
      return Response.json({
        id: "re_1",
        object: "refund",
        amount: 700,
        currency: "eur",
        payment_intent: "pi_3Fixture0001",
        status: "succeeded",
      });
    });
    const result = await gateway.refund({
      order: "1234abcd0001",
      amountCents: 700,
      currency: "EUR",
      refundId: "refund-1",
      providerReference: "pi_3Fixture0001",
    });
    expect(result.success).toBe(true);
    expect(new Headers(seen?.headers).get("idempotency-key")).toBe("citame-refund-refund-1");
    expect(new URLSearchParams(String(seen?.body)).get("payment_intent")).toBe("pi_3Fixture0001");
  });

  test("pending, mismatched or lost refund responses require reconciliation", async () => {
    const answer = (body: Record<string, unknown>) =>
      new StripeGateway(config, async () => Response.json(body)).refund({
        order: "1234abcd0001",
        amountCents: 700,
        currency: "EUR",
        refundId: "refund-1",
        providerReference: "pi_3Fixture0001",
      });
    const base = {
      object: "refund",
      amount: 700,
      currency: "eur",
      payment_intent: "pi_3Fixture0001",
    };
    await expect(answer({ ...base, status: "pending" })).rejects.toThrow("reconciliation");
    await expect(answer({ ...base, amount: 70, status: "succeeded" })).rejects.toThrow(
      "reconciliation",
    );
    const lost = new StripeGateway(config, async () => {
      throw new Error("timeout");
    });
    await expect(
      lost.refund({
        order: "1234abcd0001",
        amountCents: 700,
        currency: "EUR",
        refundId: "refund-1",
        providerReference: "pi_3Fixture0001",
      }),
    ).rejects.toThrow("reconciliation");
    expect((await answer({ ...base, status: "failed" })).success).toBe(false);
  });
});
