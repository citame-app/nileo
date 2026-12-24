import { ApiError, chainCentresKey, externalCalendarsKey } from "@sob/api-client";
import { EXTERNAL_CALENDARS_PER_STAFF, type ExternalCalendar } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/**
 * A staff member's own Google or Apple calendars. Their busy times become read-only time off,
 * so the copies refresh the time-off list, the salon calendar and availability.
 */
export function ExternalCalendars({ staffId }: { staffId: string }) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const [adding, setAdding] = useState<"feed" | "chain" | null>(null);
  const list = useQuery({
    queryKey: externalCalendarsKey(staffId),
    queryFn: ({ signal }) => api().externalCalendars.list(staffId, signal),
  });
  const changed = (
    data: Awaited<ReturnType<ReturnType<typeof api>["externalCalendars"]["list"]>>,
  ) => {
    client.setQueryData(externalCalendarsKey(staffId), data);
    void client.invalidateQueries({ queryKey: ["admin", "time-off", staffId] });
    void client.invalidateQueries({ queryKey: ["admin", "calendar"] });
    void client.invalidateQueries({ queryKey: ["availability"] });
  };
  const refresh = useMutation({
    mutationFn: (id: string) => api().externalCalendars.refresh(staffId, id),
    onSuccess: changed,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api().externalCalendars.remove(staffId, id),
    onSuccess: (data) => {
      changed(data);
      toast.success(t("extcal.removed"));
    },
  });
  if (list.isPending) return <Skeleton className="h-24" />;
  if (list.isError) return <ErrorState error={list.error} onRetry={() => void list.refetch()} />;
  const { calendars, canManage } = list.data;
  return (
    <section aria-labelledby="extcal-title" className="space-y-3">
      <h3 id="extcal-title" className="text-heading">
        {t("extcal.title")}
      </h3>
      <p className="text-sm text-muted">{t("extcal.lead")}</p>
      {calendars.length === 0 && !adding && <p className="text-muted">{t("extcal.empty")}</p>}
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface empty:hidden">
        {calendars.map((calendar) => (
          <CalendarRow
            key={calendar.id}
            calendar={calendar}
            actions={
              canManage && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    disabled={!online || refresh.isPending}
                    onClick={() => refresh.mutate(calendar.id)}
                  >
                    {t("extcal.refresh")}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={!online || remove.isPending}
                    onClick={() => remove.mutate(calendar.id)}
                  >
                    {t("extcal.remove")}
                  </Button>
                </div>
              )
            }
          />
        ))}
      </ul>
      {refresh.isError && <ErrorState error={refresh.error} />}
      {remove.isError && <ErrorState error={remove.error} />}
      {canManage &&
        (adding === "feed" ? (
          <ConnectForm
            staffId={staffId}
            onDone={(data) => {
              setAdding(null);
              if (data) changed(data);
            }}
          />
        ) : adding === "chain" ? (
          <ChainForm
            staffId={staffId}
            linked={calendars.flatMap((calendar) =>
              calendar.chainCentreId ? [calendar.chainCentreId] : [],
            )}
            onDone={(data) => {
              setAdding(null);
              if (data) changed(data);
            }}
          />
        ) : (
          <div className="flex flex-wrap gap-2">
            {calendars.filter((calendar) => !calendar.chainCentreId).length <
            EXTERNAL_CALENDARS_PER_STAFF ? (
              <Button variant="secondary" onClick={() => setAdding("feed")}>
                {t("extcal.add")}
              </Button>
            ) : (
              <p className="text-sm text-muted">
                {t("extcal.limit", { count: EXTERNAL_CALENDARS_PER_STAFF })}
              </p>
            )}
            <ChainButton
              linked={calendars.flatMap((calendar) =>
                calendar.chainCentreId ? [calendar.chainCentreId] : [],
              )}
              onClick={() => setAdding("chain")}
            />
          </div>
        ))}
    </section>
  );
}

function CalendarRow({
  calendar,
  actions,
}: {
  calendar: ExternalCalendar;
  actions: React.ReactNode;
}) {
  const { t, locale, timeZone } = useI18n();
  const when = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short", timeZone }).format(
      new Date(value),
    );
  return (
    <li className="space-y-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words font-medium">
            {calendar.chainCentreId
              ? t("extcal.chain.row", { name: calendar.label })
              : calendar.label}
          </p>
          <p className="break-words text-sm text-muted">
            {calendar.host} ·{" "}
            {calendar.lastSyncedAt
              ? t("extcal.synced", { when: when(calendar.lastSyncedAt), count: calendar.busyCount })
              : t("extcal.never")}
          </p>
        </div>
        {actions}
      </div>
      {calendar.lastError && (
        <p role="status" className="text-sm text-warning-fg">
          {t(`extcal.error.${calendar.lastError}`)}
        </p>
      )}
      {calendar.conflicts > 0 && (
        <p role="status" className="text-sm text-warning-fg">
          {t("extcal.conflicts", { count: calendar.conflicts })}
        </p>
      )}
    </li>
  );
}

function ConnectForm({
  staffId,
  onDone,
}: {
  staffId: string;
  onDone: (
    data?: Awaited<ReturnType<ReturnType<typeof api>["externalCalendars"]["connect"]>>,
  ) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const connect = useMutation({
    mutationFn: () =>
      api().externalCalendars.connect(staffId, { label: label.trim(), url: url.trim() }),
    onSuccess: (data) => onDone(data),
  });
  const ready = label.trim().length > 0 && /^(https|webcal):\/\/\S+$/i.test(url.trim());
  return (
    <form
      className="space-y-3 rounded-xl border border-line p-4"
      onSubmit={(event) => {
        event.preventDefault();
        connect.mutate();
      }}
    >
      <TextField
        label={t("extcal.label")}
        hint={t("extcal.labelHint")}
        value={label}
        maxLength={60}
        onChange={(event) => setLabel(event.target.value)}
      />
      <TextField
        label={t("extcal.url")}
        hint={t("extcal.urlHint")}
        type="password"
        autoComplete="off"
        spellCheck={false}
        value={url}
        maxLength={2000}
        onChange={(event) => setUrl(event.target.value)}
      />
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
        <li>{t("extcal.howGoogle")}</li>
        <li>{t("extcal.howApple")}</li>
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!online || !ready || connect.isPending}>
          {t("extcal.connect")}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          {t("extcal.cancel")}
        </Button>
      </div>
      {connect.isError &&
        (connect.error instanceof ApiError && connect.error.code === "validation_error" ? (
          <p role="alert" className="text-sm text-danger-fg">
            {t("extcal.connectFailed")}
          </p>
        ) : (
          <ErrorState error={connect.error} />
        ))}
    </form>
  );
}

/** Centres of the chain whose key shares their professionals' appointments. Owners only. */
function useStaffCentres(linked: string[]) {
  const centres = useQuery({
    queryKey: chainCentresKey,
    queryFn: ({ signal }) => api().chain.centres(signal),
    retry: false,
  });
  return (centres.data?.centres ?? []).filter(
    (centre) => centre.scopes.includes("chain:staff") && !linked.includes(centre.id),
  );
}

function ChainButton({ linked, onClick }: { linked: string[]; onClick: () => void }) {
  const { t } = useI18n();
  if (useStaffCentres(linked).length === 0) return null;
  return (
    <Button variant="secondary" onClick={onClick}>
      {t("extcal.chain.add")}
    </Button>
  );
}

function ChainForm({
  staffId,
  linked,
  onDone,
}: {
  staffId: string;
  linked: string[];
  onDone: (
    data?: Awaited<ReturnType<ReturnType<typeof api>["externalCalendars"]["connectChain"]>>,
  ) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const centres = useStaffCentres(linked);
  const [centreId, setCentreId] = useState("");
  const [email, setEmail] = useState("");
  const chosen = centreId || centres[0]?.id || "";
  const connect = useMutation({
    mutationFn: () =>
      api().externalCalendars.connectChain(staffId, { centreId: chosen, email: email.trim() }),
    onSuccess: (data) => onDone(data),
  });
  const ready = Boolean(chosen) && /^\S+@\S+\.\S+$/.test(email.trim());
  return (
    <form
      className="space-y-3 rounded-xl border border-line p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) connect.mutate();
      }}
    >
      <p className="text-sm text-muted">{t("extcal.chain.lead")}</p>
      <SelectField
        label={t("extcal.chain.centre")}
        value={chosen}
        options={centres.map((centre) => ({ value: centre.id, label: centre.name }))}
        onChange={setCentreId}
      />
      <TextField
        label={t("extcal.chain.email")}
        hint={t("extcal.chain.emailHint")}
        type="email"
        autoComplete="off"
        value={email}
        maxLength={254}
        onChange={(event) => setEmail(event.target.value)}
      />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!online || !ready || connect.isPending}>
          {t("extcal.chain.connect")}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          {t("extcal.cancel")}
        </Button>
      </div>
      {connect.isError &&
        (connect.error instanceof ApiError && connect.error.code === "validation_error" ? (
          <p role="alert" className="text-sm text-danger-fg">
            {t("extcal.chain.failed")}
          </p>
        ) : (
          <ErrorState error={connect.error} />
        ))}
    </form>
  );
}
