import { fiscalInvoicesKey, fiscalSettingsKey } from "@sob/api-client";
import { type FiscalSettings, isSpanishTaxId, type UpdateFiscalSettings } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { UnsavedGuard } from "~/features/admin/unsaved-guard";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

import { InvoiceRow } from "./checkout-invoices";

const toForm = (s: FiscalSettings): UpdateFiscalSettings => ({
  enabled: s.enabled,
  legalName: s.legalName,
  taxId: s.taxId,
  address: s.address,
  simplifiedSeries: s.simplifiedSeries,
  fullSeries: s.fullSeries,
  rectifyingSeries: s.rectifyingSeries,
  environment: s.environment,
});

/** Issuer details and series for fiscal invoices, plus the register of issued ones. */
export function FiscalSettingsPanel() {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: fiscalSettingsKey,
    queryFn: ({ signal }) => api().fiscal.settings(signal),
  });
  if (query.isPending) return <Skeleton className="h-64" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <div className="max-w-2xl space-y-8">
      <section aria-labelledby="fiscal-heading" className="space-y-4">
        <h2 id="fiscal-heading" className="text-heading">
          {t("fiscal.title")}
        </h2>
        <p className="text-sm text-muted">{t("fiscal.lead")}</p>
        {query.data.declarationVersion ? (
          <a className="text-sm underline" download href="/api/admin/fiscal/declaration">
            {t("fiscal.declaration")} · {query.data.declarationVersion}
          </a>
        ) : (
          <p className="text-sm text-muted">{t("fiscal.noDeclaration")}</p>
        )}
        <SettingsForm key={query.dataUpdatedAt} settings={query.data} />
      </section>
      {query.data.invoicesIssued > 0 && <InvoiceRegister />}
    </div>
  );
}

function SettingsForm({ settings }: { settings: FiscalSettings }) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const initial = toForm(settings);
  const [form, setForm] = useState(initial);
  const set = <K extends keyof UpdateFiscalSettings>(key: K, value: UpdateFiscalSettings[K]) =>
    setForm((current) => ({ ...current, [key]: value }));
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const locked = settings.invoicesIssued > 0;
  const taxId = form.taxId.toUpperCase().replace(/[\s.-]/g, "");
  const taxIdError = taxId.length > 0 && !isSpanishTaxId(taxId);
  const save = useMutation({
    mutationFn: () => api().fiscal.saveSettings({ ...form, taxId }),
    onSuccess: (data) => {
      client.setQueryData(fiscalSettingsKey, data);
      toast.success(t("fiscal.saved"));
    },
  });
  const readOnly = !settings.canManage;
  const ready =
    !form.enabled || (form.legalName.trim() && form.address.trim() && isSpanishTaxId(taxId));
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) save.mutate();
      }}
    >
      <UnsavedGuard dirty={dirty && !save.isPending} />
      {readOnly && <p className="text-sm text-muted">{t("fiscal.readOnly")}</p>}
      <fieldset disabled={readOnly} className="space-y-4">
        <label className="flex min-h-11 items-start gap-3">
          <Checkbox
            role="switch"
            {...{ switch: "" }}
            checked={form.enabled}
            aria-checked={form.enabled}
            onChange={(event) => set("enabled", event.currentTarget.checked)}
            aria-describedby="fiscal-enabled-hint"
            className="mt-1 size-5 shrink-0 accent-accent"
          />
          <span>
            <span className="block font-medium">{t("fiscal.enabled")}</span>
            <span id="fiscal-enabled-hint" className="block text-sm text-muted">
              {t("fiscal.enabledHint")}
            </span>
          </span>
        </label>
        <TextField
          label={t("fiscal.legalName")}
          value={form.legalName}
          maxLength={120}
          autoComplete="organization"
          onChange={(event) => set("legalName", event.target.value)}
        />
        <TextField
          label={t("fiscal.taxId")}
          value={form.taxId}
          maxLength={20}
          spellCheck={false}
          readOnly={locked && Boolean(settings.taxId)}
          hint={locked && settings.taxId ? t("fiscal.taxIdLocked") : undefined}
          error={taxIdError ? t("fiscal.invalidTaxId") : undefined}
          onChange={(event) => set("taxId", event.target.value)}
        />
        <TextField
          label={t("fiscal.address")}
          value={form.address}
          maxLength={300}
          autoComplete="street-address"
          onChange={(event) => set("address", event.target.value)}
        />
        <fieldset className="grid gap-3 sm:grid-cols-3">
          <legend className="mb-1.5 text-sm font-medium">{t("fiscal.series")}</legend>
          {(["simplifiedSeries", "fullSeries", "rectifyingSeries"] as const).map((key) => (
            <TextField
              key={key}
              label={t(`fiscal.${key}`)}
              value={form[key]}
              maxLength={6}
              spellCheck={false}
              onChange={(event) => set(key, event.target.value.toUpperCase())}
            />
          ))}
          <p className="text-sm text-muted sm:col-span-3">{t("fiscal.seriesHint")}</p>
        </fieldset>
        <SelectField
          label={t("fiscal.environment")}
          value={form.environment}
          options={(["test", "production"] as const).map((value) => ({
            value,
            label: t(`fiscal.environment.${value}`),
          }))}
          onChange={(event) => set("environment", event as UpdateFiscalSettings["environment"])}
        />
      </fieldset>
      <p role="note" className="rounded-xl border border-line bg-surface p-3 text-sm text-muted">
        {settings.localSigning ? t("fiscal.signed") : t(`fiscal.mode.${settings.submission}`)}{" "}
        {t("fiscal.submission")}
      </p>
      {save.isError && <ErrorState error={save.error} />}
      {!readOnly && (
        <Button type="submit" disabled={!online || !dirty || !ready || save.isPending}>
          {t("fiscal.save")}
        </Button>
      )}
    </form>
  );
}

function InvoiceRegister() {
  const { t } = useI18n();
  const [page, setPage] = useState(1);
  const query = useQuery({
    queryKey: fiscalInvoicesKey(page),
    queryFn: ({ signal }) => api().fiscal.invoices(page, signal),
    placeholderData: (previous) => previous,
  });
  if (query.isPending) return <Skeleton className="h-48" />;
  // Without financial reports access the register is simply not shown.
  if (query.isError) return null;
  const data = query.data;
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <section aria-labelledby="fiscal-register" className="space-y-3">
      <h2 id="fiscal-register" className="text-heading">
        {t("fiscal.register")}
      </h2>
      <p
        role="status"
        className={data.chainValid ? "text-sm text-muted" : "text-sm text-danger-fg"}
      >
        {data.chainValid ? t("fiscal.chainValid") : t("fiscal.chainBroken")}
      </p>
      <p className="text-sm text-muted">{t("fiscal.issued", { count: data.total })}</p>
      {data.invoices.length === 0 ? (
        <p className="text-muted">{t("fiscal.registerEmpty")}</p>
      ) : (
        <ul className="space-y-2">
          {data.invoices.map((invoice) => (
            <InvoiceRow exportsEnabled key={invoice.id} invoice={invoice} />
          ))}
        </ul>
      )}
      {pages > 1 && (
        <nav className="flex items-center gap-3" aria-label={t("fiscal.register")}>
          <Button variant="ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            {t("fiscal.previous")}
          </Button>
          <span className="text-sm text-muted">{t("fiscal.pageOf", { page, pages })}</span>
          <Button variant="ghost" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            {t("fiscal.next")}
          </Button>
        </nav>
      )}
    </section>
  );
}
