import { stockLotsKey } from "@sob/api-client";
import type { StockLot } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { unitName } from "./product-insights";

const DAY = 86_400_000;
const daysUntil = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** Lots with units left, soonest expiry first, with a write-off for expired or damaged ones. */
export function InventoryExpiry({ canWrite }: { canWrite: boolean }) {
  const { t, locale } = useI18n();
  const [expiring, setExpiring] = useState(true);
  const [discarding, setDiscarding] = useState<string>();
  const query = useQuery({
    queryKey: [...stockLotsKey, expiring],
    queryFn: ({ signal }) => api().inventory.lots({ expiring }, signal),
  });
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${value}T00:00:00Z`),
    );
  const status = (lot: StockLot, today: string) => {
    if (!lot.expiresOn) return t("inventory.expiry.noDate");
    const days = daysUntil(today, lot.expiresOn);
    if (days < 0) return t("inventory.expiry.expired", { date: date(lot.expiresOn) });
    if (days === 0) return t("inventory.expiry.today");
    return t("inventory.expiry.inDays", { count: days, date: date(lot.expiresOn) });
  };
  return (
    <section aria-labelledby="stock-expiry" className="space-y-5">
      <h2 id="stock-expiry" className="text-heading">
        {t("inventory.expiry.title")}
      </h2>
      <p className="max-w-prose text-sm text-muted">{t("inventory.expiry.lead")}</p>
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox checked={expiring} onChange={(event) => setExpiring(event.target.checked)} />
        <span>{t("inventory.expiry.onlySoon")}</span>
      </label>
      {query.isPending ? (
        <Skeleton className="h-40" />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.lots.length === 0 ? (
        <p className="text-muted">
          {t(expiring ? "inventory.expiry.noneSoon" : "inventory.expiry.none")}
        </p>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {query.data.lots.map((lot) => {
            const expired =
              lot.expiresOn !== null && daysUntil(query.data.today, lot.expiresOn) < 0;
            return (
              <li key={lot.id} className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-medium">
                      {lot.productName}
                      {lot.code && (
                        <span className="text-muted">
                          {" "}
                          · {t("inventory.expiry.lot", { code: lot.code })}
                        </span>
                      )}
                    </p>
                    <p className={expired ? "text-sm text-danger-fg" : "text-sm text-muted"}>
                      {status(lot, query.data.today)} ·{" "}
                      {t("inventory.expiry.left", {
                        quantity: lot.quantity,
                        received: lot.receivedQuantity,
                        unit: unitName(t, lot.unitLabel),
                      })}
                    </p>
                  </div>
                  {canWrite && query.data.canManage && discarding !== lot.id && (
                    <Button variant="ghost" onClick={() => setDiscarding(lot.id)}>
                      {t("inventory.expiry.discard")}
                    </Button>
                  )}
                </div>
                {discarding === lot.id && (
                  <DiscardForm
                    lot={lot}
                    expired={expired}
                    onClose={() => setDiscarding(undefined)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function DiscardForm({
  lot,
  expired,
  onClose,
}: {
  lot: StockLot;
  expired: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const [quantity, setQuantity] = useState(String(lot.quantity));
  const [reason, setReason] = useState(
    expired ? t("inventory.expiry.reasonExpired") : t("inventory.expiry.reasonOther"),
  );
  const [key] = useState(() => crypto.randomUUID());
  const amount = /^\d{1,9}$/.test(quantity.trim()) ? Number(quantity) : 0;
  const valid = amount >= 1 && amount <= lot.quantity && reason.trim().length >= 3;
  const save = useMutation({
    mutationFn: () =>
      api().inventory.discardLot(lot.id, {
        quantity: amount,
        reason: reason.trim(),
        idempotencyKey: key,
      }),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: stockLotsKey }),
        client.invalidateQueries({ queryKey: ["inventory"] }),
      ]);
      toast.success(t("inventory.expiry.discarded"));
      onClose();
    },
  });
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) save.mutate();
      }}
    >
      <TextField
        className="w-32"
        label={t("inventory.quantity")}
        inputMode="numeric"
        value={quantity}
        disabled={save.isPending}
        onChange={(event) => setQuantity(event.target.value)}
      />
      <TextField
        className="min-w-60 flex-1"
        label={t("inventory.reason")}
        value={reason}
        maxLength={300}
        disabled={save.isPending}
        onChange={(event) => setReason(event.target.value)}
      />
      <Button type="submit" loading={save.isPending} disabled={!online || !valid || save.isPending}>
        {t("inventory.expiry.confirm")}
      </Button>
      <Button variant="ghost" disabled={save.isPending} onClick={onClose}>
        {t("admin.cancel")}
      </Button>
      {save.isError && <ErrorState error={save.error} />}
    </form>
  );
}
