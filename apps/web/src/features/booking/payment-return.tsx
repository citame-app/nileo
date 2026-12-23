import { CreditCardIcon } from "~/components/ui/icons";
import { useI18n } from "~/i18n/react";

export function PaymentReturnNotice() {
  const { t } = useI18n();
  return (
    <div className="grid min-h-dvh place-items-center px-5 py-10">
      <section className="w-full max-w-md rounded-xl border border-line bg-surface p-7 text-center shadow-sm sm:p-10">
        <div className="mx-auto mb-6 grid size-14 place-items-center rounded-full bg-accent-soft text-accent-soft-fg">
          <CreditCardIcon width={28} height={28} />
        </div>
        <h1 className="text-2xl text-fg">{t("commerce.returnBooking")}</h1>
        <p className="mt-4 leading-relaxed text-muted">{t("commerce.returnCheck")}</p>
        <p className="mt-6 border-t border-line pt-5 text-sm font-medium text-fg">
          {t("commerce.returnClose")}
        </p>
      </section>
    </div>
  );
}
