import { z } from "zod";

/**
 * Indirect tax of the salon's territory. IVA applies in the peninsula and the Balearic Islands,
 * IGIC in the Canary Islands and IPSI in Ceuta and Melilla. Prices always include the tax.
 */
export const TAX_REGIMES = ["iva", "igic", "ipsi"] as const;
export const taxRegimeSchema = z.enum(TAX_REGIMES);
export type TaxRegime = z.infer<typeof taxRegimeSchema>;

/** Rates offered in the editors for each regime, in basis points, the general rate first. */
export const TAX_RATES_BY_REGIME: Record<TaxRegime, readonly number[]> = {
  /** General, reduced, super-reduced and zero. */
  iva: [2100, 1000, 400, 0],
  /** General 7 %, reduced 3 %, zero, special 5 %, increased 9.5 % and 15 %, special increased 20 %. */
  igic: [700, 300, 0, 500, 950, 1500, 2000],
  /** Ceuta and Melilla ordinances range from 0.5 % to 10 %. */
  ipsi: [400, 1000, 800, 600, 500, 300, 200, 100, 50, 0],
};

/** The rates of a regime, plus `extra` (a saved rate) when it is not among them. */
export function taxRatesFor(regime: TaxRegime, extra?: number | null): number[] {
  const rates = [...TAX_RATES_BY_REGIME[regime]];
  return extra == null || rates.includes(extra) ? rates : [...rates, extra];
}

/** General rate of a regime: what defaults move to when the salon changes regime. */
export const generalTaxRate = (regime: TaxRegime) => TAX_RATES_BY_REGIME[regime][0] ?? 0;

/** Short name printed on receipts and invoices. */
export const TAX_NAMES: Record<TaxRegime, string> = { iva: "IVA", igic: "IGIC", ipsi: "IPSI" };

/** VeriFactu `Impuesto` code: 01 IVA, 02 IPSI, 03 IGIC. */
export const VERIFACTU_TAX_CODES: Record<TaxRegime, "01" | "02" | "03"> = {
  iva: "01",
  ipsi: "02",
  igic: "03",
};

/**
 * Exemption causes of a 0 % line (VeriFactu `OperacionExenta`): E1 art. 20 (health, education…),
 * E2 art. 21 (exports), E3 art. 22, E4 arts. 23 and 24, E5 art. 25 (intra-EU), E6 other.
 * A 0 % line without a cause is reported as not subject (N1).
 */
export const TAX_EXEMPTIONS = ["E1", "E2", "E3", "E4", "E5", "E6"] as const;
export const taxExemptionSchema = z.enum(TAX_EXEMPTIONS);
export type TaxExemption = z.infer<typeof taxExemptionSchema>;
