import type { PaymentMethod } from "@sob/contracts";
import type { Translator } from "~/i18n";

/** Translated name of a stored payment method; counter methods keep the name they had. */
export function paymentMethodName(
  t: Translator,
  method: PaymentMethod | string,
  label?: string | null,
): string {
  if (label) return label;
  // `_other` would read as a plural suffix of a translation key.
  if (method === "external_other") return t("commerce.otherMethod");
  return t(`commerce.${method as Exclude<PaymentMethod, "external_other">}`);
}
