/** The name of a payment method. */
import type { PaymentMethod } from "@sob/contracts";
import { t } from "nsh/i18n";

/** A counter method keeps the name it had when it was taken, so renames never rewrite receipts. */
export function methodLabel(method: PaymentMethod, label?: string | null): string {
  if (label) return label;
  switch (method) {
    case "cash":
      return t("money.method.cash");
    case "external_card":
      return t("money.method.card");
    case "external_other":
      return t("money.method.other");
    case "online_card":
      return t("money.method.onlineCard");
    case "online_bizum":
      return t("money.method.bizum");
    case "gift_card":
      return t("money.method.giftCard");
    case "package":
      return t("money.method.package");
    case "membership":
      return t("money.method.membership");
    case "chain":
      return t("money.method.chain");
  }
}
