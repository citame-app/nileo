/**
 * Money as the till handles it: amounts are integer cents everywhere (the API's unit), typed with
 * a decimal comma in Spanish, and every money-moving request carries an idempotency key so a retry
 * after a lost answer never charges, refunds or moves cash twice.
 */
import type { Checkout } from "@sob/contracts";
import { effect, signal, untracked } from "nsh";
import { displayLocale } from "../../data/preferences";
import { formatMoney } from "../../format";

/** The largest amount the API takes (`moneyCentsSchema`). */
export const MAX_CENTS = 999_999_999;

/**
 * What reception types or pastes, as cents, without floating-point multiplication: `45`, `45,5`,
 * `45.50`, `45 €`, `12,50 EUR` and Spanish thousands (`1.234,50`). A lone `1.234` stays rejected:
 * it could mean either 1234 or 1,234. Null when it is not an amount.
 */
export function parseCents(value: string): number | null {
  const plain = value
    .trim()
    .replace(/\s*(?:€|eur)$/i, "")
    .replace(/^€\s*/, "")
    .trim();
  const grouped = /^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(plain);
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(grouped ? plain.replace(/\./g, "") : plain);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents <= MAX_CENTS ? cents : null;
}

/** Cents as an editable amount: `45,50` in Spanish, `45.50` otherwise. */
export function centsText(cents: number, locale = displayLocale()): string {
  const separator = locale.startsWith("es") ? "," : ".";
  return `${Math.floor(cents / 100)}${separator}${String(cents % 100).padStart(2, "0")}`;
}

/** An amount in euros for the salon's locale (receipts are EUR only). */
export const euros = (cents: number) => formatMoney(cents, "EUR", displayLocale());

/** A fresh idempotency key: a UUID fits the API's `[A-Za-z0-9_-]{8,100}`. */
export const newKey = () => crypto.randomUUID();

/** A money request whose answer was lost: its key, and what the form held when it was sent. */
export interface Unresolved<Draft> {
  key: string;
  draft: Draft;
}

const unresolved = new Map<string, Unresolved<unknown>>();

/**
 * Money requests that may have gone through, by what they were for (`pay:<receipt>`,
 * `refund:<payment>`, `cash:<session>`). A form that closes or reopens finds its attempt here and
 * resumes it read-only, so only the same request with the same key can be sent until it is settled.
 */
export const unresolvedAttempts = {
  get: <Draft>(scope: string) => unresolved.get(scope) as Unresolved<Draft> | undefined,
  set: <Draft>(scope: string, attempt: Unresolved<Draft>) => {
    unresolved.set(scope, attempt);
  },
  settle: (scope: string) => {
    unresolved.delete(scope);
  },
};

/** How much of a payment can still be refunded (requested and in-flight refunds count). */
export function refundableCents(receipt: Checkout, paymentId: string): number {
  const payment = receipt.payments.find((p) => p.id === paymentId);
  if (!payment) return 0;
  const reserved = receipt.refunds
    .filter((r) => r.paymentId === paymentId && r.status !== "failed" && !r.cancelledAt)
    .reduce((sum, r) => sum + r.amountCents, 0);
  return Math.max(0, payment.amountCents - reserved);
}

/** What the receipt can be charged now: nothing while a variable price is still to be set. */
export function payableCents(receipt: Checkout): number {
  const unresolved = receipt.lines.some((line) => line.pricePending);
  if (unresolved && receipt.protection?.state !== "pending") return 0;
  return receipt.payableCents ?? receipt.balanceCents;
}

/** A payment still at the bank, or one the bank left unclear: nothing else is charged meanwhile. */
export function unresolvedPayment(receipt: Checkout): boolean {
  return receipt.payments.some((p) => p.status === "pending" || p.status === "reconciliation");
}

const salesVersion = signal(0);

/** A page that charged, refunded or moved cash says so; the money pages above it reload. */
export function moneyChanged() {
  salesVersion.set(salesVersion() + 1);
}

/** Runs `reload` after each money change made elsewhere in the app (not at first). */
export function onMoneyChanged(reload: () => unknown) {
  const start = untracked(salesVersion);
  effect(() => {
    if (salesVersion() !== start) untracked(() => void reload());
  });
}
