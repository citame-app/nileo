import type { Checkout } from "./commerce";
import type { GiftCard } from "./gift-cards";

/**
 * What a client holds and has bought, for the "Tarjetas regalo" and "Bonos y productos" parts of
 * the client profile. Passes come from the pass list filtered by client; gift cards from the gift
 * card list filtered by client (`clientId`); products from the client's paid receipts.
 */

/** Whether the client bought the card or got it (sent to their email, or spent on their receipts). */
export function giftCardRelation(card: Pick<GiftCard, "buyerClientId">, clientId: string) {
  return card.buyerClientId?.toLowerCase() === clientId.toLowerCase() ? "bought" : "received";
}

/** Cards with something left to spend first, then the newest. */
export function sortClientGiftCards<T extends Pick<GiftCard, "availableCents" | "createdAt">>(
  cards: readonly T[],
): T[] {
  return [...cards].sort(
    (a, b) =>
      Number(b.availableCents > 0) - Number(a.availableCents > 0) ||
      b.createdAt.localeCompare(a.createdAt),
  );
}

export interface ProductPurchase {
  /** The product id, or the line's description for a product no longer in the catalog. */
  key: string;
  productId: string | null;
  name: string;
  quantity: number;
  /** What the lines came to before receipt-wide discounts. */
  totalCents: number;
  lastBoughtAt: string;
  times: number;
}

const COUNTED: readonly Checkout["status"][] = ["paid", "partially_refunded"];

/** The products on the client's paid receipts, grouped by product, most recent first. */
export function productPurchases(
  checkouts: readonly Pick<Checkout, "status" | "lines" | "createdAt" | "fulfilledAt">[],
): ProductPurchase[] {
  const byKey = new Map<string, ProductPurchase>();
  for (const checkout of checkouts) {
    if (!COUNTED.includes(checkout.status)) continue;
    const at = checkout.fulfilledAt ?? checkout.createdAt;
    for (const line of checkout.lines) {
      if (line.kind !== "product") continue;
      const key = line.productId ?? `name:${line.description}`;
      const amount = line.quantity * line.unitAmountCents - (line.discountCents ?? 0);
      const current = byKey.get(key);
      if (current) {
        current.quantity += line.quantity;
        current.totalCents += amount;
        current.times += 1;
        if (at > current.lastBoughtAt) {
          current.lastBoughtAt = at;
          current.name = line.description;
        }
      } else
        byKey.set(key, {
          key,
          productId: line.productId ?? null,
          name: line.description,
          quantity: line.quantity,
          totalCents: amount,
          lastBoughtAt: at,
          times: 1,
        });
    }
  }
  return [...byKey.values()].sort((a, b) => b.lastBoughtAt.localeCompare(a.lastBoughtAt));
}
