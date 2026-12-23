import { expect, test } from "bun:test";
import {
  paymentGatewayCredentialsSchema,
  paymentGatewayUpdateSchema,
  paymentGatewaySettingsSchema,
} from "./index";

const stripe = {
  provider: "stripe",
  secretKey: "sk_test_12345678",
  webhookSecret: "whsec_1234567890123456",
} as const;
const redsys = {
  provider: "redsys",
  environment: "test",
  merchantCode: "999008881",
  terminal: "001",
  secret: "testsecret",
  bizumEnabled: true,
} as const;
const addon = {
  provider: "addon",
  environment: "test",
  merchantId: "my-shop",
  account: "internet",
  sharedSecret: "testsecret",
} as const;

test("owners can select stored credentials, disable payments or replace only the selected account", () => {
  for (const credentials of [stripe, redsys, addon]) {
    const update = { revision: 0, active: credentials.provider };
    expect(paymentGatewayUpdateSchema.parse(update)).toEqual(update);
    expect(paymentGatewayUpdateSchema.parse({ ...update, credentials }).credentials).toEqual(
      credentials,
    );
  }
  expect(paymentGatewayUpdateSchema.parse({ revision: 2, active: "none" }).active).toBe("none");
  for (const update of [
    { revision: 0, active: "redsys", credentials: stripe },
    { revision: 0, active: "none", credentials: stripe },
    { revision: -1, active: "stripe" },
    { revision: 1, active: "stripe", confirmLive: "true" },
  ]) {
    expect(paymentGatewayUpdateSchema.safeParse(update).success).toBe(false);
  }
});

test("credentials respect provider formats and Stripe environments", () => {
  for (const credentials of [
    { ...stripe, secretKey: "invalid" },
    { ...stripe, webhookSecret: "short" },
    { ...stripe, publishableKey: "pk_live_12345678" },
    { ...stripe, linkEnabled: true },
    { ...redsys, terminal: "0001" },
    { ...redsys, merchantCode: "12" },
    { ...redsys, secret: " " },
    { ...addon, account: "my account" },
    { ...addon, rebatePassword: "" },
    { ...addon, secretKey: "other" },
  ]) {
    expect(paymentGatewayCredentialsSchema.safeParse(credentials).success).toBe(false);
  }
  expect(
    paymentGatewayCredentialsSchema.safeParse({
      ...stripe,
      publishableKey: "pk_test_12345678",
      linkEnabled: true,
    }).success,
  ).toBe(true);
});

test("gateway summaries reject credential fields", () => {
  const provider = {
    provider: "stripe",
    source: "dashboard",
    environment: "test",
    notificationUrl: "https://salon.example/api/payments/stripe/notify",
  } as const;
  const settings = { revision: 1, active: "stripe" as const, providers: [provider] };
  expect(paymentGatewaySettingsSchema.parse(settings)).toEqual(settings);
  const local = {
    ...provider,
    notificationUrl: "http://localhost:4273/api/payments/stripe/notify",
  };
  expect(paymentGatewaySettingsSchema.safeParse({ ...settings, providers: [local] }).success).toBe(
    true,
  );
  expect(
    paymentGatewaySettingsSchema.safeParse({ ...settings, providers: [{ ...provider, ...stripe }] })
      .success,
  ).toBe(false);
});
