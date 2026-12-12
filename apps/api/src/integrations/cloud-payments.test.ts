import { expect, test } from "bun:test";
import { hostedPaymentFormSchema } from "@sob/contracts";
import { bookingPolicy, checkoutPayment, salonSettings, service } from "@sob/db";
import { z } from "zod";
import { actor, json, MONDAY_0900, seedFixtures, setupApiTest } from "../../test/helpers";
import { DEFAULT_BOOKING_POLICY } from "../modules/booking-protection/policy";
import { AddonGateway, addonHash } from "../payments/addon";
import { RedsysGateway, redsysSignature } from "../payments/redsys";
import { StripeGateway } from "../payments/stripe";

const publicURL = "https://salon.example";
const key = "test-merchant-key";
const redsys = new RedsysGateway({
  secret: key,
  terminal: "001",
  merchantCode: "999008881",
  environment: "test",
  publicURL,
});
const addon = new AddonGateway({
  merchantId: "citamefixture",
  account: "internet",
  sharedSecret: key,
  rebatePassword: null,
  environment: "test",
  publicURL,
});

for (const gateway of [redsys, addon]) {
  test("Cloud deposit is credited once by " + gateway.provider + " notification", async () => {
    const t = await setupApiTest({
      dbSuffix: "cloud_" + gateway.provider,
      deps: { paymentGateway: gateway },
    });
    try {
      await t.reset();
      const f = await seedFixtures(t.db);
      const owner = await actor(t, "owner", "owner@example.com");
      await t.db.update(service).set({ currency: "EUR" });
      await t.db
        .update(salonSettings)
        .set({ businessProfile: { published: true, address: "Madrid", category: "Salón" } });
      const { version, ...terms } = DEFAULT_BOOKING_POLICY;
      await t.db
        .insert(bookingPolicy)
        .values({ id: 1, version, terms: { ...terms, enabled: true } });
      const { proof } = z
        .object({ proof: z.string() })
        .parse(
          await (await json(t.app, "/admin/settings/cloud", "GET", undefined, owner.cookie)).json(),
        );
      const { secret } = z.object({ secret: z.string() }).parse(
        await (
          await t.app.request("/salon/cloud/pair", {
            method: "POST",
            headers: { "X-Citame-Proof": proof },
          })
        ).json(),
      );
      const headers = { authorization: "Bearer " + secret, "Content-Type": "application/json" };
      const { listing } = z
        .object({ listing: z.object({ deposit: z.object({ version: z.number() }) }) })
        .parse(await (await t.app.request("/salon/cloud", { headers })).json());
      expect(listing.deposit.version).toBe(version);
      const post = async (input: object) =>
        t.app.request("/integrations/v1/cloud/visits", {
          method: "POST",
          headers,
          body: JSON.stringify(input),
        });
      const id = crypto.randomUUID();
      const subject = "a".repeat(64);
      const created = await post({
        action: "create",
        subject,
        requestId: id,
        name: "Eva",
        phone: "+34600112233",
        startsAt: MONDAY_0900,
        staffId: f.anaId,
        serviceIds: [f.haircutId],
        terms: { version, total: 10000 },
      });
      expect(created.status, await created.clone().text()).toBe(200);
      const visit = z.object({
        appointment: z.object({
          version: z.number(),
          deposit: z.object({ amount: z.number() }).optional(),
        }),
      });
      const { appointment } = visit.parse(await created.json());
      expect(appointment.deposit?.amount).toBe(2500);
      const pay = { action: "pay", subject, id, version: appointment.version };
      expect((await post({ ...pay, subject: "b".repeat(64) })).ok).toBe(false);
      expect((await post({ ...pay, version: pay.version + 1 })).ok).toBe(false);
      const first = await post(pay);
      if (!first.ok) throw Error(await first.text());
      const [attempt] = await t.db.select().from(checkoutPayment);
      if (!attempt?.bankOrder) throw Error("Missing first order");
      // A definitive decline must allow a new attempt on the same live hold.
      const refused = attempt.bankOrder;
      const encoded = Buffer.from(
        JSON.stringify({
          Ds_Order: refused,
          Ds_Amount: "2500",
          Ds_Currency: "978",
          Ds_MerchantCode: "999008881",
          Ds_Terminal: "1",
          Ds_Response: "0190",
          Ds_TransactionType: "0",
        }),
      ).toString("base64url");
      const ts = "20260302120000";
      const declined =
        gateway.provider === "redsys"
          ? new URLSearchParams({
              Ds_MerchantParameters: encoded,
              Ds_Signature: redsysSignature(key, refused, encoded),
              Ds_SignatureVersion: "HMAC_SHA512_V2",
            })
          : new URLSearchParams({
              TIMESTAMP: ts,
              MERCHANT_ID: "citamefixture",
              ACCOUNT: "internet",
              ORDER_ID: refused,
              RESULT: "101",
              MESSAGE: "DECLINED",
              SHA1HASH: addonHash(key, [ts, "citamefixture", refused, "101", "DECLINED", "", ""]),
            });
      expect(
        (
          await t.app.request("/payments/" + gateway.provider + "/notify", {
            method: "POST",
            body: declined,
          })
        ).status,
      ).toBe(200);
      const result = await post(pay);
      expect(result.status, await result.clone().text()).toBe(200);
      const { provider, form } = z
        .object({ provider: z.enum(["addon", "redsys"]), form: hostedPaymentFormSchema })
        .parse(await result.json());
      expect(provider).toBe(gateway.provider);
      expect(form.method).toBe("POST");
      expect(JSON.stringify(form)).not.toContain(key);
      expect((await post(pay)).status).toBe(200);
      const payments = await t.db.select().from(checkoutPayment);
      expect(payments).toHaveLength(2);
      const order = payments.find((p) => p.status === "pending")?.bankOrder;
      expect(order).not.toBe(refused);
      if (!order) throw Error("Missing order");
      let fields: Record<string, string>;
      if (provider === "redsys") {
        const data = JSON.parse(
          Buffer.from(z.string().parse(form.fields.Ds_MerchantParameters), "base64url").toString(),
        );
        expect(data).toMatchObject({
          DS_MERCHANT_AMOUNT: "2500",
          DS_MERCHANT_ORDER: order,
          DS_MERCHANT_URLOK: "https://citame.app/?cuenta=citas",
          DS_MERCHANT_MERCHANTURL: publicURL + "/api/payments/redsys/notify",
        });
        const encoded = Buffer.from(
          JSON.stringify({
            Ds_Order: order,
            Ds_Amount: "2500",
            Ds_Currency: "978",
            Ds_MerchantCode: "999008881",
            Ds_Terminal: "1",
            Ds_Response: "0000",
            Ds_TransactionType: "0",
            Ds_AuthorisationCode: "123456",
          }),
        ).toString("base64url");
        fields = {
          Ds_MerchantParameters: encoded,
          Ds_Signature: redsysSignature(key, order, encoded),
          Ds_SignatureVersion: "HMAC_SHA512_V2",
        };
      } else {
        expect(form.fields).toMatchObject({
          AMOUNT: "2500",
          ORDER_ID: order,
          MERCHANT_RESPONSE_URL: publicURL + "/api/payments/addon/notify",
        });
        const timestamp = "20260302120000";
        fields = {
          TIMESTAMP: timestamp,
          MERCHANT_ID: "citamefixture",
          ACCOUNT: "internet",
          ORDER_ID: order,
          RESULT: "00",
          AUTHCODE: "12345",
          MESSAGE: "OK",
          PASREF: "fixture",
          SHA1HASH: addonHash(key, [
            timestamp,
            "citamefixture",
            order,
            "00",
            "OK",
            "fixture",
            "12345",
          ]),
        };
      }
      const notify = async () =>
        t.app.request("/payments/" + provider + "/notify", {
          method: "POST",
          body: new URLSearchParams(fields),
        });
      expect(
        visit.parse(await (await post({ action: "read", id, subject })).json()).appointment.deposit
          ?.amount,
      ).toBe(2500);
      const notification = await notify();
      expect(notification.status).toBe(200);
      if (provider === "addon")
        expect(await notification.text()).toContain("https://citame.app/?cuenta=citas");
      expect((await notify()).status).toBe(200);
      expect(
        visit.parse(await (await post({ action: "read", id, subject })).json()).appointment.deposit,
      ).toBeUndefined();
      expect((await post(pay)).ok).toBe(false);
      expect(
        (await t.db.select().from(checkoutPayment)).filter((p) => p.status !== "failed"),
      ).toMatchObject([{ status: "succeeded", amountCents: 2500 }]);
    } finally {
      await t.close();
    }
  });
}

test("Stripe Link is opt-in and remains scoped to the merchant", async () => {
  for (const linkEnabled of [true, false]) {
    const gateway = new StripeGateway(
      {
        publicURL,
        secretKey: "sk_test_fixture123456",
        publishableKey: "pk_test_fixture123456",
        webhookSecret: "whsec_fixture000000000000000000",
        linkEnabled,
      },
      async (_url, init) => {
        const params = new URLSearchParams(String(init.body));
        expect(params.get("payment_method_types[0]")).toBe("card");
        expect(params.get("payment_method_types[1]")).toBe(linkEnabled ? "link" : null);
        expect(params.has("customer")).toBe(false);
        return Response.json({ client_secret: "cs_test_fixture" });
      },
    );
    const result = await gateway.embedded({
      order: "1234abcd",
      currency: "EUR",
      method: "card",
      amountCents: 2500,
    });
    expect(result.linkEnabled).toBe(linkEnabled);
  }
});
