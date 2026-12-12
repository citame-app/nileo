import { createCipheriv, createHmac, timingSafeEqual } from "node:crypto";
import { type MandateReference, mandateReferenceSchema } from "./mandate-types";
import {
  type BankNotification,
  type HostedPaymentForm,
  InvalidBankNotificationError,
  type NotificationRequest,
  type PaymentGateway,
  type ProviderNotification,
  paymentOrigin,
  validAmount,
  validOrder,
} from "./types";

export { InvalidBankNotificationError };

export type RedsysEnvironment = "test" | "live";
export interface RedsysConfig {
  secret: string;
  merchantCode: string;
  terminal: string;
  environment: RedsysEnvironment;
  publicURL: string;
  recurringEnabled?: boolean;
  bizumEnabled?: boolean;
}
type RedsysFields = {
  Ds_MerchantParameters: string;
  Ds_Signature: string;
  Ds_SignatureVersion: string;
};

/** Redsys V2 uses the first 16 UTF-8 key characters and the Base64 AES output as HMAC key. */
export function redsysSignature(secret: string, order: string, merchantParameters: string): string {
  if (!secret || !validOrder(order))
    throw new Error("Invalid Redsys signing configuration or order");
  const cipher = createCipheriv(
    "aes-128-cbc",
    Buffer.from(secret.slice(0, 16).padEnd(16, "0"), "utf8"),
    Buffer.alloc(16),
  );
  const diversified = Buffer.concat([cipher.update(order, "utf8"), cipher.final()]).toString(
    "base64",
  );
  return createHmac("sha512", diversified).update(merchantParameters, "utf8").digest("base64url");
}

/** Card entry stays on Redsys. Browser return URLs never establish payment status. */
export class RedsysGateway implements PaymentGateway {
  readonly provider = "redsys";
  private readonly config: RedsysConfig;
  constructor(
    config: RedsysConfig,
    private readonly transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (
      !/^\d{9}$/.test(config.merchantCode) ||
      !/^\d{1,3}$/.test(config.terminal) ||
      !/^[\x20-\x7E]{1,256}$/.test(config.secret)
    )
      throw new Error("Invalid Redsys merchant configuration");
    if (config.environment !== "test" && config.environment !== "live")
      throw new Error("Invalid Redsys environment");
    const origin = paymentOrigin(config.publicURL, config.environment, "Redsys");
    this.config = {
      ...config,
      publicURL: origin,
      terminal: config.terminal.padStart(3, "0"),
    };
  }
  get environment() {
    return this.config.environment;
  }
  get supportsRecurring() {
    return this.config.recurringEnabled === true;
  }
  get supportsBizum() {
    return this.config.bizumEnabled === true;
  }
  private signed(parameters: Record<string, string>): RedsysFields {
    const encoded = Buffer.from(JSON.stringify(parameters), "utf8").toString("base64url");
    return {
      Ds_MerchantParameters: encoded,
      Ds_Signature: redsysSignature(
        this.config.secret,
        parameters.DS_MERCHANT_ORDER ?? "",
        encoded,
      ),
      Ds_SignatureVersion: "HMAC_SHA512_V2",
    };
  }
  async checkout(input: {
    order: string;
    amountCents: number;
    currency: string;
    method: "card" | "bizum";
    createMandate?: boolean;
  }): Promise<HostedPaymentForm> {
    return this.form(input);
  }
  /** Synchronous signing, kept separate so the reference vectors can be tested directly. */
  form(
    input: {
      order: string;
      amountCents: number;
      currency: string;
      method: "card" | "bizum";
      createMandate?: boolean;
    },
    cloud = false,
  ): HostedPaymentForm & { method: "POST"; fields: RedsysFields } {
    if (!validOrder(input.order) || !validAmount(input.amountCents))
      throw new Error("Invalid payment order or amount");
    if (input.currency !== "EUR")
      throw new Error("Redsys currency must match the EUR merchant account");
    if (input.method !== "card" && input.method !== "bizum")
      throw new Error("Invalid payment method");
    if (input.createMandate && (!this.supportsRecurring || input.method !== "card"))
      throw new Error("Recurring card payments are not configured");
    const root = this.config.publicURL;
    const result = cloud ? "https://citame.app/?cuenta=citas" : `${root}/payments/${input.order}`;
    return {
      method: "POST",
      action:
        this.config.environment === "test"
          ? "https://sis-t.redsys.es:25443/sis/realizarPago"
          : "https://sis.redsys.es/sis/realizarPago",
      fields: this.signed({
        DS_MERCHANT_ORDER: input.order,
        DS_MERCHANT_AMOUNT: String(input.amountCents),
        DS_MERCHANT_CURRENCY: "978",
        DS_MERCHANT_TRANSACTIONTYPE: "0",
        DS_MERCHANT_MERCHANTCODE: this.config.merchantCode,
        DS_MERCHANT_TERMINAL: this.config.terminal,
        DS_MERCHANT_MERCHANTURL: `${root}/api/payments/redsys/notify`,
        DS_MERCHANT_URLOK: result,
        DS_MERCHANT_URLKO: result,
        ...(input.method === "bizum" ? { DS_MERCHANT_PAYMETHODS: "z" } : {}),
        ...(input.createMandate
          ? {
              DS_MERCHANT_IDENTIFIER: "REQUIRED",
              DS_MERCHANT_COF_INI: "S",
              DS_MERCHANT_COF_TYPE: "R",
            }
          : {}),
      }),
    };
  }
  async chargeRecurring(input: {
    order: string;
    amountCents: number;
    currency: string;
    mandate: MandateReference;
  }): Promise<BankNotification> {
    const reference = mandateReferenceSchema.safeParse(input.mandate);
    const month = Temporal.Instant.from(this.now().toISOString())
      .toZonedDateTimeISO("Europe/Madrid")
      .toPlainDate()
      .toString()
      .slice(2, 7)
      .replace("-", "");
    if (
      !this.supportsRecurring ||
      !validOrder(input.order) ||
      !validAmount(input.amountCents) ||
      input.currency !== "EUR" ||
      !reference.success ||
      reference.data.expiry < month
    )
      throw new Error("Invalid recurring payment request");
    const fields = this.signed({
      DS_MERCHANT_ORDER: input.order,
      DS_MERCHANT_AMOUNT: String(input.amountCents),
      DS_MERCHANT_CURRENCY: "978",
      DS_MERCHANT_TRANSACTIONTYPE: "0",
      DS_MERCHANT_MERCHANTCODE: this.config.merchantCode,
      DS_MERCHANT_TERMINAL: this.config.terminal,
      DS_MERCHANT_IDENTIFIER: reference.data.reference,
      ...(reference.data.transactionId
        ? { DS_MERCHANT_COF_TXNID: reference.data.transactionId }
        : {}),
      DS_MERCHANT_COF_INI: "N",
      DS_MERCHANT_COF_TYPE: "R",
      DS_MERCHANT_EXCEP_SCA: "MIT",
      DS_MERCHANT_DIRECTPAYMENT: "true",
      DS_MERCHANT_MERCHANTURL: `${this.config.publicURL}/api/payments/redsys/notify`,
    });
    try {
      const origin =
        this.config.environment === "test"
          ? "https://sis-t.redsys.es:25443"
          : "https://sis.redsys.es";
      const response = await this.transport(`${origin}/sis/rest/trataPeticionREST`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fields),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error();
      const body = await response.text();
      if (body.length > 16000) throw new Error();
      const result = this.verify(JSON.parse(body), "0");
      if (
        result.order !== input.order ||
        result.amountCents !== input.amountCents ||
        result.currency !== input.currency
      )
        throw new Error();
      return result;
    } catch {
      throw new Error("Bank recurring payment requires reconciliation");
    }
  }
  async refund(input: {
    order: string;
    amountCents: number;
    currency: string;
    refundId: string;
  }): Promise<BankNotification> {
    // Redsys refunds address the original order; no provider reference is needed.
    if (
      !validOrder(input.order) ||
      !validAmount(input.amountCents) ||
      input.currency !== "EUR" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(input.refundId)
    )
      throw new Error("Invalid refund request");
    const fields = this.signed({
      DS_MERCHANT_ORDER: input.order,
      DS_MERCHANT_AMOUNT: String(input.amountCents),
      DS_MERCHANT_CURRENCY: "978",
      DS_MERCHANT_TRANSACTIONTYPE: "3",
      DS_MERCHANT_MERCHANTCODE: this.config.merchantCode,
      DS_MERCHANT_TERMINAL: this.config.terminal,
      DS_MERCHANT_MERCHANTDATA: input.refundId,
    });
    try {
      const origin =
        this.config.environment === "test"
          ? "https://sis-t.redsys.es:25443"
          : "https://sis.redsys.es";
      const response = await this.transport(`${origin}/sis/rest/trataPeticionREST`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fields),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("Bank request failed");
      const result = this.verify((await response.json()) as Record<string, unknown>, "3");
      if (
        result.order !== input.order ||
        result.amountCents !== input.amountCents ||
        result.currency !== input.currency
      )
        throw new Error("Bank refund does not match request");
      return result;
    } catch {
      // A lost response can follow a completed refund. Blind retries could refund twice.
      throw new Error("Bank refund requires reconciliation");
    }
  }
  async receive(request: NotificationRequest): Promise<ProviderNotification> {
    if (request.body.length > 16000) throw new InvalidBankNotificationError();
    const fields: Record<string, unknown> = {};
    for (const [key, value] of new URLSearchParams(request.body)) {
      if (Object.hasOwn(fields, key)) throw new InvalidBankNotificationError();
      fields[key] = value;
    }
    return { notification: this.verify(fields), reply: { kind: "text", body: "OK" } };
  }
  verify(fields: Record<string, unknown>, expectedType = "0"): BankNotification {
    try {
      return this.verifyMessage(fields, expectedType);
    } catch {
      throw new InvalidBankNotificationError();
    }
  }
  private verifyMessage(fields: Record<string, unknown>, expectedType: string): BankNotification {
    const encoded = fields.Ds_MerchantParameters;
    const signature = fields.Ds_Signature;
    if (
      fields.Ds_SignatureVersion !== "HMAC_SHA512_V2" ||
      typeof encoded !== "string" ||
      encoded.length > 8192 ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded) ||
      typeof signature !== "string" ||
      !/^[A-Za-z0-9+/_-]{86}={0,2}$/.test(signature)
    )
      throw new Error("Invalid bank notification");
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    } catch {
      throw new Error("Invalid bank notification");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("Invalid bank notification");
    const params: Record<string, string> = {};
    const seen = new Set<string>();
    const optional = new Set([
      "ds_merchant_identifier",
      "ds_merchant_cof_txnid",
      "ds_expirydate",
      "ds_card_last4",
    ]);
    const required = new Set([
      "ds_order",
      "ds_amount",
      "ds_currency",
      "ds_merchantcode",
      "ds_terminal",
      "ds_response",
      "ds_transactiontype",
      "ds_authorisationcode",
    ]);
    for (const [key, value] of Object.entries(parsed)) {
      const name = key.toLowerCase();
      if (seen.has(name)) throw new Error("Invalid bank notification");
      seen.add(name);
      if (optional.has(name) && typeof value === "string") params[name] = value;
      if (required.has(name)) {
        if (typeof value !== "string") throw new Error("Invalid bank notification");
        params[name] = value;
      }
    }
    const order = params.ds_order ?? "";
    const expected = Buffer.from(redsysSignature(this.config.secret, order, encoded), "base64url");
    const actual = Buffer.from(signature, "base64");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new Error("Invalid bank signature");
    const amountCents = Number(params.ds_amount);
    if (
      params.ds_merchantcode !== this.config.merchantCode ||
      (params.ds_terminal ?? "").padStart(3, "0") !== this.config.terminal ||
      params.ds_currency !== "978" ||
      params.ds_transactiontype !== expectedType ||
      !/^\d{1,12}$/.test(params.ds_amount ?? "") ||
      !validAmount(amountCents) ||
      !/^\d{4}$/.test(params.ds_response ?? "")
    )
      throw new Error("Bank notification does not match merchant or operation");
    const responseCode = params.ds_response ?? "";
    const mandate =
      expectedType === "0" && Number(responseCode) < 100 && this.supportsRecurring
        ? mandateReferenceSchema.safeParse({
            reference: params.ds_merchant_identifier,
            transactionId: params.ds_merchant_cof_txnid ?? null,
            expiry: params.ds_expirydate,
            last4: params.ds_card_last4 ?? null,
          })
        : null;
    return {
      order,
      amountCents,
      currency: "EUR",
      transactionType: expectedType,
      responseCode,
      success: expectedType === "0" ? Number(responseCode) < 100 : responseCode === "0900",
      authorizationCode: params.ds_authorisationcode?.slice(0, 16) ?? null,
      ...(mandate?.success ? { mandate: mandate.data } : {}),
    };
  }
}
