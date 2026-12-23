import { ApiError } from "@sob/api-client";
import {
  paymentGatewayCredentialsSchema,
  type PaymentGatewayCheck,
  type PaymentGatewaySettings,
  type PaymentGatewayUpdate,
  type PaymentProvider,
} from "@sob/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { PasswordField, TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

const queryKey = ["admin", "payment-gateways"] as const;
const names = { stripe: "Stripe", redsys: "Redsys", addon: "Addon Payments" };
type Gateway = PaymentGatewaySettings["providers"][number];

export function PaymentGateways() {
  const { t } = useI18n();
  const client = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api().admin.paymentGateways.get(signal),
  });
  const settings = query.data;
  const [open, setOpen] = useState<PaymentProvider | "disable" | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<
    "gateways.saved" | "gateways.failed" | "gateways.conflict" | null
  >(null);
  function select(next: typeof open) {
    setOpen(next);
    setMessage(null);
  }
  async function save(change: PaymentGatewayUpdate) {
    setPending(true);
    setMessage(null);
    try {
      const saved = await api().admin.paymentGateways.save(change);
      client.setQueryData<PaymentGatewaySettings>(queryKey, (current) =>
        current && current.revision > saved.revision ? current : saved,
      );
      void client.invalidateQueries({ queryKey: ["commerce"] });
      setOpen(null);
      setMessage("gateways.saved");
    } catch (error) {
      if (error instanceof ApiError && error.code === "version_conflict") {
        setOpen(null);
        setMessage("gateways.conflict");
        await query.refetch();
      } else {
        setMessage("gateways.failed");
      }
    } finally {
      setPending(false);
    }
  }
  return (
    <section
      aria-labelledby="gateways-title"
      className="space-y-3 rounded-xl border border-line bg-surface p-5"
    >
      <h3 id="gateways-title" className="font-semibold">
        {t("gateways.title")}
      </h3>
      <p className="text-sm text-muted">{t("gateways.lead")}</p>
      {settings ? (
        <>
          <div className="divide-y divide-line">
            {settings.providers.map((g) => {
              const active = settings.active === g.provider;
              const expanded = open === g.provider;
              const name = names[g.provider];
              return (
                <div key={g.provider} className="py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h4 className="font-medium">{name}</h4>
                      <p
                        className={
                          active ? "text-sm font-medium text-accent-text" : "text-sm text-muted"
                        }
                      >
                        {t(
                          active
                            ? "gateways.active"
                            : g.source === "none"
                              ? "gateways.empty"
                              : "gateways.configured",
                        )}
                        {g.environment && " · " + t(`gateways.${g.environment}`)}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={pending}
                      aria-expanded={expanded}
                      onClick={() => select(expanded ? null : g.provider)}
                    >
                      {expanded ? t("admin.cancel") : t("gateways.setup", { name })}
                    </Button>
                  </div>
                  {expanded && (
                    <GatewayEditor
                      key={settings.revision}
                      gateway={g}
                      active={active}
                      revision={settings.revision}
                      pending={pending}
                      save={save}
                    />
                  )}
                </div>
              );
            })}
          </div>
          {settings.active === "none" ? (
            <p className="text-sm text-muted">{t("gateways.off")}</p>
          ) : (
            <Button variant="ghost" size="sm" disabled={pending} onClick={() => select("disable")}>
              {t("gateways.disable")}
            </Button>
          )}
          <ConfirmDialog
            open={open === "disable"}
            onOpenChange={(value) => {
              if (!value) select(null);
            }}
            onConfirm={() => void save({ active: "none", revision: settings.revision })}
            title={t("gateways.disableTitle")}
            description={t("gateways.disableHelp")}
            confirmLabel={t("gateways.disable")}
            cancelLabel={t("admin.cancel")}
            pending={pending}
            destructive
          >
            {message && <p role="alert">{t(message)}</p>}
          </ConfirmDialog>
        </>
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <Skeleton className="h-48" />
      )}
      {message && open !== "disable" && (
        <p className="text-sm" role={message === "gateways.saved" ? "status" : "alert"}>
          {t(message)}
        </p>
      )}
    </section>
  );
}

function credentials(form: HTMLFormElement, provider: PaymentProvider) {
  const data = new FormData(form);
  return paymentGatewayCredentialsSchema.safeParse({
    provider,
    ...Object.fromEntries(data),
    ...(provider === "stripe"
      ? {
          publishableKey: data.get("publishableKey") || undefined,
          linkEnabled: data.has("linkEnabled") || undefined,
        }
      : provider === "redsys"
        ? { bizumEnabled: data.has("bizumEnabled") }
        : { rebatePassword: data.get("rebatePassword") || undefined }),
  });
}

function GatewayEditor({
  gateway,
  active,
  revision,
  pending,
  save,
}: {
  gateway: Gateway;
  active: boolean;
  revision: number;
  pending: boolean;
  save: (change: PaymentGatewayUpdate) => Promise<void>;
}) {
  const { t } = useI18n();
  const { provider, notificationUrl, source } = gateway;
  const [edit, setEdit] = useState(source === "none");
  const [checked, setChecked] = useState<PaymentGatewayCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<"gateways.invalid" | "gateways.checkFailed" | null>(null);
  const mode = edit ? checked?.environment : gateway.environment;
  const live = mode === "live";
  const ready = edit ? !!checked : !active;
  function reset() {
    setChecked(null);
    setConfirmed(false);
    setError(null);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || checking || (live && !confirmed)) return;
    const change = { active: provider, revision, confirmLive: live || undefined };
    if (!edit) {
      if (!active) await save(change);
      return;
    }
    const parsed = credentials(event.currentTarget, provider);
    if (!parsed.success) {
      setError("gateways.invalid");
      return;
    }
    if (checked) {
      await save({ ...change, credentials: parsed.data });
      return;
    }
    setChecking(true);
    setError(null);
    try {
      setChecked(await api().admin.paymentGateways.check(parsed.data));
    } catch {
      setError("gateways.checkFailed");
    } finally {
      setChecking(false);
    }
  }
  return (
    <form className="mt-4 space-y-4" onSubmit={submit} autoComplete="off">
      <TextField
        label={t("gateways.callback")}
        readOnly
        value={notificationUrl}
        onFocus={(e) => e.currentTarget.select()}
        hint={provider === "stripe" ? t("gateways.stripeHelp") : undefined}
      />
      {edit ? (
        <fieldset disabled={pending || checking} onChange={reset} className="min-w-0 space-y-3">
          {source !== "none" && <p className="text-sm text-muted">{t("gateways.replace")}</p>}
          <GatewayFields provider={provider} />
        </fieldset>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={() => {
            reset();
            setEdit(true);
          }}
        >
          {t("gateways.edit")}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger-fg">
          {t(error)}
        </p>
      )}
      {checked && (
        <p role="status" className="rounded-lg bg-sunken p-3 text-sm">
          <strong>{t(`gateways.${checked.environment}`)} · </strong>
          {t(`gateways.${checked.verification}`)}
        </p>
      )}
      {ready && live && (
        <label className="flex items-center gap-2 text-sm font-medium">
          <Checkbox
            checked={confirmed}
            disabled={pending}
            onChange={(e) => setConfirmed(e.currentTarget.checked)}
          />
          {t("gateways.confirm", { name: names[provider] })}
        </label>
      )}
      {(edit || ready) && (
        <div>
          <Button type="submit" loading={checking || pending} disabled={live && !confirmed}>
            {edit
              ? t(checked ? "gateways.save" : "gateways.check")
              : t("gateways.activate", { name: names[provider] })}
          </Button>
        </div>
      )}
    </form>
  );
}

function GatewayFields({ provider }: { provider: PaymentProvider }) {
  const { t } = useI18n();
  const [environment, setEnvironment] = useState("test");
  if (provider === "stripe")
    return (
      <>
        <PasswordField
          label={t("gateways.stripeKey")}
          name="secretKey"
          autoComplete="new-password"
          placeholder="sk_test_… / rk_test_…"
          required
        />
        <PasswordField
          label={t("gateways.stripeWebhook")}
          name="webhookSecret"
          autoComplete="new-password"
          placeholder="whsec_…"
          required
        />
        <TextField
          label={t("gateways.publishable")}
          name="publishableKey"
          placeholder="pk_test_…"
        />
        <label className="flex items-center gap-2 text-sm">
          <Checkbox name="linkEnabled" />
          {t("gateways.link")}
        </label>
      </>
    );
  return (
    <>
      <SelectField
        name="environment"
        label={t("gateways.environment")}
        options={[
          { value: "test", label: t("gateways.test") },
          { value: "live", label: t("gateways.live") },
        ]}
        value={environment}
        onChange={setEnvironment}
      />
      {provider === "redsys" ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField
              name="merchantCode"
              label={t("gateways.merchantCode")}
              inputMode="numeric"
              pattern="[0-9]{9}"
              required
            />
            <TextField
              name="terminal"
              label={t("gateways.terminal")}
              inputMode="numeric"
              pattern="[0-9]{1,3}"
              required
            />
          </div>
          <PasswordField
            name="secret"
            label={t("gateways.redsysKey")}
            autoComplete="new-password"
            required
          />
          <label className="flex items-center gap-2 text-sm">
            <Checkbox name="bizumEnabled" />
            {t("gateways.bizum")}
          </label>
        </>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField name="merchantId" label={t("gateways.merchantId")} required />
            <TextField
              name="account"
              label={t("gateways.account")}
              defaultValue="internet"
              required
            />
          </div>
          <PasswordField
            name="sharedSecret"
            label={t("gateways.sharedSecret")}
            autoComplete="new-password"
            required
          />
          <PasswordField
            name="rebatePassword"
            label={t("gateways.rebate")}
            autoComplete="new-password"
          />
        </>
      )}
    </>
  );
}
