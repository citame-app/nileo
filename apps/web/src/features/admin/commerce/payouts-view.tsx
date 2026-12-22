import type { ProviderPayout, SettlementReconciliation } from "@sob/contracts";
import { SETTLEMENT_CSV_MAX } from "@sob/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { CreditCardIcon } from "~/components/ui/icons";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";

const STATUSES = ["paid", "pending", "in_transit", "canceled", "failed"] as const;
const TYPES = [
  "charge",
  "payment",
  "refund",
  "payment_refund",
  "payout",
  "stripe_fee",
  "adjustment",
] as const;
type T = ReturnType<typeof useI18n>["t"];
const statusLabel = (t: T, status: string) => {
  const known = STATUSES.find((value) => value === status);
  return known ? t(`payouts.status.${known}`) : status;
};
const typeLabel = (t: T, type: string) => {
  const known = TYPES.find((value) => value === type);
  return known ? t(`payouts.type.${known}`) : type;
};

/**
 * Payouts of the online payment provider. Stripe lists its transfers to the bank and what each
 * settles, matched to Nileo receipts. Redsys and Addon Payments settle through the bank: the
 * salon imports the settlement file and Nileo matches each operation by order number.
 */
export function PayoutsView() {
  const { t, locale } = useI18n();
  const [after, setAfter] = useState<string>();
  const query = useQuery({
    queryKey: ["commerce", "payouts", after],
    queryFn: () => api().commerce.payouts(after),
  });
  const money = (cents: number, currency = "EUR") => formatMoney(cents, currency, locale);
  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-heading">{t("payouts.title")}</h2>
        <p className="text-sm text-muted">{t("payouts.lead")}</p>
      </header>
      {query.isPending && <Skeleton className="h-40" />}
      {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.data?.mode === "none" && <EmptyState title={t("payouts.none")} />}
      {query.data?.mode === "provider" && (
        <section aria-labelledby="payouts-list" className="space-y-4">
          {query.data.balance && (
            <dl className="flex flex-wrap gap-x-8 gap-y-3 rounded-xl border border-line bg-surface p-4">
              <div>
                <dt className="text-sm text-muted">{t("payouts.available")}</dt>
                <dd className="font-display text-xl">{money(query.data.balance.availableCents)}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted">{t("payouts.pending")}</dt>
                <dd className="font-display text-xl">{money(query.data.balance.pendingCents)}</dd>
              </div>
            </dl>
          )}
          <h3 id="payouts-list" className="font-semibold">
            {t("payouts.list")}
          </h3>
          {query.data.payouts.length === 0 && (
            <EmptyState
              icon={<CreditCardIcon width={24} height={24} />}
              title={t("payouts.empty")}
            />
          )}
          <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
            {query.data.payouts.map((payout) => (
              <PayoutRow key={payout.id} payout={payout} />
            ))}
          </ul>
          <div className="flex gap-3">
            {after && (
              <Button variant="ghost" onClick={() => setAfter(undefined)}>
                {t("payouts.first")}
              </Button>
            )}
            {query.data.nextCursor && (
              <Button
                variant="secondary"
                onClick={() => setAfter(query.data?.nextCursor ?? undefined)}
              >
                {t("payouts.more")}
              </Button>
            )}
          </div>
        </section>
      )}
      {query.data?.mode === "manual" && (
        <p className="rounded-xl border border-line bg-surface p-4">
          {t("payouts.manual", {
            provider: t(
              query.data.provider === "addon"
                ? "payouts.provider.addon"
                : "payouts.provider.redsys",
            ),
          })}
        </p>
      )}
      {query.data && query.data.mode !== "none" && <SettlementImport />}
    </div>
  );
}

function PayoutRow({ payout }: { payout: ProviderPayout }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const details = useQuery({
    queryKey: ["commerce", "payouts", "transactions", payout.id],
    queryFn: () => api().commerce.payoutTransactions(payout.id),
    enabled: open,
  });
  const money = (cents: number) => formatMoney(cents, payout.currency, locale);
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(new Date(value));
  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-medium tabular-nums">{money(payout.amountCents)}</p>
          <p className="text-sm text-muted">
            {payout.arrivalDate
              ? t("payouts.arrival", { date: date(payout.arrivalDate) })
              : date(payout.createdAt)}{" "}
            · {statusLabel(t, payout.status)}
          </p>
        </div>
        <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {t(open ? "payouts.hide" : "payouts.details")}
        </Button>
      </div>
      {open && details.isPending && <Skeleton className="h-16" />}
      {open && details.isError && (
        <ErrorState error={details.error} onRetry={() => void details.refetch()} />
      )}
      {open && details.data && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-muted">
              <th className="py-1 font-normal">{t("payouts.movement")}</th>
              <th className="py-1 text-right font-normal">{t("payouts.gross")}</th>
              <th className="py-1 text-right font-normal">{t("payouts.fee")}</th>
              <th className="py-1 text-right font-normal">{t("payouts.net")}</th>
            </tr>
          </thead>
          <tbody>
            {details.data.transactions.map((row) => (
              <tr key={row.id} className="border-t border-line">
                <td className="py-1">
                  {typeLabel(t, row.type)}
                  {row.order && <span className="text-muted"> · {row.order}</span>}
                  {row.type === "charge" && !row.paymentId && (
                    <span className="text-warning-fg"> · {t("payouts.unmatched")}</span>
                  )}
                </td>
                <td className="py-1 text-right tabular-nums">{money(row.amountCents)}</td>
                <td className="py-1 text-right tabular-nums">{money(-row.feeCents)}</td>
                <td className="py-1 text-right tabular-nums">{money(row.netCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

function SettlementImport() {
  const { t, locale } = useI18n();
  const online = useOnline();
  const [error, setError] = useState<string>();
  const reconcile = useMutation({
    mutationFn: (csv: string) => api().commerce.reconcileSettlement(csv),
  });
  const money = (cents: number | null) =>
    cents === null ? "—" : formatMoney(cents, "EUR", locale);
  const result: SettlementReconciliation | undefined = reconcile.data;
  return (
    <section aria-labelledby="payouts-import" className="space-y-3">
      <h3 id="payouts-import" className="font-semibold">
        {t("payouts.import")}
      </h3>
      <p className="text-sm text-muted">{t("payouts.importHint")}</p>
      <input
        type="file"
        accept=".csv,text/csv,text/plain"
        disabled={!online || reconcile.isPending}
        aria-label={t("payouts.import")}
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          setError(undefined);
          if (!file) return;
          if (file.size > SETTLEMENT_CSV_MAX) {
            setError(t("payouts.tooLarge"));
            return;
          }
          // Spanish bank exports are often Windows-1252; fall back when UTF-8 shows mojibake.
          const bytes = await file.arrayBuffer();
          let text = new TextDecoder("utf-8").decode(bytes);
          if (text.includes("�")) text = new TextDecoder("windows-1252").decode(bytes);
          reconcile.mutate(text);
        }}
      />
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      {reconcile.isPending && <Skeleton className="h-16" />}
      {reconcile.isError && <ErrorState error={reconcile.error} />}
      {result && (
        <div className="space-y-3">
          <p className="font-medium">
            {t("payouts.summary", {
              matched: result.matched,
              mismatched: result.mismatched,
              notFound: result.notFound,
              total: money(result.totalCents),
            })}
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted">
                <th className="py-1 font-normal">{t("payouts.order")}</th>
                <th className="py-1 font-normal">{t("payouts.date")}</th>
                <th className="py-1 text-right font-normal">{t("payouts.fileAmount")}</th>
                <th className="py-1 text-right font-normal">{t("payouts.citameAmount")}</th>
                <th className="py-1 font-normal">{t("payouts.result")}</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={`${row.line}-${row.order}`} className="border-t border-line">
                  <td className="py-1">{row.order}</td>
                  <td className="py-1">{row.date ?? "—"}</td>
                  <td className="py-1 text-right tabular-nums">{money(row.amountCents)}</td>
                  <td className="py-1 text-right tabular-nums">{money(row.paymentAmountCents)}</td>
                  <td
                    className={
                      row.status === "matched" ? "py-1" : "py-1 font-medium text-warning-fg"
                    }
                  >
                    {t(`payouts.row.${row.status}`)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {result.missing.length > 0 && (
            <details>
              <summary className="cursor-pointer py-2 font-medium">
                {t(result.missingTruncated ? "payouts.missingTruncated" : "payouts.missing", {
                  count: result.missing.length,
                })}
              </summary>
              <ul className="divide-y divide-line">
                {result.missing.map((payment) => (
                  <li key={payment.paymentId} className="flex justify-between gap-3 py-2">
                    <span>{payment.order}</span>
                    <span className="tabular-nums">{money(payment.amountCents)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
