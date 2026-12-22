/** Why a money request failed, in the till's words; generic failures read as everywhere else. */
import { ApiError, NetworkError, ResponseShapeError } from "@sob/api-client";
import { t } from "nsh/i18n";
import { failureText } from "../../ui/kit";

export function moneyFailure(error: unknown): string {
  if (error instanceof ApiError) {
    const message = error.message;
    if (/Open the cash register/i.test(message)) return t("money.errors.registerClosed");
    if (/already open/i.test(message)) return t("money.errors.registerAlreadyOpen");
    if (/enough cash/i.test(message)) return t("money.errors.notEnoughCash");
    if (/exceeds the available register/i.test(message)) return t("money.errors.notEnoughCash");
    if (/Wait for the terminal/i.test(message)) return t("money.errors.terminalBusy");
    if (/exceeds the balance|another payment is unresolved/i.test(message))
      return t("money.errors.balanceChanged");
    if (/Refund exceeds/i.test(message)) return t("money.errors.refundTooLarge");
    if (/final service price|final amount/i.test(message)) return t("money.errors.pricePending");
    if (/Cash movements changed/i.test(message)) return t("money.errors.registerChanged");
    if (/Cancelled appointments/i.test(message)) return t("money.errors.cancelled");
    if (/Booksy/i.test(message)) return t("money.errors.booksy");
    if (/gift card|gift/i.test(message)) return t("money.errors.giftCard");
    if (/Idempotency key already belongs/i.test(message)) return t("money.errors.changedRequest");
    if (error.code === "payment_unavailable") return t("money.errors.unavailable");
  }
  return failureText(error);
}

/**
 * Whether a money request may have gone through although it failed here: the answer was lost
 * (network), came from a proxy after the API committed (5xx), or did not read as the contract
 * says (2xx with an unexpected body). Its retry must carry the same idempotency key. A deliberate
 * refusal (4xx, or the payment provider reported unavailable) is a new attempt next time.
 */
export function isAmbiguous(error: unknown): boolean {
  if (error instanceof NetworkError || error instanceof ResponseShapeError) return true;
  return error instanceof ApiError && error.status >= 500 && error.code !== "payment_unavailable";
}
