import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { PaymentGatewayCredentials, PaymentProvider } from "@sob/contracts";
import { type Database, paymentSettings } from "@sob/db";
import { eq } from "drizzle-orm";

export type StoredPaymentSettings = {
  active: "none" | PaymentProvider;
  credentials: Partial<Record<PaymentProvider, PaymentGatewayCredentials>>;
};

export class PaymentSettingsConflictError extends Error {
  constructor() {
    super("Payment settings changed");
  }
}

export class PaymentSettingsUnavailableError extends Error {
  constructor() {
    super("Payment settings unavailable");
  }
}

function settingsKey(secret: string) {
  if (!secret) throw new PaymentSettingsUnavailableError();
  return Buffer.from(hkdfSync("sha256", secret, "", "nileo.payment-settings.v1", 32));
}

function metadata(revision: number, actorId: string) {
  return Buffer.from(JSON.stringify([revision, actorId]));
}

const nonceBytes = 12;
const tagBytes = 16;

export async function readPaymentSettings(
  db: Database,
  secret: string,
): Promise<{
  revision: number;
  settings: StoredPaymentSettings | null;
}> {
  const [row] = await db.select().from(paymentSettings);
  if (!row) return { revision: 0, settings: null };
  try {
    const data = Buffer.from(row.ciphertext, "base64");
    if (data.toString("base64") !== row.ciphertext || data.length <= nonceBytes + tagBytes)
      throw new PaymentSettingsUnavailableError();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      settingsKey(secret),
      data.subarray(0, nonceBytes),
    );
    decipher.setAAD(metadata(row.revision, row.updatedBy));
    decipher.setAuthTag(data.subarray(-tagBytes));
    const plaintext = Buffer.concat([
      decipher.update(data.subarray(nonceBytes, -tagBytes)),
      decipher.final(),
    ]);
    return { revision: row.revision, settings: JSON.parse(plaintext.toString("utf8")) };
  } catch {
    throw new PaymentSettingsUnavailableError();
  }
}

export async function writePaymentSettings(
  db: Database,
  secret: string,
  revision: number,
  settings: StoredPaymentSettings,
  actorId: string,
): Promise<number> {
  const nonce = randomBytes(nonceBytes);
  const cipher = createCipheriv("aes-256-gcm", settingsKey(secret), nonce);
  cipher.setAAD(metadata(revision + 1, actorId));
  const ciphertext = Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(settings)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
  const values = { revision: revision + 1, updatedBy: actorId, ciphertext };
  const returning = { revision: paymentSettings.revision };
  const [saved] =
    revision === 0
      ? await db.insert(paymentSettings).values(values).onConflictDoNothing().returning(returning)
      : await db
          .update(paymentSettings)
          .set(values)
          .where(eq(paymentSettings.revision, revision))
          .returning(returning);
  if (!saved) throw new PaymentSettingsConflictError();
  return saved.revision;
}
