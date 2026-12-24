import { checkoutInvoicesKey } from "@sob/api-client";
import { type FiscalInvoice, isSpanishTaxId } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { invoiceQr, printInvoice } from "./invoice-print";

/** The invoices of one settled receipt: issued on first view if the background pass has not yet. */
export function CheckoutInvoices({
  checkoutId,
  mode,
  refundsKey,
  footer = null,
}: {
  checkoutId: string;
  /** Salon receipt footer printed under each invoice. */
  footer?: string | null;
  mode: "admin" | "client";
  /** Changes when refunds settle, so their corrective invoices show up. */
  refundsKey: string;
}) {
  const { t } = useI18n();
  const [issuing, setIssuing] = useState(false);
  const query = useQuery({
    queryKey: [...checkoutInvoicesKey(mode, checkoutId), refundsKey],
    queryFn: ({ signal }) => api().fiscal.checkout(mode, checkoutId, signal),
  });
  if (query.isPending) return <Skeleton className="h-16" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const data = query.data;
  if (!data.enabled || (!data.invoices.length && !data.canIssueFull && !data.pending)) return null;
  return (
    <section aria-labelledby={`invoices-${checkoutId}`} className="space-y-3">
      <h3 id={`invoices-${checkoutId}`} className="font-medium">
        {t("fiscal.title")}
      </h3>
      {data.pending && (
        <p role="status" className="text-sm text-warning-fg">
          {t("fiscal.pending")}
        </p>
      )}
      <ul className="space-y-2 empty:hidden">
        {data.invoices.map((invoice) => (
          <InvoiceRow key={invoice.id} invoice={invoice} footer={footer} />
        ))}
      </ul>
      {data.canIssueFull &&
        mode === "admin" &&
        (issuing ? (
          <FullInvoiceForm checkoutId={checkoutId} onDone={() => setIssuing(false)} />
        ) : (
          <Button variant="secondary" onClick={() => setIssuing(true)}>
            {t("fiscal.full")}
          </Button>
        ))}
    </section>
  );
}

export function InvoiceRow({
  invoice,
  footer = null,
  exportsEnabled = false,
}: {
  exportsEnabled?: boolean;
  invoice: FiscalInvoice;
  footer?: string | null;
}) {
  const { t, locale } = useI18n();
  const qr = useQuery({
    queryKey: ["fiscal", "qr", invoice.qrUrl],
    queryFn: () => invoiceQr(invoice.qrUrl),
    staleTime: Number.POSITIVE_INFINITY,
  });
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-3">
      <div className="size-20 shrink-0 bg-white">
        {qr.data && (
          <img
            src={qr.data}
            alt={t("fiscal.qr", { number: invoice.number })}
            width={80}
            height={80}
          />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {t(`fiscal.kind.${invoice.kind}`)} {invoice.number}
        </p>
        <p className="text-sm text-muted">
          {formatMoney(invoice.totalCents, "EUR", locale)}
          {invoice.recipient && ` · ${invoice.recipient.name} (${invoice.recipient.taxId})`}
        </p>
        <p className="text-sm text-muted">
          {invoice.qrUrl.startsWith("https://prewww2.aeat.es/") && <>{t("fiscal.testQr")} · </>}
          {t(`fiscal.status.${invoice.aeatStatus}`)}
        </p>
        {invoice.corrects && (
          <p className="text-sm text-muted">
            {t(invoice.kind === "F3" ? "fiscal.replaces" : "fiscal.corrects", {
              number: invoice.corrects,
            })}
          </p>
        )}
        {invoice.replacedBy && (
          <p className="text-sm text-muted">
            {t("fiscal.replacedBy", { number: invoice.replacedBy })}
          </p>
        )}
      </div>
      {exportsEnabled && (
        <div className="flex flex-wrap gap-3 text-sm">
          {invoice.recipient && invoice.aeatStatus !== "cancelled" && (
            <a download className="underline" href={`/api/admin/fiscal/invoices/${invoice.id}/ubl`}>
              UBL
            </a>
          )}
          <a
            download
            className="underline"
            href={`/api/admin/fiscal/invoices/${invoice.id}/record`}
          >
            {t("fiscal.exportRecord")}
          </a>
        </div>
      )}
      <Button variant="ghost" onClick={() => void printInvoice(invoice, locale, t, footer)}>
        {t("fiscal.print")}
      </Button>
    </li>
  );
}

function FullInvoiceForm({ checkoutId, onDone }: { checkoutId: string; onDone: () => void }) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [taxId, setTaxId] = useState("");
  const [address, setAddress] = useState("");
  const normalized = taxId.toUpperCase().replace(/[\s.-]/g, "");
  const taxIdError = normalized.length >= 9 && !isSpanishTaxId(normalized);
  const issue = useMutation({
    mutationFn: () =>
      api().fiscal.issueFull(checkoutId, {
        name: name.trim(),
        taxId: normalized,
        address: address.trim(),
      }),
    onSuccess: (data) => {
      void client.invalidateQueries({ queryKey: checkoutInvoicesKey("admin", checkoutId) });
      void client.invalidateQueries({ queryKey: ["admin", "fiscal", "invoices"] });
      const issued = data.invoices.at(-1);
      if (issued) toast.success(t("fiscal.fullDone", { number: issued.number }));
      onDone();
    },
  });
  const ready = name.trim() && address.trim() && isSpanishTaxId(normalized);
  return (
    <form
      className="space-y-3 rounded-xl border border-line p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) issue.mutate();
      }}
    >
      <p className="text-sm text-muted">{t("fiscal.fullHelp")}</p>
      <TextField
        label={t("fiscal.fullName")}
        value={name}
        maxLength={120}
        autoComplete="organization"
        onChange={(event) => setName(event.target.value)}
      />
      <TextField
        label={t("fiscal.fullTaxId")}
        value={taxId}
        maxLength={20}
        autoComplete="off"
        spellCheck={false}
        error={taxIdError ? t("fiscal.invalidTaxId") : undefined}
        onChange={(event) => setTaxId(event.target.value)}
      />
      <TextField
        label={t("fiscal.fullAddress")}
        value={address}
        maxLength={300}
        autoComplete="street-address"
        onChange={(event) => setAddress(event.target.value)}
      />
      {issue.isError && <ErrorState error={issue.error} />}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!online || !ready || issue.isPending}>
          {t("fiscal.fullIssue")}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          {t("fiscal.fullCancel")}
        </Button>
      </div>
    </form>
  );
}
