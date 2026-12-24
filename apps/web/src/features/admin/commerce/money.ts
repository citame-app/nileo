/**
 * Decimal input to integer cents without binary floating-point multiplication. Accepts what
 * reception types or pastes: `45`, `45,5`, `45.50`, `45 €`, `12,50 EUR` and Spanish thousands
 * (`1.234,50`). A lone `1.234` stays rejected: it could mean either 1234 or 1,234.
 */
export function inputCents(value: string): number | null {
  const plain = value
    .trim()
    .replace(/\s*(?:€|eur)$/i, "")
    .replace(/^€\s*/, "")
    .trim();
  const grouped = /^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(plain);
  const match = /^(\d{1,7})(?:[.,](\d{1,2}))?$/.exec(grouped ? plain.replaceAll(".", "") : plain);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents <= 999999999 ? cents : null;
}

/** Cents as an editable amount; Spanish uses a decimal comma (`45,50`). */
export const centsInput = (cents: number, locale: string) =>
  `${Math.floor(cents / 100)}${locale?.startsWith("es") ? "," : "."}${String(cents % 100).padStart(2, "0")}`;

/** Exact EUR amount from a string of cents that may exceed the safe integer range. */
export function stockValue(cents: string, locale: string) {
  const value = BigInt(cents);
  const fraction = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
    useGrouping: false,
  }).format(Number(value % 100n));
  return new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" })
    .formatToParts(value / 100n)
    .map((part) => (part.type === "fraction" ? fraction : part.value))
    .join("");
}

/**
 * Purchase price a delivery line starts with: the cost agreed on the supplier order, otherwise
 * the product's last purchase price; empty when neither is known.
 */
export function prefillUnitCost(
  orderLineCents: number | null | undefined,
  product: { costing?: { lastCostCents: number | null } },
  locale: string,
) {
  const cents = orderLineCents ?? product.costing?.lastCostCents ?? null;
  return cents === null ? "" : centsInput(cents, locale);
}
