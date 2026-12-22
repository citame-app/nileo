import type { TerminalCharge } from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/icons";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { invalidateCommerce } from "./invalidate";

export const terminalChargeKey = (checkoutId: string) =>
  ["commerce", "admin", "terminal-charge", checkoutId] as const;

/** What happened with the amount sent to the card terminal or cash machine. */
export function TerminalChargeStatus({
  charge,
  money,
}: {
  charge: TerminalCharge;
  money: (cents: number) => string;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const act = useMutation({
    mutationFn: (action: "cancel" | "record" | "resolve") =>
      action === "cancel"
        ? api().commerce.cancelTerminalCharge(charge.id)
        : api().commerce.settleTerminalCharge(charge.id, action),
    onSuccess: (updated) => {
      queries.setQueryData(terminalChargeKey(charge.checkoutId), { charge: updated });
      void invalidateCommerce(queries);
    },
  });
  const amount = money(charge.amountCents);
  const failed = act.isError && (
    <p role="alert" className="text-sm text-danger-fg">
      {t("commerce.paymentError")}
    </p>
  );
  if (charge.status === "waiting")
    return (
      <div className="space-y-4 rounded-lg border border-line-strong bg-sunken p-4">
        <div role="status" className="flex items-start gap-3">
          <Spinner className="mt-1 shrink-0 animate-spin text-accent motion-reduce:animate-[spin_2s_linear_infinite]" />
          <div className="space-y-1">
            <p className="font-semibold">{t("commerce.terminal.waiting", { amount })}</p>
            <p className="text-sm text-muted">
              {t(
                charge.visitAppointmentId
                  ? "commerce.terminal.visitHelp"
                  : "commerce.terminal.waitingHelp",
              )}
            </p>
          </div>
        </div>
        <Button
          variant="secondary"
          loading={act.isPending}
          disabled={!online}
          onClick={() => act.mutate("cancel")}
        >
          {t("commerce.terminal.cancel")}
        </Button>
        {failed}
      </div>
    );
  if (charge.status === "unrecorded") {
    const mismatch = charge.message === "amount_mismatch";
    return (
      <div role="alert" className="space-y-3 rounded-lg bg-warning-soft p-4 text-warning-fg">
        <p>
          {t(mismatch ? "commerce.terminal.mismatch" : "commerce.terminal.unrecorded", { amount })}
        </p>
        {charge.reference && (
          <p className="text-sm">
            {t("commerce.terminal.reference", { reference: charge.reference })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {!mismatch && (
            <Button disabled={!online || act.isPending} onClick={() => act.mutate("record")}>
              {t("commerce.terminal.record")}
            </Button>
          )}
          <Button
            variant="secondary"
            disabled={!online || act.isPending}
            onClick={() => act.mutate("resolve")}
          >
            {t("commerce.terminal.resolve")}
          </Button>
        </div>
        {failed}
      </div>
    );
  }
  if (charge.status === "approved" || charge.status === "resolved") return null;
  return (
    <p role="status" className="rounded-lg bg-sunken p-3 text-sm">
      {t(`commerce.terminal.${charge.status}`)}
      {charge.status === "declined" && charge.message ? `: ${charge.message}` : ""}
    </p>
  );
}
