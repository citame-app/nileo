import { salonSettings, service } from "@sob/db";
import { inArray } from "drizzle-orm";
import type { Tx } from "../../tx";

/** The rate assumed when the salon settings row is missing: the Spanish general VAT. */
export const FALLBACK_TAX_BASIS_POINTS = 2100;

export interface ServiceTaxRates {
  /** The salon default, also used for service-related charges such as the travel fee. */
  fallback: number;
  /** The VAT included in a service price: its own rate, its parent's, or the salon default. */
  of(serviceId: string | null | undefined): number;
}

/**
 * Resolves the VAT for the given services. A variant without its own rate takes its parent's;
 * a service without any rate takes the salon default.
 */
export async function serviceTaxRates(
  tx: Pick<Tx, "select">,
  serviceIds: readonly (string | null | undefined)[],
): Promise<ServiceTaxRates> {
  const [settings] = await tx
    .select({ rate: salonSettings.defaultServiceTaxBasisPoints })
    .from(salonSettings)
    .limit(1);
  const fallback = settings?.rate ?? FALLBACK_TAX_BASIS_POINTS;
  const ids = [...new Set(serviceIds.filter((id): id is string => Boolean(id)))];
  const rows = ids.length
    ? await tx
        .select({
          id: service.id,
          rate: service.taxBasisPoints,
          parentId: service.parentServiceId,
        })
        .from(service)
        .where(inArray(service.id, ids))
    : [];
  const parentIds = rows.flatMap((row) =>
    row.rate === null && row.parentId ? [row.parentId] : [],
  );
  const parents = parentIds.length
    ? await tx
        .select({ id: service.id, rate: service.taxBasisPoints })
        .from(service)
        .where(inArray(service.id, parentIds))
    : [];
  const parentRates = new Map(parents.map((row) => [row.id, row.rate]));
  const rates = new Map(
    rows.map((row) => [
      row.id,
      row.rate ?? (row.parentId ? parentRates.get(row.parentId) : null) ?? fallback,
    ]),
  );
  return { fallback, of: (id) => (id ? rates.get(id) : undefined) ?? fallback };
}

/** VAT already included in a gross amount, rounded to the cent. */
export function includedTaxCents(netOfDiscountCents: number, taxBasisPoints: number): number {
  return Math.round((netOfDiscountCents * taxBasisPoints) / (10000 + taxBasisPoints));
}
