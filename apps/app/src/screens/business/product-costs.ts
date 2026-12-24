/**
 * Pure helpers for the product detail: purchase costs and how a stock movement explains itself.
 * The API sends costs only to people who can read them, so their absence hides the section.
 */

/** Exact EUR amount from a string of cents that can exceed the safe integer range. */
export function formatCentsString(cents: string, locale: string): string {
  const value = BigInt(cents);
  const fraction = String(value % 100n).padStart(2, "0");
  return new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" })
    .formatToParts(value / 100n)
    .map((part) => (part.type === "fraction" ? fraction : part.value))
    .join("");
}

/** Margin with a real minus sign, so a loss reads at a glance. */
export function formatMargin(cents: number, money: (cents: number) => string): string {
  return cents < 0 ? `−${money(-cents)}` : money(cents);
}

/** The free-text note of a movement, unless it only repeats its typed reason. */
export function movementNote(movement: { reason: string; reasonCode?: string }): string | null {
  return movement.reason && movement.reason !== movement.reasonCode ? movement.reason : null;
}
