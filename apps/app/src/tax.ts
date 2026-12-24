/**
 * The salon's indirect tax as the screens name it: IVA in the peninsula and the Balearic Islands,
 * IGIC in the Canary Islands, IPSI in Ceuta and Melilla; and the exemption cause (E1–E6) a 0 %
 * line carries to VeriFactu.
 */
import {
  generalTaxRate,
  TAX_EXEMPTIONS,
  TAX_NAMES,
  type TaxExemption,
  type TaxRegime,
  taxRatesFor,
} from "@sob/contracts";
import { t } from "nsh/i18n";
import { formatMoney } from "./format";

export { TAX_EXEMPTIONS };

export const taxName = (regime: TaxRegime | null | undefined) => TAX_NAMES[regime ?? "iva"];

/** A rate in basis points as a percentage in the reader's locale: 2100 → "21", 950 → "9,5". */
export function ratePercent(basisPoints: number, locale: string): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(basisPoints / 100);
}

/** The rates an editor offers: the regime's, plus the saved one when it is not among them. */
export const editorRates = (regime: TaxRegime | null | undefined, saved?: number | null) =>
  taxRatesFor(regime ?? "iva", saved);

/**
 * A default rate after the regime changed: kept when the new regime has it, otherwise the
 * regime's general rate.
 */
export function rateForRegime(regime: TaxRegime, current: number): number {
  return taxRatesFor(regime).includes(current) ? current : generalTaxRate(regime);
}

/** Whether a line at this rate (null: the salon default) is at 0 % and may carry a cause. */
export function isZeroRate(rate: number | null, defaultRate: number | null): boolean {
  return (rate ?? defaultRate) === 0;
}

/** The exemption to send: only for a 0 % rate; otherwise none (null clears a saved one). */
export function exemptionToSend(
  rate: number | null,
  defaultRate: number | null,
  exemption: TaxExemption | null,
): TaxExemption | null {
  return isZeroRate(rate, defaultRate) ? exemption : null;
}

/**
 * An invoice's tax by rate as lines to read: "IVA 21 %: base 20,00 € · cuota 4,20 €", and for a
 * 0 % rate its exemption cause or "No sujeta".
 */
export function breakdownLines(
  invoice: {
    taxRegime?: TaxRegime;
    breakdown: readonly {
      taxBasisPoints: number;
      baseCents: number;
      taxCents: number;
      exemption?: TaxExemption;
    }[];
  },
  locale: string,
): { key: string; text: string }[] {
  const name = taxName(invoice.taxRegime);
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  return invoice.breakdown.map((line) => {
    const rate = `${name} ${ratePercent(line.taxBasisPoints, locale)} %`;
    const amounts =
      line.taxBasisPoints === 0
        ? t("tax.lineZero", { base: money(line.baseCents), cause: exemptionLabel(line.exemption) })
        : t("tax.line", { base: money(line.baseCents), tax: money(line.taxCents) });
    return { key: `${line.taxBasisPoints}-${line.exemption ?? ""}`, text: `${rate}: ${amounts}` };
  });
}

/** The tax settings as the owner edits them. */
export interface TaxForm {
  regime: TaxRegime;
  serviceRate: number;
  productRate: number;
}

export function taxFormOf(settings: {
  taxRegime?: TaxRegime;
  defaultServiceTaxBasisPoints: number;
  defaultProductTaxBasisPoints: number;
}): TaxForm {
  return {
    regime: settings.taxRegime ?? "iva",
    serviceRate: settings.defaultServiceTaxBasisPoints,
    productRate: settings.defaultProductTaxBasisPoints,
  };
}

/** A new regime moves each default to its general rate unless the regime has it. */
export function taxFormWithRegime(form: TaxForm, regime: TaxRegime): TaxForm {
  return {
    regime,
    serviceRate: rateForRegime(regime, form.serviceRate),
    productRate: rateForRegime(regime, form.productRate),
  };
}

/** Only what changed, as the salon settings take it. */
export function taxChanges(
  before: TaxForm,
  after: TaxForm,
): {
  taxRegime?: TaxRegime;
  defaultServiceTaxBasisPoints?: number;
  defaultProductTaxBasisPoints?: number;
} {
  return {
    ...(after.regime !== before.regime ? { taxRegime: after.regime } : {}),
    ...(after.serviceRate !== before.serviceRate
      ? { defaultServiceTaxBasisPoints: after.serviceRate }
      : {}),
    ...(after.productRate !== before.productRate
      ? { defaultProductTaxBasisPoints: after.productRate }
      : {}),
  };
}

/** "Exenta (E1 · art. 20)" for a cause; "No sujeta" for a 0 % line without one. */
export function exemptionLabel(exemption: TaxExemption | null | undefined): string {
  return exemption ? t(`tax.exemption.${exemption}`) : t("tax.notSubject");
}
