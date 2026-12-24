import { type ApiKey, INTEGRATION_SCOPES, type IntegrationScope } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear } from "~/lib/format";
import { PaymentGateways } from "./payment-gateways";
import { BookingAccess } from "./booking-access";

const queryKey = ["admin", "api-keys"] as const;

export function Integrations() {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api().admin.apiKeys.list(signal),
  });
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<IntegrationScope[]>(["catalog:read", "bookings:write"]);
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  // Known only in the browser: the server render must not guess the public address.
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);

  const cloud = useMutation({
    mutationFn: async () => {
      const response = await fetch("/api/admin/settings/cloud", { cache: "no-store" });
      if (!response.ok) throw new Error("cloud");
      const { origin, proof } = await response.json();
      if (!origin.startsWith("https://")) throw new Error("https");
      window.location.assign(
        "https://nileo.app/vincular#" + new URLSearchParams({ origin, proof }),
      );
    },
  });
  const refresh = () => client.invalidateQueries({ queryKey });
  const create = useMutation({
    mutationFn: () =>
      api().admin.apiKeys.create({
        name: name.trim(),
        scopes: INTEGRATION_SCOPES.filter((scope) => scopes.includes(scope)),
      }),
    onSuccess: (key) => {
      setSecret(key.secret);
      setCopied(false);
      setName("");
      void refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api().admin.apiKeys.revoke(id),
    onSuccess: async () => {
      await refresh();
      setRevoking(null);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() && scopes.length && !create.isPending) create.mutate();
  };

  return (
    <section aria-labelledby="integrations-title" className="max-w-2xl space-y-6">
      <div className="space-y-2">
        <h2 id="integrations-title" className="text-heading">
          {t("integrations.title")}
        </h2>
      </div>
      <PaymentGateways />
      <BookingAccess />

      <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
        <h3 className="flex items-center gap-2 font-semibold">
          <img width="28" height="28" src="/nileo.svg" alt="" />
          Nileo Cloud
        </h3>
        <p className="text-sm text-muted">{t("integrations.cloud")}</p>
        <Button variant="secondary" disabled={cloud.isPending} onClick={() => cloud.mutate()}>
          {t("integrations.cloudAction")}
        </Button>
        {cloud.isError && <p role="alert">{t("integrations.cloudError")}</p>}
      </div>
      <p className="text-sm text-muted">{t("integrations.lead")}</p>
      {secret ? (
        <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
          <h3 className="font-semibold">{t("integrations.secretTitle")}</h3>
          <p className="text-sm text-muted">{t("integrations.secretHelp")}</p>
          <TextField label={t("integrations.secret")} value={secret} readOnly />
          <div className="flex flex-wrap gap-3">
            <Button
              variant="secondary"
              onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopied(true))}
            >
              {t(copied ? "integrations.copied" : "integrations.copy")}
            </Button>
            <Button onClick={() => setSecret(null)}>{t("integrations.saved")}</Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4 rounded-xl border border-line bg-surface p-5">
          <TextField
            label={t("integrations.name")}
            hint={t("integrations.nameHelp")}
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <fieldset className="space-y-1">
            <legend className="font-medium">{t("integrations.permissions")}</legend>
            {INTEGRATION_SCOPES.map((scope) => (
              <label key={scope} className="flex min-h-11 cursor-pointer items-center gap-3">
                <Checkbox
                  className="size-5 accent-[var(--accent)]"
                  checked={scopes.includes(scope)}
                  onChange={(event) => {
                    const { checked } = event.currentTarget;
                    setScopes((current) =>
                      checked ? [...current, scope] : current.filter((item) => item !== scope),
                    );
                  }}
                />
                {t(`integrations.scope.${scope}`)}
              </label>
            ))}
          </fieldset>
          {create.isError && <ErrorState error={create.error} />}
          <Button
            type="submit"
            disabled={!name.trim() || scopes.length === 0}
            loading={create.isPending}
          >
            {t("integrations.create")}
          </Button>
        </form>
      )}

      <div className="space-y-3">
        <h3 className="font-semibold">{t("integrations.keys")}</h3>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : !query.data ? (
          <Skeleton className="min-h-svh" />
        ) : query.data.keys.length === 0 ? (
          <p className="text-muted">{t("integrations.empty")}</p>
        ) : (
          <ul className="space-y-2">
            {query.data.keys.map((key) => (
              <li
                key={key.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-surface p-4"
              >
                <div className="min-w-0">
                  <p className="font-medium break-words">{key.name}</p>
                  <p className="text-sm text-muted">
                    <code>{key.prefix}…</code> ·{" "}
                    {key.lastUsedAt
                      ? t("integrations.lastUsed", {
                          date: formatDateWithYear(key.lastUsedAt.slice(0, 10), locale),
                        })
                      : t("integrations.neverUsed")}
                  </p>
                  <p className="text-sm text-muted">
                    {key.scopes.map((scope) => t(`integrations.scope.${scope}`)).join(" · ")}
                  </p>
                </div>
                {key.revokedAt ? (
                  <span className="text-sm text-muted">{t("integrations.revoked")}</span>
                ) : (
                  <Button
                    variant="secondary"
                    aria-label={t("integrations.revoke", { name: key.name })}
                    onClick={() => setRevoking(key)}
                  >
                    {t("integrations.revokeShort")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-3">
        <h3 className="font-semibold">{t("integrations.endpoints")}</h3>
        <TextField
          label={t("integrations.rest")}
          value={`${origin}/api/integrations/v1`}
          readOnly
        />
        <TextField label={t("integrations.mcp")} value={`${origin}/mcp`} readOnly />
      </div>

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        title={t("integrations.revokeTitle")}
        description={t("integrations.revokeHelp")}
        confirmLabel={t("integrations.revokeConfirm")}
        cancelLabel={t("admin.cancel")}
        pending={revoke.isPending}
        destructive
      >
        {revoke.isError && <ErrorState error={revoke.error} />}
      </ConfirmDialog>
    </section>
  );
}
