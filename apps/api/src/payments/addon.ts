import { createHash, timingSafeEqual } from "node:crypto";
import {
  type BankNotification,
  boundedText,
  type HostedPaymentForm,
  InvalidBankNotificationError,
  type NotificationRequest,
  type PaymentGateway,
  type ProviderNotification,
  paymentOrigin,
  validAmount,
  validOrder,
} from "./types";

/**
 * Addon Payments (Comercia Global Payments) Hosted Payment Page and Remote API.
 * Card entry stays on the HPP; Nileo only signs requests and verifies responses.
 */
export interface AddonConfig {
  merchantId: string;
  /** Sub-account that receives the charges (`internet` unless the bank assigned another). */
  account: string;
  sharedSecret: string;
  /** Refund ("rebate") password issued with the account; only its SHA-1 is ever sent. */
  rebatePassword: string | null;
  environment: "test" | "live";
  publicURL: string;
}

export const ADDON_HPP = {
  test: "https://hpp.sandbox.addonpayments.com/pay",
  live: "https://hpp.addonpayments.com/pay",
} as const;
const REMOTE = {
  test: "https://remote.sandbox.addonpayments.com/remote",
  live: "https://remote.addonpayments.com/remote",
} as const;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const sha1 = (value: string) => createHash("sha1").update(value, "utf8").digest("hex");
/** Global Payments hash: SHA1(SHA1(fields joined by ".") + "." + secret), lowercase hex. */
export function addonHash(secret: string, fields: string[]) {
  return sha1(`${sha1(fields.join("."))}.${secret}`);
}

/** yyyyMMddHHmmss in UTC, as the HPP and Remote API expect. */
function timestamp(date: Date) {
  return date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

const xmlEscape = (value: string) => value.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
function xmlField(xml: string, name: string) {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`).exec(xml);
  return match ? match[1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))) : null;
}

export class AddonGateway implements PaymentGateway {
  readonly provider = "addon";
  readonly supportsBizum = false;
  readonly supportsRecurring = false;
  private readonly origin: string;
  constructor(
    private readonly config: AddonConfig,
    private readonly transport: Fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (
      !/^[A-Za-z0-9._-]{1,50}$/.test(config.merchantId) ||
      !/^[A-Za-z0-9._-]{1,30}$/.test(config.account) ||
      !/^[\x21-\x7E]{1,128}$/.test(config.sharedSecret) ||
      (config.rebatePassword !== null && !/^[\x21-\x7E]{1,128}$/.test(config.rebatePassword))
    )
      throw new Error("Invalid Addon Payments merchant configuration");
    if (config.environment !== "test" && config.environment !== "live")
      throw new Error("Invalid Addon Payments environment");
    this.origin = paymentOrigin(config.publicURL, config.environment, "Addon Payments");
  }
  get environment() {
    return this.config.environment;
  }

  async checkout(input: {
    order: string;
    amountCents: number;
    currency: string;
    method: "card" | "bizum";
    createMandate?: boolean;
  }): Promise<HostedPaymentForm> {
    if (!validOrder(input.order) || !validAmount(input.amountCents))
      throw new Error("Invalid payment order or amount");
    if (input.currency !== "EUR") throw new Error("Addon Payments account is configured in EUR");
    if (input.method !== "card" || input.createMandate)
      throw new Error("This Addon Payments method is not configured");
    const ts = timestamp(this.now());
    const amount = String(input.amountCents);
    return {
      action: ADDON_HPP[this.config.environment],
      method: "POST",
      fields: {
        TIMESTAMP: ts,
        MERCHANT_ID: this.config.merchantId,
        ACCOUNT: this.config.account,
        ORDER_ID: input.order,
        AMOUNT: amount,
        CURRENCY: "EUR",
        AUTO_SETTLE_FLAG: "1",
        HPP_VERSION: "2",
        HPP_LANG: "ES",
        MERCHANT_RESPONSE_URL: `${this.origin}/api/payments/addon/notify`,
        SHA1HASH: addonHash(this.config.sharedSecret, [
          ts,
          this.config.merchantId,
          input.order,
          amount,
          "EUR",
        ]),
      },
    };
  }

  /**
   * The HPP posts the result to MERCHANT_RESPONSE_URL and shows our reply to the customer,
   * so the reply sends them back to the receipt page.
   */
  async receive(request: NotificationRequest): Promise<ProviderNotification> {
    if (request.body.length > 16000) throw new InvalidBankNotificationError();
    const fields = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(request.body)) {
      const name = key.toUpperCase();
      if (fields.has(name)) throw new InvalidBankNotificationError();
      fields.set(name, value);
    }
    const order = fields.get("ORDER_ID") ?? "";
    const notification = this.verifyResult({
      timestamp: fields.get("TIMESTAMP"),
      merchantId: fields.get("MERCHANT_ID"),
      account: fields.get("ACCOUNT"),
      order,
      result: fields.get("RESULT"),
      message: fields.get("MESSAGE") ?? "",
      pasref: fields.get("PASREF") ?? "",
      authcode: fields.get("AUTHCODE") ?? "",
      hash: fields.get("SHA1HASH"),
      transactionType: "0",
    });
    return { notification, reply: { kind: "redirect", order } };
  }

  private verifyResult(input: {
    timestamp: string | undefined;
    merchantId: string | undefined;
    account: string | undefined | null;
    order: string;
    result: string | undefined | null;
    message: string;
    pasref: string;
    authcode: string;
    hash: string | undefined | null;
    transactionType: "0" | "3";
  }): BankNotification {
    const { result, hash } = input;
    if (
      !input.timestamp ||
      !/^\d{14}$/.test(input.timestamp) ||
      input.merchantId !== this.config.merchantId ||
      (input.account && input.account !== this.config.account) ||
      !validOrder(input.order) ||
      !result ||
      !/^\d{2,3}$/.test(result) ||
      !hash ||
      !/^[0-9a-fA-F]{40}$/.test(hash) ||
      input.pasref.length > 50 ||
      input.authcode.length > 20
    )
      throw new InvalidBankNotificationError();
    const expected = Buffer.from(
      addonHash(this.config.sharedSecret, [
        input.timestamp,
        input.merchantId,
        input.order,
        result,
        input.message,
        input.pasref,
        input.authcode,
      ]),
      "hex",
    );
    if (!timingSafeEqual(expected, Buffer.from(hash.toLowerCase(), "hex")))
      throw new InvalidBankNotificationError();
    return {
      order: input.order,
      // The signature binds the order, whose amount Nileo signed in the request.
      amountCents: null,
      currency: "EUR",
      transactionType: input.transactionType,
      responseCode: result,
      success: result === "00",
      authorizationCode: input.authcode ? input.authcode.slice(0, 16) : null,
      providerReference: input.pasref || null,
    };
  }

  async refund(input: {
    order: string;
    amountCents: number;
    currency: string;
    refundId: string;
    providerReference: string | null;
    authorizationCode: string | null;
  }): Promise<BankNotification> {
    if (
      !this.config.rebatePassword ||
      !validOrder(input.order) ||
      !validAmount(input.amountCents) ||
      input.currency !== "EUR" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(input.refundId) ||
      !input.providerReference ||
      !/^[A-Za-z0-9]{1,50}$/.test(input.providerReference)
    )
      throw new Error("Invalid refund request");
    const ts = timestamp(this.now());
    const amount = String(input.amountCents);
    const xml = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<request type="rebate" timestamp="${ts}">`,
      `<merchantid>${xmlEscape(this.config.merchantId)}</merchantid>`,
      `<account>${xmlEscape(this.config.account)}</account>`,
      `<amount currency="EUR">${amount}</amount>`,
      `<orderid>${input.order}</orderid>`,
      `<pasref>${xmlEscape(input.providerReference)}</pasref>`,
      `<authcode>${xmlEscape(input.authorizationCode ?? "")}</authcode>`,
      `<comments><comment id="1">${xmlEscape(input.refundId)}</comment></comments>`,
      `<refundhash>${sha1(this.config.rebatePassword)}</refundhash>`,
      // Rebates hash an empty card number after the currency.
      `<sha1hash>${addonHash(this.config.sharedSecret, [ts, this.config.merchantId, input.order, amount, "EUR", ""])}</sha1hash>`,
      `</request>`,
    ].join("");
    try {
      const response = await this.transport(REMOTE[this.config.environment], {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "text/xml; charset=UTF-8" },
        body: xml,
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      const body = await boundedText(response, 16_000);
      const result = this.verifyResult({
        timestamp: /<response[^>]*timestamp="(\d{14})"/.exec(body)?.[1],
        merchantId: xmlField(body, "merchantid") ?? undefined,
        account: xmlField(body, "account"),
        order: xmlField(body, "orderid") ?? "",
        result: xmlField(body, "result"),
        message: xmlField(body, "message") ?? "",
        pasref: xmlField(body, "pasref") ?? "",
        authcode: xmlField(body, "authcode") ?? "",
        hash: xmlField(body, "sha1hash"),
        transactionType: "3",
      });
      if (result.order !== input.order) throw new Error();
      return { ...result, amountCents: input.amountCents };
    } catch {
      // A lost response can follow a completed refund. Blind retries could refund twice.
      throw new Error("Bank refund requires reconciliation");
    }
  }
}
