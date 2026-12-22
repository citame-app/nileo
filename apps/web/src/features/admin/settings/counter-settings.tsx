import type { CounterMethodKind, CounterPaymentMethod } from "@sob/contracts";
import { RECEIPT_FOOTER_MAX } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { adminSettingsQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { paymentMethodName } from "../commerce/payment-method";
import { PaymentHooks, TerminalConnection } from "./payment-hooks";

const methodsKey = ["commerce", "counter-methods"] as const;

interface CounterDraft {
  tipsEnabled: boolean;
  receiptFooter: string;
  maxOpenCashDrawers: string;
  cashDrawerPerStaff: boolean;
}

/** Tips switch, receipt footer and the counter payment methods of the salon. */
export function CounterSettings() {
  return (
    <div className="max-w-2xl space-y-10">
      <TipsAndFooter />
      <CounterMethods />
      <PaymentHooks />
    </div>
  );
}

function TipsAndFooter() {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const query = useQuery(adminSettingsQuery);
  const [draft, setDraft] = useState<CounterDraft | null>(null);
  const save = useMutation({
    mutationFn: (changes: CounterDraft) =>
      api().admin.settings.update({
        tipsEnabled: changes.tipsEnabled,
        receiptFooter: changes.receiptFooter,
        maxOpenCashDrawers: Number(changes.maxOpenCashDrawers),
        cashDrawerPerStaff: changes.cashDrawerPerStaff,
      }),
    onSuccess: (result) => {
      client.setQueryData(adminSettingsQuery.queryKey, result);
      void client.invalidateQueries({ queryKey: ["commerce"] });
      setDraft(null);
      toast.success(t("settings.counter.saved"));
    },
  });
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const value: CounterDraft = draft ?? {
    tipsEnabled: query.data.tipsEnabled ?? true,
    receiptFooter: query.data.receiptFooter ?? "",
    maxOpenCashDrawers: String(query.data.maxOpenCashDrawers ?? 1),
    cashDrawerPerStaff: query.data.cashDrawerPerStaff ?? false,
  };
  return (
    <form
      aria-labelledby="counter-settings"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(value);
      }}
    >
      <h2 id="counter-settings" className="text-heading">
        {t("settings.counter.title")}
      </h2>
      <label className="flex min-h-11 items-start gap-3">
        <Checkbox
          role="switch"
          {...{ switch: "" }}
          checked={value.tipsEnabled}
          aria-checked={value.tipsEnabled}
          onChange={(event) => setDraft({ ...value, tipsEnabled: event.currentTarget.checked })}
          aria-describedby="counter-tips-hint"
          className="mt-1 size-5 shrink-0 accent-accent"
        />
        <span>
          <span className="block font-medium">{t("settings.counter.tips")}</span>
          <span id="counter-tips-hint" className="block text-sm text-muted">
            {t("settings.counter.tipsHelp")}
          </span>
        </span>
      </label>
      <TextAreaField
        label={t("settings.counter.footer")}
        hint={t("settings.counter.footerHelp")}
        maxLength={RECEIPT_FOOTER_MAX}
        value={value.receiptFooter}
        onChange={(event) => setDraft({ ...value, receiptFooter: event.currentTarget.value })}
      />
      <h3 className="font-semibold">{t("settings.counter.drawers")}</h3>
      <SelectField
        label={t("settings.counter.maxDrawers")}
        hint={t("settings.counter.maxDrawersHelp")}
        value={value.maxOpenCashDrawers}
        onChange={(next) => setDraft({ ...value, maxOpenCashDrawers: next })}
        options={Array.from({ length: 20 }, (_, index) => ({
          value: String(index + 1),
          label: String(index + 1),
        }))}
      />
      <label className="flex min-h-11 items-start gap-3">
        <Checkbox
          role="switch"
          {...{ switch: "" }}
          checked={value.cashDrawerPerStaff}
          aria-checked={value.cashDrawerPerStaff}
          onChange={(event) =>
            setDraft({ ...value, cashDrawerPerStaff: event.currentTarget.checked })
          }
          aria-describedby="counter-drawer-staff-hint"
          className="mt-1 size-5 shrink-0 accent-accent"
        />
        <span>
          <span className="block font-medium">{t("settings.counter.drawerPerStaff")}</span>
          <span id="counter-drawer-staff-hint" className="block text-sm text-muted">
            {t("settings.counter.drawerPerStaffHelp")}
          </span>
        </span>
      </label>
      {save.isError && <ErrorState error={save.error} />}
      <Button type="submit" loading={save.isPending} disabled={!online || !draft}>
        {t("settings.counter.saveSettings")}
      </Button>
    </form>
  );
}

function CounterMethods() {
  const { t } = useI18n();
  const online = useOnline();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: methodsKey,
    queryFn: () => api().commerce.counterMethods(),
  });
  const [name, setName] = useState("");
  const [kind, setKind] = useState<CounterMethodKind>("other");
  const refresh = () => {
    void client.invalidateQueries({ queryKey: methodsKey });
    void client.invalidateQueries({ queryKey: ["commerce", "admin", "capabilities"] });
  };
  const create = useMutation({
    mutationFn: () => api().commerce.createCounterMethod({ name: name.trim(), kind }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });
  if (query.isPending) return <Skeleton className="h-40" />;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return (
    <section aria-labelledby="counter-methods" className="space-y-4">
      <h2 id="counter-methods" className="text-heading">
        {t("settings.counter.methods")}
      </h2>
      <p className="text-sm text-muted">{t("settings.counter.methodsHelp")}</p>
      <ul className="divide-y divide-border">
        {query.data.methods.map((method) => (
          <MethodRow key={method.id} method={method} onChanged={refresh} />
        ))}
      </ul>
      <form
        className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) create.mutate();
        }}
      >
        <TextField
          label={t("settings.counter.name")}
          value={name}
          maxLength={60}
          required
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <SelectField
          label={t("settings.counter.kind")}
          value={kind}
          onChange={(value) => setKind(value as CounterMethodKind)}
          options={(["cash", "card", "other"] as const).map((value) => ({
            value,
            label: t(`settings.counter.kind.${value}`),
          }))}
        />
        <Button type="submit" loading={create.isPending} disabled={!online || !name.trim()}>
          {t("settings.counter.add")}
        </Button>
      </form>
      {create.isError && <ErrorState error={create.error} />}
    </section>
  );
}

function MethodRow({ method, onChanged }: { method: CounterPaymentMethod; onChanged: () => void }) {
  const { t } = useI18n();
  const online = useOnline();
  const fallback = method.builtin ? paymentMethodName(t, method.builtin) : "";
  const [name, setName] = useState(method.name ?? fallback);
  const update = useMutation({
    mutationFn: (changes: { name?: string | null; enabled?: boolean }) =>
      api().commerce.updateCounterMethod(method.id, changes),
    onSuccess: onChanged,
  });
  const trimmed = name.trim();
  const nextName = method.builtin && (!trimmed || trimmed === fallback) ? null : trimmed;
  const renamed = nextName !== (method.name ?? null) && (nextName !== "" || method.builtin);
  return (
    <li className="space-y-2 py-3">
      <form
        className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          if (renamed) update.mutate({ name: nextName });
        }}
      >
        <TextField
          label={`${t("settings.counter.name")} · ${t(`settings.counter.kind.${method.kind}`)}`}
          value={name}
          maxLength={60}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <Button
          type="submit"
          variant="secondary"
          loading={update.isPending}
          disabled={!online || !renamed}
        >
          {t("settings.counter.rename")}
        </Button>
      </form>
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox
          role="switch"
          {...{ switch: "" }}
          checked={method.enabled}
          aria-checked={method.enabled}
          aria-label={`${t("settings.counter.enabled")}: ${method.name ?? fallback}`}
          disabled={!online || update.isPending}
          onChange={(event) => update.mutate({ enabled: event.currentTarget.checked })}
          className="size-5 shrink-0 accent-accent"
        />
        <span>{t("settings.counter.enabled")}</span>
      </label>
      {update.isError && <p className="text-sm text-danger-fg">{t("settings.counter.error")}</p>}
      {method.enabled && <TerminalConnection method={method} onChanged={onChanged} />}
    </li>
  );
}
