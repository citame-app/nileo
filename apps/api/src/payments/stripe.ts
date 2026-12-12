import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type BankNotification,
  boundedText,
  type HostedPaymentForm,
  InvalidBankNotificationError,
  type NotificationRequest,
  type PaymentGateway,
  type PayoutReader,
  type ProviderBalanceTransaction,
  type ProviderNotification,
  type ProviderPayout,
  paymentOrigin,
  validAmount,
  validOrder,
} from "./types";

export interface StripeConfig {
  /** Secret or restricted key (`sk_` / `rk_`); its prefix decides test or live. */
  publishableKey?: string;
  linkEnabled?: boolean;
  secretKey: string;
  /** Endpoint signing secret (`whsec_...`) of the webhook pointing at `/api/payments/stripe/notify`. */
  webhookSecret: string;
  publicURL: string;
}

const API = "https://api.stripe.com/v1";
/** Pinned so a dashboard upgrade never changes the payloads this adapter parses. */
export const STRIPE_API_VERSION = "2024-06-20";
const SIGNATURE_TOLERANCE_SECONDS = 300;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export function stripeEnvironment(secretKey: string): "test" | "live" {
  const match = /^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.exec(secretKey);
  if (!match) throw new Error("Invalid Stripe secret key");
  return match[2] as "test" | "live";
}

/** Stripe-Signature: `t=<unix>,v1=<hex hmac-sha256 of "t.body">` (several v1 entries allowed). */
export function stripeSignature(secret: string, timestamp: number, body: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * Card entry stays on Stripe Checkout. Only signed webhooks settle a payment; the
 * customer's return to Citame never does.
 */
export class StripeGateway implements PaymentGateway {
  readonly provider = "stripe";
  readonly supportsBizum = false;
  readonly supportsRecurring = false;
  readonly environment: "test" | "live";
  private readonly origin: string;
  constructor(
    private readonly config: StripeConfig,
    private readonly transport: Fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.environment = stripeEnvironment(config.secretKey);
    if (!/^whsec_[A-Za-z0-9+/=_-]{16,}$/.test(config.webhookSecret))
      throw new Error("Invalid Stripe webhook secret");
    this.origin = paymentOrigin(config.publicURL, this.environment, "Stripe");
  }

  /** Payouts to the salon's bank and what each one settles; read only. */
  readonly payoutReader: PayoutReader = {
    balance: async () => {
      const body = await this.call("/balance", null);
      const sum = (key: string) =>
        (Array.isArray(body[key]) ? (body[key] as unknown[]) : [])
          .map(record)
          .filter((entry) => entry?.currency === "eur")
          .reduce(
            (total, entry) => total + (typeof entry?.amount === "number" ? entry.amount : 0),
            0,
          );
      return { availableCents: sum("available"), pendingCents: sum("pending") };
    },
    payouts: async ({ limit, after }) => {
      const query = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 100)) });
      if (after) query.set("starting_after", after);
      const body = await this.call(`/payouts?${query.toString()}`, null);
      const data = Array.isArray(body.data) ? body.data : [];
      return {
        payouts: data.flatMap((item) => {
          const payout = stripePayout(record(item));
          return payout ? [payout] : [];
        }),
        hasMore: body.has_more === true,
      };
    },
    payoutTransactions: async (payoutId) => {
      if (!/^po_[A-Za-z0-9]{6,}$/.test(payoutId)) throw new Error("Invalid Stripe payout id");
      const transactions: ProviderBalanceTransaction[] = [];
      let after: string | undefined;
      // A payout rarely settles more than a few hundred movements; stop at 1,000.
      for (let page = 0; page < 10; page++) {
        const query = new URLSearchParams({ payout: payoutId, limit: "100" });
        query.append("expand[]", "data.source");
        if (after) query.set("starting_after", after);
        const body = await this.call(`/balance_transactions?${query.toString()}`, null);
        const data = Array.isArray(body.data) ? body.data : [];
        for (const item of data) {
          const transaction = stripeBalanceTransaction(record(item));
          if (transaction) transactions.push(transaction);
        }
        const last = record(data.at(-1));
        if (body.has_more !== true || typeof last?.id !== "string") break;
        after = last.id;
      }
      return transactions;
    },
  };

  private async call(path: string, params: URLSearchParams | null, idempotencyKey?: string) {
    const response = await this.transport(`${API}${path}`, {
      method: params ? "POST" : "GET",
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.config.secretKey}`,
        "stripe-version": STRIPE_API_VERSION,
        ...(params ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(params ? { body: params.toString() } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const body = record(JSON.parse(await boundedText(response)));
    if (!response.ok || !body) throw new Error("Stripe request failed");
    return body;
  }

  get supportsEmbedded() {
    return !!this.config.publishableKey?.startsWith("pk_" + this.environment + "_");
  }
  async embedded(input: Parameters<PaymentGateway["checkout"]>[0]) {
    const publishableKey = this.config.publishableKey;
    if (!publishableKey || !this.supportsEmbedded) throw Error("Missing publishable key");
    const result = await this.session(input, true);
    if (
      typeof result.client_secret !== "string" ||
      !result.client_secret.startsWith("cs_" + this.environment + "_")
    )
      throw Error("Missing embedded checkout");
    return {
      publishableKey,
      clientSecret: result.client_secret,
      linkEnabled: !!this.config.linkEnabled,
    };
  }
  async checkout(input: Parameters<PaymentGateway["checkout"]>[0]): Promise<HostedPaymentForm> {
    const session = await this.session(input, false);
    const url = typeof session.url === "string" ? session.url : "";
    if (!url.startsWith("https://checkout.stripe.com/"))
      throw new Error("Stripe did not return a checkout page");
    return { action: url, method: "GET", fields: {} };
  }
  private async session(
    input: {
      order: string;
      amountCents: number;
      currency: string;
      method: "card" | "bizum";
      createMandate?: boolean;
    },
    embedded: boolean,
  ) {
    if (!validOrder(input.order) || !validAmount(input.amountCents))
      throw new Error("Invalid payment order or amount");
    if (input.currency !== "EUR") throw new Error("Stripe payments are configured in EUR");
    if (input.method !== "card" || input.createMandate)
      throw new Error("This Stripe payment method is not configured");
    const result = `${this.origin}/payments/${input.order}`;
    const params = new URLSearchParams({
      mode: "payment",
      client_reference_id: input.order,
      "metadata[order]": input.order,
      "payment_intent_data[metadata][order]": input.order,
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "eur",
      "line_items[0][price_data][unit_amount]": String(input.amountCents),
      "line_items[0][price_data][product_data][name]": `Citame ${input.order}`,
      "payment_method_types[0]": "card",
      locale: "es",
      ...(embedded
        ? { ui_mode: "embedded", redirect_on_completion: "never" }
        : { success_url: result, cancel_url: result }),
    });
    if (embedded && this.config.linkEnabled) params.set("payment_method_types[1]", "link");
    // Resuming the same order within Stripe's idempotency window returns the same session.
    return this.call("/checkout/sessions", params, `citame-checkout-${input.order}`);
  }

  async receive(request: NotificationRequest): Promise<ProviderNotification> {
    const event = this.verifyEvent(request);
    const session = record(record(event.data)?.object);
    const type = event.type;
    if (
      !session ||
      session.object !== "checkout.session" ||
      ![
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
        "checkout.session.async_payment_failed",
        "checkout.session.expired",
      ].includes(String(type))
    )
      return { notification: null };
    const order = session.client_reference_id;
    // Sessions created outside Citame (payment links, other apps) are acknowledged and ignored.
    if (typeof order !== "string" || !validOrder(order)) return { notification: null };
    const paid = session.payment_status === "paid";
    // A completed session with a delayed method settles later through async_payment_*.
    if (type === "checkout.session.completed" && !paid) return { notification: null };
    const amount = session.amount_total;
    if (session.currency !== "eur" || typeof amount !== "number" || !validAmount(amount))
      throw new InvalidBankNotificationError();
    const success =
      paid &&
      (type === "checkout.session.completed" ||
        type === "checkout.session.async_payment_succeeded");
    const intent = typeof session.payment_intent === "string" ? session.payment_intent : null;
    return {
      notification: {
        order,
        amountCents: amount,
        currency: "EUR",
        transactionType: "0",
        responseCode: success ? "paid" : type === "checkout.session.expired" ? "expired" : "failed",
        success,
        authorizationCode: null,
        providerReference: intent,
      },
    };
  }

  private verifyEvent(request: NotificationRequest): Record<string, unknown> {
    try {
      if (request.body.length > 256_000) throw new Error();
      const header = request.headers.get("stripe-signature") ?? "";
      let timestamp = Number.NaN;
      const signatures: string[] = [];
      for (const part of header.split(",")) {
        const [key, value] = part.split("=", 2);
        if (key === "t") timestamp = Number(value);
        if (key === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
      }
      if (!Number.isSafeInteger(timestamp) || signatures.length === 0) throw new Error();
      if (Math.abs(this.now().getTime() / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS)
        throw new Error();
      const expected = Buffer.from(
        stripeSignature(this.config.webhookSecret, timestamp, request.body),
        "hex",
      );
      if (!signatures.some((value) => timingSafeEqual(expected, Buffer.from(value, "hex"))))
        throw new Error();
      const event = record(JSON.parse(request.body));
      if (!event || event.object !== "event") throw new Error();
      // A test-mode event must never settle a live receipt, nor the other way round.
      if (event.livemode !== (this.environment === "live")) throw new Error();
      return event;
    } catch {
      throw new InvalidBankNotificationError();
    }
  }

  async refund(input: {
    order: string;
    amountCents: number;
    currency: string;
    refundId: string;
    providerReference: string | null;
  }): Promise<BankNotification> {
    if (
      !validOrder(input.order) ||
      !validAmount(input.amountCents) ||
      input.currency !== "EUR" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(input.refundId) ||
      !input.providerReference ||
      !/^pi_[A-Za-z0-9]{8,}$/.test(input.providerReference)
    )
      throw new Error("Invalid refund request");
    try {
      const refund = await this.call(
        "/refunds",
        new URLSearchParams({
          payment_intent: input.providerReference,
          amount: String(input.amountCents),
          "metadata[order]": input.order,
          "metadata[refund]": input.refundId,
        }),
        `citame-refund-${input.refundId}`,
      );
      if (
        refund.object !== "refund" ||
        refund.amount !== input.amountCents ||
        refund.currency !== "eur" ||
        refund.payment_intent !== input.providerReference
      )
        throw new Error();
      // `pending` and `requires_action` may still complete: the operator reconciles them.
      if (refund.status !== "succeeded" && refund.status !== "failed") throw new Error();
      return {
        order: input.order,
        amountCents: input.amountCents,
        currency: "EUR",
        transactionType: "3",
        responseCode: String(refund.status),
        success: refund.status === "succeeded",
        authorizationCode: null,
        providerReference: typeof refund.id === "string" ? refund.id : null,
      };
    } catch {
      // A lost response can follow a completed refund. Blind retries could refund twice.
      throw new Error("Bank refund requires reconciliation");
    }
  }
}

const isoDateOf = (seconds: unknown) =>
  typeof seconds === "number" ? new Date(seconds * 1000).toISOString().slice(0, 10) : null;

/** A Stripe payout object as Citame shows it; null for anything unexpected. */
export function stripePayout(payout: Record<string, unknown> | null): ProviderPayout | null {
  if (
    !payout ||
    payout.object !== "payout" ||
    typeof payout.id !== "string" ||
    typeof payout.amount !== "number" ||
    typeof payout.created !== "number"
  )
    return null;
  return {
    id: payout.id,
    amountCents: payout.amount,
    currency: typeof payout.currency === "string" ? payout.currency.toUpperCase() : "EUR",
    status: typeof payout.status === "string" ? payout.status : "unknown",
    arrivalDate: isoDateOf(payout.arrival_date),
    createdAt: new Date(payout.created * 1000),
    description:
      typeof payout.statement_descriptor === "string"
        ? payout.statement_descriptor
        : typeof payout.description === "string"
          ? payout.description
          : null,
  };
}

/** A balance transaction with its expanded source (charge or refund) reduced to what matches. */
export function stripeBalanceTransaction(
  item: Record<string, unknown> | null,
): ProviderBalanceTransaction | null {
  if (
    !item ||
    item.object !== "balance_transaction" ||
    typeof item.id !== "string" ||
    typeof item.amount !== "number" ||
    typeof item.created !== "number"
  )
    return null;
  const source = record(item.source);
  const intent =
    typeof source?.payment_intent === "string"
      ? source.payment_intent
      : typeof record(source?.payment_intent)?.id === "string"
        ? (record(source?.payment_intent)?.id as string)
        : null;
  const order = record(source?.metadata)?.order;
  return {
    id: item.id,
    type: typeof item.type === "string" ? item.type : "unknown",
    amountCents: item.amount,
    feeCents: typeof item.fee === "number" ? item.fee : 0,
    netCents: typeof item.net === "number" ? item.net : item.amount,
    createdAt: new Date(item.created * 1000),
    description: typeof item.description === "string" ? item.description : null,
    providerReference: intent,
    order: typeof order === "string" && validOrder(order) ? order : null,
  };
}
