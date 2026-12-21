import type { CancellationFee, UserRole } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { Sheet } from "~/components/ui/sheet";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { dateFormatter, formatMoney } from "~/lib/format";
import { CheckoutPanel } from "./checkout-panel";
import { invalidateCommerce } from "./invalidate";

/** "Por cobrar → Tasas de cancelación": fees the deposit did not cover, never auto-charged. */
export function CancellationFees({ onCharged }: { onCharged: (checkoutId: string) => void }) {
  const { t } = useI18n();
  const fees = useQuery({
    queryKey: ["commerce", "cancellation-fees", "pending"],
    queryFn: ({ signal }) => api().commerce.cancellationFees({ status: "pending" }, signal),
    refetchOnMount: "always",
  });
  return (
    <section className="space-y-2" aria-labelledby="pos-cancellation-fees">
      <h3 id="pos-cancellation-fees" className="font-semibold">
        {t("pos.fees.title")}
      </h3>
      <p className="text-sm text-muted">{t("pos.fees.help")}</p>
      {fees.isPending ? (
        <Skeleton className="h-20" />
      ) : fees.isError ? (
        <ErrorState error={fees.error} onRetry={() => void fees.refetch()} />
      ) : fees.data.fees.length ? (
        // preserves list semantics in Safari when CSS hides markers.
        <ul className="pos-due-list" role="list">
          {fees.data.fees.map((fee) => (
            <li key={fee.id}>
              <FeeCard fee={fee} onCharged={onCharged} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">{t("pos.fees.none")}</p>
      )}
    </section>
  );
}

/** The fee of a cancelled or missed appointment, shown in its detail. */
export function AppointmentCancellationFee({
  appointmentId,
  role,
}: {
  appointmentId: string;
  role: UserRole;
}) {
  const [receipt, setReceipt] = useState<string | null>(null);
  const { t } = useI18n();
  const fees = useQuery({
    queryKey: ["commerce", "cancellation-fees", "appointment", appointmentId],
    queryFn: ({ signal }) =>
      api().commerce.cancellationFees({ status: "all", appointmentId }, signal),
  });
  const fee = fees.data?.fees[0];
  if (!fee) return null;
  return (
    <section className="space-y-2 rounded-lg border border-line p-3 text-sm">
      <h3 className="font-medium">{t("pos.fees.title")}</h3>
      <FeeCard fee={fee} onCharged={setReceipt} />
      <Sheet
        open={receipt !== null}
        onOpenChange={(open) => {
          if (!open) setReceipt(null);
        }}
        title={t("commerce.receipt")}
        size="lg"
      >
        {receipt && <CheckoutPanel id={receipt} mode="admin" role={role} />}
      </Sheet>
    </section>
  );
}

function FeeCard({
  fee,
  onCharged,
}: {
  fee: CancellationFee;
  onCharged: (checkoutId: string) => void;
}) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const [requestKey] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState("");
  const [waiving, setWaiving] = useState(false);
  const capabilities = useQuery({
    queryKey: ["commerce", "admin", "capabilities"],
    queryFn: () => api().commerce.capabilities("admin"),
  });
  const canWaive = capabilities.data?.permissions?.refunds ?? false;
  const charge = useMutation({
    mutationFn: () => api().commerce.chargeCancellationFee(fee.id, requestKey),
    onSuccess: (receipt) => {
      void invalidateCommerce(queries);
      onCharged(receipt.id);
    },
  });
  const waive = useMutation({
    mutationFn: () => api().commerce.waiveCancellationFee(fee.id, reason.trim()),
    onSuccess: () => {
      setWaiving(false);
      void invalidateCommerce(queries);
    },
  });
  const money = (cents: number) => formatMoney(cents, "EUR", locale);
  const when = dateFormatter(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(
    new Date(fee.startsAt),
  );
  return (
    <div className="w-full min-w-0 space-y-2 wrap-anywhere">
      <strong>
        {when} · {fee.clientName}
      </strong>
      <p className="text-sm text-muted">
        {t(`pos.fees.kind.${fee.kind}`)} · {fee.serviceNames.join(", ")}
      </p>
      <p className="text-sm tabular-nums">
        {fee.coveredCents > 0 && `${t("pos.fees.covered", { amount: money(fee.coveredCents) })} · `}
        <span className="font-semibold">
          {t("pos.fees.due", { amount: money(fee.amountCents) })}
        </span>
      </p>
      <p role="status" className="text-sm">
        {fee.status === "waived"
          ? t("pos.fees.status.waived", { reason: fee.waiverReason ?? "" })
          : t(`pos.fees.status.${fee.status}`)}
      </p>
      {fee.status === "pending" && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={!online || charge.isPending}
            onClick={() => charge.mutate()}
          >
            {t("pos.fees.charge")}
          </Button>
          {canWaive && !waiving && (
            <Button variant="ghost" disabled={!online} onClick={() => setWaiving(true)}>
              {t("pos.fees.waive")}
            </Button>
          )}
        </div>
      )}
      {fee.status === "pending" && waiving && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (reason.trim().length >= 3) waive.mutate();
          }}
        >
          <TextField
            label={t("pos.fees.reason")}
            hint={t("pos.fees.reasonHelp")}
            value={reason}
            required
            minLength={3}
            maxLength={300}
            onChange={(event) => setReason(event.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="secondary"
              disabled={!online || waive.isPending || reason.trim().length < 3}
            >
              {t("pos.fees.confirmWaive")}
            </Button>
            <Button variant="ghost" onClick={() => setWaiving(false)}>
              {t("admin.cancel")}
            </Button>
          </div>
        </form>
      )}
      {(charge.isError || waive.isError) && (
        <p role="alert" className="text-danger-fg">
          {t("pos.fees.error")}
        </p>
      )}
    </div>
  );
}
