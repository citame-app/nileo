import { ApiError } from "@sob/api-client";
import { bookingAccessUpdateSchema, type BookingAccessView } from "@sob/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { PasswordField, TextField } from "~/components/ui/field";
import { inputClasses } from "~/components/ui/input";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

const queryKey = ["admin", "booking-access"] as const;
export function BookingAccess() {
  const { t } = useI18n();
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api().admin.bookingAccess.get(signal),
    refetchOnWindowFocus: false,
  });
  const [message, setMessage] = useState<"saved" | "conflict" | null>(null);
  return (
    <section
      aria-labelledby="access-title"
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
    >
      <h3 id="access-title" className="font-semibold">
        {t("bookingAccess.title")}
      </h3>
      {query.data ? (
        <Editor key={query.data.revision} initial={query.data} notify={setMessage} />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <Skeleton className="h-48" />
      )}
      {message && (
        <p role="status" className="text-sm">
          {t(message === "saved" ? "bookingAccess.saved" : "bookingAccess.conflict")}
        </p>
      )}
    </section>
  );
}

function Editor({
  initial,
  notify,
}: {
  initial: BookingAccessView;
  notify: (message: "saved" | "conflict" | null) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [inherit, setInherit] = useState(initial.fromEnvironment);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [clear, setClear] = useState(false);
  const [site, setSite] = useState(initial.siteKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"bookingAccess.invalid" | "gateways.failed" | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const secret = String(data.get("secret") ?? "").trim();
    const parsed = bookingAccessUpdateSchema.safeParse({
      revision: initial.revision,
      enabled,
      origins: inherit
        ? null
        : String(data.get("origins"))
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean),
      siteKey: clear ? "" : enabled ? site : initial.siteKey,
      ...(secret ? { secret } : {}),
    });
    notify(null);
    if (!parsed.success) {
      setError("bookingAccess.invalid");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await api().admin.bookingAccess.save(parsed.data);
      client.setQueryData(queryKey, saved);
      notify("saved");
    } catch (e) {
      if (e instanceof ApiError && e.code === "version_conflict") {
        notify("conflict");
        await client.invalidateQueries({ queryKey });
      } else
        setError(
          e instanceof ApiError && e.code === "validation_error"
            ? "bookingAccess.invalid"
            : "gateways.failed",
        );
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={submit}
      onChange={() => {
        notify(null);
        setError(null);
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <label className="flex items-center gap-2 text-sm font-medium">
          <Checkbox checked={inherit} onChange={(e) => setInherit(e.currentTarget.checked)} />
          {t("bookingAccess.inherit")}
        </label>
        {inherit ? (
          <p className="break-all text-sm text-muted">
            {initial.serverOrigins.join(", ") || t("bookingAccess.none")}
          </p>
        ) : (
          <div>
            <label htmlFor="booking-origins" className="text-sm font-medium">
              {t("bookingAccess.domains")}
            </label>
            <textarea
              id="booking-origins"
              name="origins"
              className={inputClasses}
              rows={3}
              defaultValue={initial.origins.join("\n")}
              placeholder="https://www.example.com"
              spellCheck={false}
              aria-describedby="origin-help"
            />
            <p id="origin-help" className="mt-1 text-sm text-muted">
              {t("bookingAccess.hint")}
            </p>
          </div>
        )}
        <div className="space-y-2 border-t border-line pt-4">
          <label className="flex items-center gap-2 text-sm font-medium">
            <Checkbox
              checked={enabled}
              onChange={(e) => {
                setEnabled(e.currentTarget.checked);
                setClear(false);
              }}
            />
            {t("bookingAccess.enabled")}
          </label>
          <p className="text-sm text-muted">
            {t("bookingAccess.lead")}{" "}
            <a
              className="underline"
              href="https://dash.cloudflare.com/?to=/:account/turnstile"
              target="_blank"
              rel="noopener noreferrer"
            >
              Cloudflare Turnstile ↗
            </a>
          </p>
        </div>
        {enabled ? (
          <>
            <TextField
              label={t("bookingAccess.site")}
              value={site}
              onChange={(e) => setSite(e.target.value)}
              required
              autoComplete="off"
            />
            <PasswordField
              name="secret"
              label={t("bookingAccess.secret")}
              autoComplete="new-password"
              required={!initial.hasSecret || site !== initial.siteKey}
              hint={initial.hasSecret ? t("bookingAccess.keep") : undefined}
            />
          </>
        ) : initial.hasSecret ? (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={clear} onChange={(e) => setClear(e.currentTarget.checked)} />
            {t("bookingAccess.clear")}
          </label>
        ) : null}
        {error && (
          <p className="text-sm text-danger-fg" role="alert">
            {t(error)}
          </p>
        )}
        <Button type="submit">{t("bookingAccess.save")}</Button>
      </fieldset>
    </form>
  );
}
