import type { MandateReference } from "./mandate-types";

/**
 * Providers that can take online payments. Adding one means writing a `PaymentGateway`
 * adapter, giving it a notification route and listing it here and in the contracts.
 */
export const PAYMENT_PROVIDERS = ["redsys", "stripe", "addon"] as const;
export type PaymentProviderId = (typeof PAYMENT_PROVIDERS)[number];
export const isPaymentProvider = (value: unknown): value is PaymentProviderId =>
  typeof value === "string" && (PAYMENT_PROVIDERS as readonly string[]).includes(value);

export class InvalidBankNotificationError extends Error {
  constructor() {
    super("Invalid bank notification");
    this.name = "InvalidBankNotificationError";
  }
}

/** Where the browser goes to pay. POST forms are signed fields; GET is a provider page link. */
export interface HostedPaymentForm {
  action: string;
  method: "POST" | "GET";
  fields: Record<string, string>;
}

export interface BankNotification {
  order: string;
  /**
   * Captured amount reported by the provider. `null` when the provider signs only the order,
   * whose amount was itself signed in the request: the stored amount then applies.
   */
  amountCents: number | null;
  currency: "EUR";
  transactionType: string;
  responseCode: string;
  success: boolean;
  authorizationCode: string | null;
  /** Provider id of the captured charge, needed for refunds (Stripe intent, Addon PASREF). */
  providerReference?: string | null;
  /** Sensitive opaque reference: callers must encrypt it and must not log it. */
  mandate?: MandateReference;
}

/** An authentic provider callback, with what the provider expects to receive back. */
export interface ProviderNotification {
  /** `null`: authentic but irrelevant to accounting (another event type). */
  notification: BankNotification | null;
  /** Some hosted pages show the merchant's reply to the customer. */
  reply?: { kind: "text"; body: string } | { kind: "redirect"; order: string };
}

export interface NotificationRequest {
  body: string;
  headers: Headers;
}

/** Application boundary: accounting never handles a gateway's secret or card details. */
export interface PaymentGateway {
  readonly provider: PaymentProviderId;
  readonly environment: "test" | "live";
  readonly supportsBizum: boolean;
  readonly supportsRecurring?: boolean;
  /** Present when the provider exposes its payouts (Stripe). */
  readonly payoutReader?: PayoutReader;
  chargeRecurring?(input: {
    order: string;
    amountCents: number;
    currency: string;
    mandate: MandateReference;
  }): Promise<BankNotification>;
  checkout(input: {
    order: string;
    amountCents: number;
    currency: string;
    method: "card" | "bizum";
    createMandate?: boolean;
  }): Promise<HostedPaymentForm>;
  /** Throws `InvalidBankNotificationError` unless the provider signed the request. */
  receive(request: NotificationRequest): Promise<ProviderNotification>;
  refund(input: {
    order: string;
    amountCents: number;
    currency: string;
    refundId: string;
    providerReference: string | null;
    authorizationCode: string | null;
  }): Promise<BankNotification>;
}

/** A transfer from the provider to the salon's bank. */
export interface ProviderPayout {
  id: string;
  amountCents: number;
  currency: string;
  status: string;
  arrivalDate: string | null;
  createdAt: Date;
  description: string | null;
}

/** One movement settled in a payout: a charge, a refund, a fee… */
export interface ProviderBalanceTransaction {
  id: string;
  type: string;
  amountCents: number;
  feeCents: number;
  netCents: number;
  createdAt: Date;
  description: string | null;
  /** Provider capture reference (Stripe payment intent) to match the Nileo payment. */
  providerReference: string | null;
  /** Nileo order, when the provider kept it in the metadata. */
  order: string | null;
}

/**
 * Optional capability: providers with a payouts API (Stripe). Redsys and Addon settle through
 * the acquiring bank and have no such API, so their settlements are reconciled from a file.
 */
export interface PayoutReader {
  balance(): Promise<{ availableCents: number; pendingCents: number }>;
  payouts(input: {
    limit: number;
    after?: string;
  }): Promise<{ payouts: ProviderPayout[]; hasMore: boolean }>;
  payoutTransactions(payoutId: string): Promise<ProviderBalanceTransaction[]>;
}

export interface RecurringPaymentSettings {
  encryptionKey: string;
  merchantCode: string;
  terminal: string;
  environment: "test" | "live";
}

/** Order references shared by every provider: 4 digits then up to 8 alphanumerics. */
export const validOrder = (order: string) => /^\d{4}[A-Za-z0-9]{0,8}$/.test(order);
export const validAmount = (amount: number) =>
  Number.isSafeInteger(amount) && amount > 0 && amount < 1e12;

/** Public origin used for callbacks and returns; HTTPS outside local tests. */
export function paymentOrigin(publicURL: string, environment: "test" | "live", label: string) {
  const origin = new URL(publicURL);
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== "/")
    throw new Error(`${label} public URL must be an origin`);
  if (
    origin.protocol !== "https:" &&
    !(
      environment === "test" &&
      origin.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
    )
  )
    throw new Error(`${label} requires HTTPS outside local tests`);
  return origin.origin;
}

/** Reads a provider response without letting an oversized body through. */
export async function boundedText(response: Response, limit = 64_000) {
  const body = await response.text();
  if (body.length > limit) throw new Error("Provider response too large");
  return body;
}
