import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { paymentSettings } from "@sob/db";
import { createTestDatabase, type TestDatabase } from "@sob/db/testing";
import {
  PaymentSettingsConflictError,
  PaymentSettingsUnavailableError,
  readPaymentSettings,
  writePaymentSettings,
  type StoredPaymentSettings,
} from "./settings-store";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase("payment_settings");
});
beforeEach(() => database.reset());
afterAll(() => database?.close());

const secret = "local-test-only-payment-settings-secret";
const stripe = {
  provider: "stripe",
  secretKey: "sk_test_only_for_storage",
  webhookSecret: "whsec_for_storage",
} as const;
const settings: StoredPaymentSettings = { active: "stripe", credentials: { stripe } };

test("provider secrets survive reads without appearing in database columns", async () => {
  const { db } = database;
  expect(await readPaymentSettings(db, secret)).toEqual({ revision: 0, settings: null });
  expect(await writePaymentSettings(db, secret, 0, settings, "first")).toBe(1);
  const [first] = await db.select().from(paymentSettings);
  expect(first?.updatedBy).toBe("first");
  expect(first?.updatedAt).toBeInstanceOf(Date);
  for (const key of [stripe.secretKey, stripe.webhookSecret, secret])
    expect(JSON.stringify(first)).not.toContain(key);
  expect(await writePaymentSettings(db, secret, 1, settings, "second")).toBe(2);
  const [second] = await db.select().from(paymentSettings);
  expect(second?.updatedBy).toBe("second");
  expect(second?.ciphertext).not.toBe(first?.ciphertext);
  expect(await readPaymentSettings(db, secret)).toEqual({ revision: 2, settings });
});

test("only one owner can save each revision, including the first", async () => {
  const { db } = database;
  for (const revision of [0, 1]) {
    const results = await Promise.allSettled(
      ["a", "b"].map((actor) => writePaymentSettings(db, secret, revision, settings, actor)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(
      PaymentSettingsConflictError,
    );
    expect(await readPaymentSettings(db, secret)).toEqual({ revision: revision + 1, settings });
  }
});

test("incorrect keys and modified rows fail closed", async () => {
  const { db } = database;
  await writePaymentSettings(db, secret, 0, settings, "owner");
  await expect(readPaymentSettings(db, "different-secret")).rejects.toThrow(
    PaymentSettingsUnavailableError,
  );
  await db.update(paymentSettings).set({ revision: 2 });
  await expect(readPaymentSettings(db, secret)).rejects.toThrow(PaymentSettingsUnavailableError);
  await db.update(paymentSettings).set({ revision: 1, ciphertext: "corrupt" });
  await expect(readPaymentSettings(db, secret)).rejects.toThrow(PaymentSettingsUnavailableError);
});
