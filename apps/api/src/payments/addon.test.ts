import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { AddonGateway, addonHash } from "./addon";

const config = {
  merchantId: "citametest",
  account: "internet",
  sharedSecret: "secret",
  rebatePassword: "rebate",
  environment: "test" as const,
  publicURL: "http://localhost:3000",
};
const now = new Date("2026-12-06T10:00:00Z");
const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");

describe("Addon Payments hashing", () => {
  test("matches the Global Payments nested SHA-1 construction", () => {
    const fields = ["20261206100000", "citametest", "1234abcd0001", "2500", "EUR"];
    expect(addonHash("secret", fields)).toBe(sha1(`${sha1(fields.join("."))}.secret`));
  });
});

describe("Addon Payments HPP", () => {
  test("signs a card form with the order, amount and response URL", async () => {
    const gateway = new AddonGateway(config, fetch, () => now);
    const form = await gateway.checkout({
      order: "1234abcd0001",
      amountCents: 2500,
      currency: "EUR",
      method: "card",
    });
    expect(form.action).toBe("https://hpp.sandbox.addonpayments.com/pay");
    expect(form.method).toBe("POST");
    expect(form.fields).toMatchObject({
      TIMESTAMP: "20261206100000",
      MERCHANT_ID: "citametest",
      ACCOUNT: "internet",
      ORDER_ID: "1234abcd0001",
      AMOUNT: "2500",
      CURRENCY: "EUR",
      AUTO_SETTLE_FLAG: "1",
      MERCHANT_RESPONSE_URL: "http://localhost:3000/api/payments/addon/notify",
    });
    expect(form.fields.SHA1HASH).toBe(
      addonHash("secret", ["20261206100000", "citametest", "1234abcd0001", "2500", "EUR"]),
    );
    const live = new AddonGateway(
      { ...config, environment: "live", publicURL: "https://nileo.example" },
      fetch,
      () => now,
    );
    expect(
      (
        await live.checkout({
          order: "1234abcd0001",
          amountCents: 1,
          currency: "EUR",
          method: "card",
        })
      ).action,
    ).toBe("https://hpp.addonpayments.com/pay");
  });

  test("refuses Bizum, mandates, other currencies and plain HTTP in live", async () => {
    const gateway = new AddonGateway(config);
    const input = { order: "1234abcd0001", amountCents: 100, currency: "EUR" };
    await expect(gateway.checkout({ ...input, method: "bizum" })).rejects.toThrow();
    await expect(
      gateway.checkout({ ...input, method: "card", createMandate: true }),
    ).rejects.toThrow();
    await expect(gateway.checkout({ ...input, currency: "USD", method: "card" })).rejects.toThrow();
    expect(() => new AddonGateway({ ...config, environment: "live" })).toThrow("HTTPS");
    expect(() => new AddonGateway({ ...config, merchantId: "bad id" })).toThrow();
  });

  function response(overrides: Record<string, string> = {}) {
    const fields: Record<string, string> = {
      TIMESTAMP: "20261206100005",
      MERCHANT_ID: "citametest",
      ACCOUNT: "internet",
      ORDER_ID: "1234abcd0001",
      RESULT: "00",
      AUTHCODE: "12345",
      MESSAGE: "[ test system ] AUTHORISED",
      PASREF: "14610544313177922",
      AMOUNT: "2500",
      ...overrides,
    };
    fields.SHA1HASH ??= addonHash("secret", [
      fields.TIMESTAMP ?? "",
      fields.MERCHANT_ID ?? "",
      fields.ORDER_ID ?? "",
      fields.RESULT ?? "",
      fields.MESSAGE ?? "",
      fields.PASREF ?? "",
      fields.AUTHCODE ?? "",
    ]);
    return { body: new URLSearchParams(fields).toString(), headers: new Headers() };
  }

  test("a signed response settles the order and sends the customer back to Nileo", async () => {
    const gateway = new AddonGateway(config);
    const received = await gateway.receive(response());
    expect(received.notification).toEqual({
      order: "1234abcd0001",
      amountCents: null,
      currency: "EUR",
      transactionType: "0",
      responseCode: "00",
      success: true,
      authorizationCode: "12345",
      providerReference: "14610544313177922",
    });
    expect(received.reply).toEqual({ kind: "redirect", order: "1234abcd0001" });
    const declined = await gateway.receive(response({ RESULT: "101", AUTHCODE: "" }));
    expect(declined.notification?.success).toBe(false);
  });

  test("rejects forged hashes, another merchant, altered results and duplicates", async () => {
    const gateway = new AddonGateway(config);
    await expect(gateway.receive(response({ SHA1HASH: "0".repeat(40) }))).rejects.toThrow(
      "Invalid bank notification",
    );
    await expect(gateway.receive(response({ MERCHANT_ID: "other" }))).rejects.toThrow();
    const good = response();
    await expect(
      gateway.receive({ ...good, body: good.body.replace("RESULT=00", "RESULT=01") }),
    ).rejects.toThrow();
    await expect(
      gateway.receive({ ...good, body: `${good.body}&ORDER_ID=1234abcd0002` }),
    ).rejects.toThrow();
  });
});

describe("Addon Payments refunds", () => {
  const signedReply = (result: string) => {
    const ts = "20261206100010";
    const hash = addonHash("secret", [
      ts,
      "citametest",
      "1234abcd0001",
      result,
      "Refunded",
      "999",
      "12345",
    ]);
    return `<?xml version="1.0"?><response timestamp="${ts}"><merchantid>citametest</merchantid><account>internet</account><orderid>1234abcd0001</orderid><authcode>12345</authcode><result>${result}</result><message>Refunded</message><pasref>999</pasref><sha1hash>${hash}</sha1hash></response>`;
  };

  test("sends a signed rebate with the PASREF and hashed rebate password", async () => {
    let sent = "";
    const gateway = new AddonGateway(
      config,
      async (_url, init) => {
        sent = String(init.body);
        return new Response(signedReply("00"));
      },
      () => now,
    );
    const result = await gateway.refund({
      order: "1234abcd0001",
      amountCents: 700,
      currency: "EUR",
      refundId: "refund-1",
      providerReference: "14610544313177922",
      authorizationCode: "12345",
    });
    expect(result.success).toBe(true);
    expect(result.amountCents).toBe(700);
    expect(sent).toContain('<request type="rebate" timestamp="20261206100000">');
    expect(sent).toContain("<pasref>14610544313177922</pasref>");
    expect(sent).toContain(`<refundhash>${sha1("rebate")}</refundhash>`);
    expect(sent).toContain(
      `<sha1hash>${addonHash("secret", ["20261206100000", "citametest", "1234abcd0001", "700", "EUR", ""])}</sha1hash>`,
    );
    expect(sent).not.toContain(">rebate<");
  });

  test("unsigned, lost or unconfigured refunds never report success", async () => {
    const input = {
      order: "1234abcd0001",
      amountCents: 700,
      currency: "EUR",
      refundId: "refund-1",
      providerReference: "14610544313177922",
      authorizationCode: "12345",
    };
    const unsigned = new AddonGateway(
      config,
      async () => new Response("<response><result>00</result></response>"),
    );
    await expect(unsigned.refund(input)).rejects.toThrow("reconciliation");
    const lost = new AddonGateway(config, async () => {
      throw new Error("timeout");
    });
    await expect(lost.refund(input)).rejects.toThrow("reconciliation");
    await expect(
      new AddonGateway({ ...config, rebatePassword: null }).refund(input),
    ).rejects.toThrow("Invalid refund request");
    const declined = new AddonGateway(config, async () => new Response(signedReply("101")));
    expect((await declined.refund(input)).success).toBe(false);
  });
});
