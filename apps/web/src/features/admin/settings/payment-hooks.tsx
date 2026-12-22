import type {
  CounterPaymentMethod,
  HookTestResult,
  PaymentHook,
  PaymentHookEvent,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import type { Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { dateFormatter } from "~/lib/format";

const EVENTS = ["payment.succeeded", "payment.refunded"] as const;
const hooksKey = ["commerce", "payment-hooks"] as const;

function testMessage(t: Translator, { ok, status, error }: HookTestResult) {
  if (ok) return t("settings.hook.testOk", { status: status ?? 200 });
  if (error === "http") return t("settings.hook.testHttp", { status: status ?? 0 });
  if (error === "timeout") return t("settings.hook.testTimeout");
  return t(
    error === "not_public" ? "settings.hook.testNotPublic" : "settings.hook.testUnreachable",
  );
}

/** The secret is readable once; it stays on screen until whoever copies it says so. */
function HookSecret({ secret, onSaved }: { secret: string; onSaved: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3 rounded-lg bg-sunken p-4">
      <p className="text-sm">{t("settings.hook.secretHelp")}</p>
      <TextField label={t("settings.hook.secretTitle")} value={secret} readOnly />
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopied(true))}
        >
          {t(copied ? "integrations.copied" : "integrations.copy")}
        </Button>
        <Button onClick={onSaved}>{t("integrations.saved")}</Button>
      </div>
    </div>
  );
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Connects a counter method with the device that charges it. */
export function TerminalConnection({
  method,
  onChanged,
}: {
  method: CounterPaymentMethod;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const key = ["commerce", "terminal", method.id];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const connection = useQuery({
    queryKey: key,
    queryFn: () => api().commerce.terminal(method.id),
    enabled: open,
  });
  const test = useMutation({ mutationFn: () => api().commerce.testTerminal(method.id) });
  const save = useMutation({
    mutationFn: (change: { url: string; rotateSecret?: boolean } | null) =>
      change
        ? api().commerce.connectTerminal(method.id, change)
        : api().commerce.disconnectTerminal(method.id),
    onSuccess: (result) => {
      queries.setQueryData(key, { url: result.url });
      setDraft(null);
      setSecret(result.secret ?? null);
      test.reset();
      onChanged();
    },
  });
  const saved = connection.data?.url ?? null;
  const url = draft ?? saved ?? "";
  const busy = save.isPending || test.isPending;
  return (
    <details
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer py-2 text-sm font-medium">
        {saved
          ? t("settings.terminal.connected", { host: hostOf(saved) })
          : method.terminal
            ? t("settings.terminal.connected", { host: "…" })
            : t("settings.terminal.open")}
      </summary>
      {connection.isPending ? (
        <Skeleton className="h-24" />
      ) : connection.isError ? (
        <ErrorState error={connection.error} onRetry={() => void connection.refetch()} />
      ) : (
        <form
          className="space-y-4 pt-2 pb-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (url.trim()) save.mutate({ url: url.trim() });
          }}
        >
          <p className="text-sm text-muted">{t("settings.terminal.help")}</p>
          <TextField
            label={t("settings.terminal.url")}
            hint={t("settings.terminal.urlHelp")}
            type="url"
            autoComplete="off"
            placeholder="https://"
            maxLength={2000}
            value={url}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              save.reset();
            }}
          />
          {save.isError && (
            <p role="alert" className="text-sm text-danger-fg">
              {t("settings.hook.saveError")}
            </p>
          )}
          {secret && <HookSecret secret={secret} onSaved={() => setSecret(null)} />}
          <div className="flex flex-wrap items-center gap-2">
            {(!saved || url.trim() !== saved) && (
              <Button
                type="submit"
                loading={save.isPending}
                disabled={!online || busy || !url.trim()}
              >
                {t(saved ? "settings.terminal.saveUrl" : "settings.terminal.save")}
              </Button>
            )}
            {saved && (
              <>
                <Button
                  variant="secondary"
                  loading={test.isPending}
                  disabled={!online || busy}
                  onClick={() => test.mutate()}
                >
                  {t("settings.terminal.test")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!online || busy}
                  onClick={() => save.mutate({ url: saved, rotateSecret: true })}
                >
                  {t("settings.terminal.rotate")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={!online || busy}
                  onClick={() => save.mutate(null)}
                >
                  {t("settings.terminal.disconnect")}
                </Button>
              </>
            )}
          </div>
          {test.data && (
            <p role="status" className={test.data.ok ? "text-sm" : "text-sm text-danger-fg"}>
              {testMessage(t, test.data)}
            </p>
          )}
          {test.isError && <ErrorState error={test.error} />}
        </form>
      )}
    </details>
  );
}

/** Addresses told about every confirmed payment and refund. */
export function PaymentHooks() {
  const { t } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const hooks = useQuery({ queryKey: hooksKey, queryFn: () => api().commerce.paymentHooks() });
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<PaymentHookEvent[]>([...EVENTS]);
  const [created, setCreated] = useState<string | null>(null);
  const refresh = () => queries.invalidateQueries({ queryKey: hooksKey });
  const create = useMutation({
    mutationFn: () =>
      api().commerce.createPaymentHook({ name: name.trim(), url: url.trim(), events }),
    onSuccess: (hook) => {
      setCreated(hook.secret ?? null);
      setName("");
      setUrl("");
      void refresh();
    },
  });
  return (
    <section aria-labelledby="payment-hooks" className="space-y-4">
      <h2 id="payment-hooks" className="text-heading">
        {t("settings.hooks.title")}
      </h2>
      <p className="text-sm text-muted">{t("settings.hooks.help")}</p>
      {hooks.isPending ? (
        <Skeleton className="h-24" />
      ) : hooks.isError ? (
        <ErrorState error={hooks.error} onRetry={() => void hooks.refetch()} />
      ) : hooks.data.hooks.length ? (
        <ul className="divide-y divide-line">
          {hooks.data.hooks.map((hook) => (
            <HookRow key={hook.id} hook={hook} onChanged={() => void refresh()} />
          ))}
        </ul>
      ) : (
        <p className="text-sm">{t("settings.hooks.empty")}</p>
      )}
      {created ? (
        <HookSecret secret={created} onSaved={() => setCreated(null)} />
      ) : (
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() && url.trim() && events.length) create.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-[1fr_2fr]">
            <TextField
              label={t("settings.hooks.name")}
              value={name}
              maxLength={60}
              autoComplete="off"
              onChange={(event) => setName(event.currentTarget.value)}
            />
            <TextField
              label={t("settings.terminal.url")}
              type="url"
              value={url}
              maxLength={2000}
              autoComplete="off"
              placeholder="https://"
              onChange={(event) => {
                setUrl(event.currentTarget.value);
                create.reset();
              }}
            />
          </div>
          <fieldset className="flex flex-wrap gap-x-6">
            <legend className="text-sm font-medium">{t("settings.hooks.events")}</legend>
            {EVENTS.map((event) => (
              <label key={event} className="flex min-h-11 cursor-pointer items-center gap-3">
                <Checkbox
                  className="size-5 accent-accent"
                  checked={events.includes(event)}
                  onChange={(change) => {
                    const { checked } = change.currentTarget;
                    setEvents(
                      EVENTS.filter((item) => (item === event ? checked : events.includes(item))),
                    );
                  }}
                />
                {t(`settings.hooks.event.${event}`)}
              </label>
            ))}
          </fieldset>
          {create.isError && (
            <p role="alert" className="text-sm text-danger-fg">
              {t("settings.hook.saveError")}
            </p>
          )}
          <Button
            type="submit"
            loading={create.isPending}
            disabled={!online || !name.trim() || !url.trim() || !events.length}
          >
            {t("settings.hooks.add")}
          </Button>
        </form>
      )}
    </section>
  );
}

function HookRow({ hook, onChanged }: { hook: PaymentHook; onChanged: () => void }) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const [secret, setSecret] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const test = useMutation({ mutationFn: () => api().commerce.testPaymentHook(hook.id) });
  const update = useMutation({
    mutationFn: (change: { enabled: boolean } | { rotateSecret: true }) =>
      api().commerce.updatePaymentHook(hook.id, change),
    onSuccess: (result) => {
      if (result.secret) setSecret(result.secret);
      onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: () => api().commerce.deletePaymentHook(hook.id),
    onSuccess: () => {
      setDeleting(false);
      onChanged();
    },
  });
  const retry = useMutation({
    mutationFn: (delivery: string) => api().commerce.retryPaymentHook(hook.id, delivery),
    onSuccess: onChanged,
  });
  const when = dateFormatter(locale, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
  const failure = update.error ?? retry.error ?? test.error;
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-semibold wrap-anywhere">{hook.name}</h3>
          <p className="text-sm text-muted wrap-anywhere">{hook.url}</p>
          <p className="text-sm text-muted">
            {hook.events.map((event) => t(`settings.hooks.event.${event}`)).join(" · ")}
          </p>
        </div>
        <label className="flex min-h-11 items-center gap-3">
          <Checkbox
            role="switch"
            {...{ switch: "" }}
            className="size-5 accent-accent"
            checked={hook.enabled}
            aria-checked={hook.enabled}
            aria-label={`${t("settings.hooks.enabled")}: ${hook.name}`}
            disabled={!online || update.isPending}
            onChange={(event) => update.mutate({ enabled: event.currentTarget.checked })}
          />
          {t("settings.hooks.enabled")}
        </label>
      </div>
      {secret && <HookSecret secret={secret} onSaved={() => setSecret(null)} />}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          loading={test.isPending}
          disabled={!online}
          onClick={() => test.mutate()}
        >
          {t("settings.terminal.test")}
        </Button>
        <Button
          variant="ghost"
          disabled={!online || update.isPending}
          onClick={() => update.mutate({ rotateSecret: true })}
        >
          {t("settings.terminal.rotate")}
        </Button>
        <Button variant="ghost" disabled={!online} onClick={() => setDeleting(true)}>
          {t("settings.hooks.delete")}
        </Button>
      </div>
      {test.data && (
        <p role="status" className={test.data.ok ? "text-sm" : "text-sm text-danger-fg"}>
          {testMessage(t, test.data)}
        </p>
      )}
      {failure && <ErrorState error={failure} />}
      <details>
        <summary className="cursor-pointer py-2 text-sm font-medium">
          {t("settings.hooks.deliveries")}
        </summary>
        {hook.deliveries.length ? (
          <ul className="divide-y divide-line text-sm">
            {hook.deliveries.map((delivery) => (
              <li key={delivery.id} className="flex min-h-11 flex-wrap items-center gap-3 py-2">
                <span className="w-32 text-muted tabular-nums">
                  {when.format(new Date(delivery.createdAt))}
                </span>
                <span className="flex-1">{t(`settings.hooks.event.${delivery.event}`)}</span>
                <span className={delivery.status === "failed" ? "text-danger-fg" : ""}>
                  {t(
                    delivery.status === "pending" && delivery.attempts > 0
                      ? "settings.hooks.retrying"
                      : `settings.hooks.${delivery.status}`,
                  )}
                  {delivery.responseStatus ? ` (${delivery.responseStatus})` : ""}
                </span>
                {delivery.status !== "delivered" && delivery.attempts > 0 && (
                  <Button
                    variant="ghost"
                    disabled={!online || retry.isPending}
                    onClick={() => retry.mutate(delivery.id)}
                  >
                    {t("settings.hooks.retry")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">{t("settings.hooks.noDeliveries")}</p>
        )}
      </details>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        onConfirm={() => remove.mutate()}
        title={t("settings.hooks.deleteTitle", { name: hook.name })}
        description={t("settings.hooks.deleteHelp")}
        cancelLabel={t("admin.cancel")}
        confirmLabel={t("settings.hooks.delete")}
        destructive
        pending={remove.isPending}
      >
        {remove.isError && <ErrorState error={remove.error} />}
      </ConfirmDialog>
    </li>
  );
}
