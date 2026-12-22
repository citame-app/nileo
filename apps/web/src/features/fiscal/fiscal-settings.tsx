import { fiscalInvoicesKey, fiscalSettingsKey } from "@sob/api-client";
import { type FiscalSettings, isSpanishTaxId, type UpdateFiscalSettings } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { generateBookingQr } from "../acquisition/qr";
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
        <CertificateImport />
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

function CertificateImport() {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<"ok" | "failed" | null>(null);
  const endpoint = "/api/admin/fiscal/certificate";
  const [qr, setQr] = useState<string>();
  const [ticket, setTicket] = useState<string>();
  const [expired, setExpired] = useState(false);
  const [desktop, setDesktop] = useState(false);
  useEffect(() => {
    setDesktop(
      !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) &&
        !(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) &&
        /Linux|Mac|Windows/i.test(navigator.userAgent),
    );
  }, []);
  useEffect(() => {
    if (!qr) return;
    const timeout = window.setTimeout(() => {
      setQr(undefined);
      setExpired(true);
    }, 300000);
    return () => window.clearTimeout(timeout);
  }, [qr]);
  const info = useQuery({
    queryKey: ["fiscal-certificate"],
    refetchInterval: 30000,
    retry: false,
    queryFn: async () => {
      const response = await fetch(endpoint, { cache: "no-store" });
      if (!response.ok) throw Error();
      return (await response.json()) as {
        current: { expires: string; fingerprint: string } | null;
        external: boolean;
      };
    },
  });
  const transfer = useCallback(async () => {
    setBusy(true);
    setExpired(false);
    setResult(null);
    try {
      const response = await fetch(endpoint + "/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if (ticket) {
        if (data.fingerprint !== (info.data?.current?.fingerprint ?? null)) throw Error();
        setTicket(undefined);
      } else {
        const url = new URL("/certificate-transfer.html", window.location.origin);
        url.hash = "certificate=" + data.ticket;
        setQr(await generateBookingQr(url.href));
      }
    } catch {
      setExpired(true);
    } finally {
      setBusy(false);
    }
  }, [ticket, info.data]);
  useEffect(() => {
    if (!info.data || info.data.external) return;
    const action = window.sessionStorage.getItem("nileo.fiscal.transfer");
    if (!action) return;
    window.sessionStorage.removeItem("nileo.fiscal.transfer");
    if (action === "transfer") void transfer();
    else if (/^certificate=[A-Za-z0-9_-]{43}$/.test(action)) setTicket(action.slice(12));
    document.getElementById("cert-heading")?.scrollIntoView?.();
  }, [info.data, transfer]);
  if (!info.data) return null;
  const { current, external } = info.data;
  return (
    <section className="space-y-3" aria-labelledby="cert-heading">
      <h3 id="cert-heading" className="text-heading">
        {t("fiscal.cert")}
      </h3>
      <p className="text-sm text-muted">{t("fiscal.certHint")}</p>
      {external && <p className="text-sm">{t("fiscal.certExternal")}</p>}
      {current && (
        <p className="text-sm">
          {t("fiscal.expires")} {new Date(current.expires).toLocaleDateString()} ·{" "}
          <code>{current.fingerprint.slice(-17)}</code>
        </p>
      )}
      {!external && (
        <div className="space-y-2">
          {ticket ? (
            <>
              <p>{t("fiscal.transferAccept")}</p>
              <Button type="button" disabled={busy || expired} onClick={transfer}>
                {t("fiscal.continue")}
              </Button>
            </>
          ) : (
            <div className="flex flex-wrap gap-3">
              {desktop && (
                <a className="text-sm underline" href="nileo://certificate">
                  {t("fiscal.desktop")}
                </a>
              )}
              <Button
                type="button"
                disabled={busy}
                onClick={() => (qr ? setQr(undefined) : void transfer())}
              >
                {t(qr ? "fiscal.hideQr" : "fiscal.showQr")}
              </Button>
            </div>
          )}
          {qr && (
            <>
              <img src={qr} width={240} height={240} alt={t("fiscal.showQr")} />
              <p className="text-sm">{t("fiscal.qrHint")}</p>
            </>
          )}
          {expired && <p role="alert">{t("fiscal.expiredQr")}</p>}
        </div>
      )}
      {!external && !ticket && !qr && (
        <form
          className="space-y-3"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const file = (form.elements.namedItem("certificate") as HTMLInputElement).files?.[0];
            const password = form.elements.namedItem("password") as HTMLInputElement;
            setResult(null);
            setBusy(true);
            try {
              if (
                !(file instanceof File) ||
                !file.size ||
                file.size > 256 * 1024 ||
                !/[.](p12|pfx)$/i.test(file.name)
              )
                throw Error();
              if (current && !window.confirm(t("fiscal.certConfirm"))) return;
              const bytes = new Uint8Array(await file.arrayBuffer());
              const bundle = btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
              const response = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  bundle,
                  password: password.value,
                  expected: current?.fingerprint ?? null,
                }),
              });
              if (!response.ok) throw Error();
              form.reset();
              setResult("ok");
              await info.refetch();
            } catch {
              setResult("failed");
            } finally {
              password.value = "";
              setBusy(false);
            }
          }}
        >
          <input
            className="block w-full text-sm"
            required
            type="file"
            name="certificate"
            aria-label={t("fiscal.cert")}
            accept=".p12,.pfx"
          />
          <TextField
            name="password"
            type="password"
            autoComplete="new-password"
            label={t("fiscal.certPassword")}
          />
          <Button type="submit" disabled={busy}>
            {t(current ? "fiscal.certReplace" : "fiscal.certImport")}
          </Button>
          {result && (
            <p role="status" className="text-sm">
              {t(result === "ok" ? "fiscal.certOk" : "fiscal.certError")}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
