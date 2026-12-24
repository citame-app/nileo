import type { TimeClockEntry } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { Button, buttonClasses } from "~/components/ui/button";
import { DataTable, type DataTableFeatures } from "~/components/ui/data-table";
import { TextField } from "~/components/ui/field";
import { DownloadIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useNow } from "~/features/admin/use-now";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import {
  addDaysLocal,
  formatDateWithYear,
  formatDuration,
  formatTime,
  localDateOf,
} from "~/lib/format";
import { zonedInstant } from "~/lib/zoned";

const STATUS_KEY = ["admin", "time-clock", "status"] as const;
const ENTRIES_KEY = ["admin", "time-clock", "entries"] as const;
const columns = createColumnHelper<DataTableFeatures, TimeClockEntry>();

/** `YYYY-MM-DDTHH:mm` in the salon's timezone, for a datetime-local input. */
function localInput(instant: string | null, timeZone: string) {
  if (!instant) return "";
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));
  return `${localDateOf(instant, timeZone)}T${time}`;
}
function instantOf(local: string, timeZone: string) {
  const [date, time] = local.split("T");
  return date && time ? zonedInstant(date, time.slice(0, 5), timeZone) : null;
}

/**
 * Working-time record: each professional clocks in and out; owners and managers review the
 * team's hours, add missed entries and correct times with a reason that stays audited.
 */
export function TimeClock() {
  const { t, locale } = useI18n();
  const online = useOnline();
  const queryClient = useQueryClient();
  const now = useNow(30_000);
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: ({ signal }) => api().timeClock.status(signal),
  });
  const timeZone = status.data?.timezone ?? "Europe/Madrid";
  const today = localDateOf(now.toISOString(), timeZone);
  const [from, setFrom] = useState(() => addDaysLocal(today, -6));
  const [to, setTo] = useState(today);
  const [staffId, setStaffId] = useState("");
  const [page, setPage] = useState(1);
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<TimeClockEntry | "new" | null>(null);
  const canManage = status.data?.canManage ?? false;
  const staff = useQuery({ ...adminStaffQuery, enabled: canManage });
  const validRange =
    /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to;
  const params = { from, to, page, ...(staffId ? { staffId } : {}) };
  const entries = useQuery({
    queryKey: [...ENTRIES_KEY, params],
    queryFn: ({ signal }) => api().timeClock.entries(params, signal),
    enabled: status.isSuccess && validRange,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin", "time-clock"] });
  const punch = useMutation({
    mutationFn: (direction: "in" | "out") => {
      const input = { source: "web" as const, ...(note.trim() ? { note: note.trim() } : {}) };
      return direction === "in" ? api().timeClock.clockIn(input) : api().timeClock.clockOut(input);
    },
    onSuccess: () => {
      setNote("");
      void refresh();
    },
  });
  const time = (instant: string | null) => (instant ? formatTime(instant, timeZone, locale) : "—");
  const fields = useMemo(() => {
    const time = (instant: string | null) =>
      instant ? formatTime(instant, timeZone, locale) : "—";
    return columns.columns([
      columns.accessor("staffName", {
        header: t("timeClock.professional"),
        enableSorting: false,
        meta: { cardTitle: true },
      }),
      columns.accessor("startedAt", {
        id: "day",
        header: t("timeClock.day"),
        enableSorting: false,
        cell: ({ getValue }) => formatDateWithYear(localDateOf(getValue(), timeZone), locale),
      }),
      columns.accessor("startedAt", {
        header: t("timeClock.in"),
        enableSorting: false,
        cell: ({ getValue }) => time(getValue()),
      }),
      columns.accessor("endedAt", {
        header: t("timeClock.out"),
        enableSorting: false,
        cell: ({ getValue }) => (getValue() ? time(getValue()) : t("timeClock.openEntry")),
      }),
      columns.accessor("minutes", {
        header: t("timeClock.duration"),
        enableSorting: false,
        cell: ({ getValue }) => {
          const value = getValue();
          return value === null ? "—" : formatDuration(value, locale);
        },
      }),
      columns.display({
        id: "detail",
        header: t("timeClock.detail"),
        cell: ({ row }) => {
          const entry = row.original;
          const parts = [
            t(`timeClock.source.${entry.source}`),
            entry.note,
            entry.correction && t("timeClock.correctedBecause", { reason: entry.correction }),
          ].filter(Boolean);
          return (
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-muted">{parts.join(" · ")}</span>
              {canManage && (
                <Button variant="ghost" onClick={() => setEditing(entry)}>
                  {t("timeClock.correct")}
                </Button>
              )}
            </span>
          );
        },
      }),
    ]);
  }, [t, locale, timeZone, canManage]);
  if (status.isPending) return <Skeleton className="h-40" />;
  if (status.isError)
    return <ErrorState error={status.error} onRetry={() => void status.refetch()} />;
  const own = status.data;
  const exportParams = new URLSearchParams({ from, to, ...(staffId ? { staffId } : {}) });
  return (
    <div className="space-y-6">
      <p className="text-sm text-muted">{t("timeClock.lead")}</p>
      {own.staffId && (
        <section
          aria-labelledby="time-clock-own"
          className="space-y-3 rounded-xl border border-line bg-surface p-4"
        >
          <h2 id="time-clock-own" className="text-heading">
            {t("timeClock.ownTitle")}
          </h2>
          <p aria-live="polite">
            {own.open
              ? t("timeClock.onShift", { time: time(own.open.startedAt) })
              : t("timeClock.offShift")}{" "}
            <span className="text-muted">
              {t("timeClock.today", { duration: formatDuration(own.todayMinutes, locale) })}
            </span>
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <TextField
              className="min-w-56 flex-1"
              label={t("timeClock.note")}
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
            />
            <Button
              disabled={!online || punch.isPending}
              onClick={() => punch.mutate(own.open ? "out" : "in")}
            >
              {t(own.open ? "timeClock.clockOut" : "timeClock.clockIn")}
            </Button>
          </div>
          {punch.isError && <ErrorState error={punch.error} />}
        </section>
      )}
      <section aria-labelledby="time-clock-record" className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 id="time-clock-record" className="text-heading">
            {t("timeClock.recordTitle")}
          </h2>
          {canManage && (
            <Button variant="secondary" disabled={!online} onClick={() => setEditing("new")}>
              {t("timeClock.add")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <TextField
            label={t("reports.from")}
            type="date"
            value={from}
            onChange={(event) => {
              setFrom(event.target.value);
              setPage(1);
            }}
          />
          <TextField
            label={t("reports.to")}
            type="date"
            value={to}
            onChange={(event) => {
              setTo(event.target.value);
              setPage(1);
            }}
          />
          {canManage && (
            <SelectField
              label={t("timeClock.professional")}
              value={staffId}
              options={[
                { value: "", label: t("timeClock.allTeam") },
                ...(staff.data ?? []).map((member) => ({
                  value: member.id,
                  label: member.displayName,
                })),
              ]}
              onChange={(value) => {
                setStaffId(value);
                setPage(1);
              }}
            />
          )}
          {!!entries.data?.total && (
            <a
              className={buttonClasses({ variant: "secondary" })}
              href={`/api/admin/time-clock/entries/export?${exportParams}`}
              download
            >
              <DownloadIcon />
              {t("timeClock.export")}
            </a>
          )}
        </div>
        {!validRange && (
          <p role="alert" className="text-danger-fg">
            {t("timeClock.invalidRange")}
          </p>
        )}
        {entries.isError ? (
          <ErrorState error={entries.error} onRetry={() => void entries.refetch()} />
        ) : (
          <>
            {!!entries.data?.totals.length && (
              <ul
                className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3"
                aria-label={t("timeClock.totals")}
              >
                {entries.data.totals.map((row) => (
                  <li key={row.staffId} className="rounded-lg border border-line bg-surface p-3">
                    <p className="font-medium">{row.staffName}</p>
                    <p className="text-lg font-semibold">{formatDuration(row.minutes, locale)}</p>
                    <p className="text-sm text-muted">
                      {t("timeClock.days", { n: row.days })}
                      {row.open > 0 && ` · ${t("timeClock.openCount", { n: row.open })}`}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            <DataTable
              label={t("timeClock.recordTitle")}
              columns={fields}
              data={entries.data?.entries ?? []}
              getRowId={(row) => row.id}
              total={entries.data?.total ?? 0}
              page={entries.data?.page ?? 1}
              pageSize={entries.data?.pageSize ?? 25}
              sorting={[]}
              onSortingChange={() => {}}
              onPageChange={setPage}
              loading={entries.isPending && validRange}
              empty={<p className="text-muted">{t("timeClock.empty")}</p>}
            />
          </>
        )}
      </section>
      {editing && (
        <EntryEditor
          entry={editing === "new" ? null : editing}
          timeZone={timeZone}
          staff={(staff.data ?? []).map((member) => ({ id: member.id, name: member.displayName }))}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function EntryEditor({
  entry,
  timeZone,
  staff,
  onClose,
  onSaved,
}: {
  entry: TimeClockEntry | null;
  timeZone: string;
  staff: { id: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const [staffId, setStaffId] = useState(entry?.staffId ?? staff[0]?.id ?? "");
  const [start, setStart] = useState(localInput(entry?.startedAt ?? null, timeZone));
  const [end, setEnd] = useState(localInput(entry?.endedAt ?? null, timeZone));
  const [reason, setReason] = useState("");
  const startedAt = instantOf(start, timeZone);
  const endedAt = end ? instantOf(end, timeZone) : null;
  const ready =
    !!startedAt &&
    (entry ? end === "" || !!endedAt : !!endedAt) &&
    reason.trim().length > 0 &&
    (!entry ? !!staffId : true);
  const save = useMutation({
    mutationFn: () => {
      if (!startedAt) throw new Error("Missing start");
      const body = { startedAt, reason: reason.trim() };
      if (entry)
        return api().timeClock.correct(entry.id, { ...body, endedAt, version: entry.version });
      if (!endedAt) throw new Error("Missing end");
      return api().timeClock.create({ ...body, endedAt, staffId });
    },
    onSuccess: onSaved,
  });
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(entry ? "timeClock.correctTitle" : "timeClock.addTitle")}
      description={t("timeClock.correctLead")}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t("timeClock.cancel")}
          </Button>
          <Button disabled={!online || !ready || save.isPending} onClick={() => save.mutate()}>
            {t("timeClock.save")}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {entry ? (
          <p className="font-medium">{entry.staffName}</p>
        ) : (
          <SelectField
            label={t("timeClock.professional")}
            value={staffId}
            options={staff.map((member) => ({ value: member.id, label: member.name }))}
            onChange={setStaffId}
          />
        )}
        <TextField
          label={t("timeClock.in")}
          type="datetime-local"
          value={start}
          onChange={(event) => setStart(event.target.value)}
        />
        <TextField
          label={t("timeClock.out")}
          type="datetime-local"
          value={end}
          hint={entry ? t("timeClock.outHint") : undefined}
          onChange={(event) => setEnd(event.target.value)}
        />
        <TextField
          label={t("timeClock.reason")}
          value={reason}
          maxLength={500}
          required
          onChange={(event) => setReason(event.target.value)}
        />
        {save.isError && <ErrorState error={save.error} />}
      </div>
    </Sheet>
  );
}
