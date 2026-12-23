import type { Appointment, CalendarResponse, SyncEntity, SyncLiveView } from "@sob/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { BellIcon, CloseIcon } from "~/components/ui/icons";
import { useI18n } from "~/i18n/react";
import { calendarInboxQueryKey } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatTime, localDateOf } from "~/lib/format";
import { waitlistQueryKey } from "~/lib/waitlist-queries";
import { isLocalCalendarCreation, isLocalCalendarWrite } from "./appointment-writes";
import { openLiveSource } from "./live-source";
import { connectCalendarLive } from "./live-connection";
import { liveQueryKeys } from "./live-queries";

const LiveContext = createContext<boolean | undefined>(undefined);
const InventoryRevisionContext = createContext(0);
/** Live toasts close on their own so they never sit on top of a form for long. */
const NOTICE_TIMEOUT_MS = 7_000;
/** Older notices stay in the inbox; the toast area only groups the latest few. */
const MAX_NOTICES = 10;
export const useCalendarLive = () => useContext(LiveContext);
export const useInventoryLiveRevision = () => useContext(InventoryRevisionContext);
interface Notice {
  key: string;
  kind: "new" | "rescheduled" | "cancelled";
  appointment: Appointment & { clientName?: string };
}

export function CalendarLiveProvider({
  children,
  staffId,
  refreshAccess,
}: {
  children: ReactNode;
  staffId?: string | null;
  refreshAccess?: (signal: AbortSignal) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [live, setLive] = useState(false);
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const dismissAll = useCallback(() => setNotices([]), []);
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const known = new Map<string, Appointment>();
    const versions = new Map<string, number>();
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let accessRequest: AbortController | undefined;
    function refreshSession() {
      if (!refreshAccess) return;
      accessRequest?.abort();
      const current = new AbortController();
      accessRequest = current;
      void refreshAccess(current.signal).catch(() => {});
    }
    const pending = new Set<SyncEntity | SyncLiveView>();
    let reconcile = false;
    function refresh(entities?: (SyncEntity | SyncLiveView)[]) {
      if (entities) for (const entity of entities) pending.add(entity);
      else reconcile = true;
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        for (const queryKey of liveQueryKeys(reconcile ? undefined : pending)) {
          if (queryKey[0] === "inventory") {
            // A movement received during a pending page GET must select a fresh query.
            setInventoryRevision((current) => current + 1);
            void queryClient.invalidateQueries({
              queryKey,
              predicate: (query) =>
                !["ledger", "classifications"].includes(String(query.queryKey[1])),
            });
            // Keep the last successful catalogue visible if a realtime refetch fails.
            const classifications = { queryKey: ["inventory", "classifications"] };
            void queryClient.cancelQueries(classifications).then(() => {
              if (!closed) return queryClient.invalidateQueries(classifications);
            });
          } else if (
            queryKey[0] === "staff" ||
            queryKey[0] === "portfolio" ||
            queryKey[0] === "marketing" ||
            queryKey[0] === calendarInboxQueryKey[0] ||
            queryKey[0] === waitlistQueryKey[0] ||
            ((queryKey[0] === "rewards" || queryKey[0] === "creative") &&
              queryKey[1] === "promotions") ||
            (queryKey[0] === "rewards" &&
              (queryKey[1] === "policy" || queryKey[1] === "admin" || queryKey[1] === "stamps")) ||
            queryKey[0] === "intake" ||
            queryKey[0] === "booking-policy" ||
            queryKey[0] === "peak-price-policy" ||
            queryKey[0] === "booking-peak-price" ||
            queryKey[0] === "salon" ||
            (queryKey[0] === "commerce" &&
              (queryKey[1] === "transactions" || queryKey[1] === "unpaid")) ||
            (queryKey[0] === "admin" &&
              (queryKey[1] === "calendar" ||
                queryKey[1] === "calendar-entry" ||
                queryKey[1] === "appointment-context" ||
                queryKey[1] === "report" ||
                queryKey[1] === "staff" ||
                queryKey[1] === "staff-access" ||
                queryKey[1] === "services" ||
                queryKey[1] === "booking-policy" ||
                queryKey[1] === "email-delivery" ||
                queryKey[1] === "whatsapp"))
          ) {
            // A pending first load can otherwise reuse a response started before the event.
            void queryClient.cancelQueries({ queryKey }).then(() => {
              if (!closed) return queryClient.invalidateQueries({ queryKey });
            });
          } else if (queryKey[0] === "commerce" && queryKey.length === 1) {
            // A pending first load can also miss a payment observed by the stream.
            void Promise.all([
              queryClient.cancelQueries({ queryKey: ["commerce", "transactions"] }),
              queryClient.cancelQueries({ queryKey: ["commerce", "admin", "checkout"] }),
              queryClient.cancelQueries({ queryKey: ["commerce", "unpaid"] }),
            ]).then(() => {
              if (!closed) return queryClient.invalidateQueries({ queryKey });
            });
          } else {
            void queryClient.invalidateQueries({ queryKey });
          }
        }
        reconcile = false;
        pending.clear();
      }, 80);
    }
    let closed = false;
    const close = connectCalendarLive({
      open: openLiveSource,
      networkTarget: window,
      pull: (since, signal) => api().sync.pull(since, signal),
      onConnection: setLive,
      onRefresh: () => {
        refresh();
        refreshSession();
      },
      onAccessExpired: refreshSession,
      onChanges: (changes, views) => {
        refresh([...changes.map(({ entity }) => entity), ...views]);
        if (
          changes.some((change) => change.entity === "staff" && (!staffId || change.id === staffId))
        )
          refreshSession();
        if (!changes.some(({ entity }) => entity === "appointment")) return;
        // The query cache holds confirmed state. Local move acknowledgements are matched separately.
        for (const [, calendar] of queryClient.getQueriesData<CalendarResponse>({
          queryKey: ["admin", "calendar"],
        }))
          for (const appointment of calendar?.appointments ?? [])
            if (!known.has(appointment.id)) known.set(appointment.id, appointment);
        for (const change of changes) {
          if (change.entity !== "appointment") continue;
          if (change.op === "delete") {
            known.delete(change.id);
            continue;
          }
          const appointment = change.data;
          if ((versions.get(appointment.id) ?? 0) >= appointment.version) continue;
          const previous = known.get(appointment.id);
          const kind: Notice["kind"] | null =
            appointment.status === "cancelled" && previous && previous.status !== "cancelled"
              ? "cancelled"
              : previous &&
                  (previous.startsAt !== appointment.startsAt ||
                    previous.staffId !== appointment.staffId)
                ? "rescheduled"
                : !previous && appointment.version === 1
                  ? "new"
                  : null;
          versions.set(appointment.id, appointment.version);
          known.set(appointment.id, appointment);
          if (
            kind &&
            !(kind === "new"
              ? isLocalCalendarCreation(queryClient, appointment)
              : isLocalCalendarWrite(queryClient, appointment, kind))
          )
            setNotices((current) =>
              [
                { key: `${appointment.id}:${appointment.version}`, kind, appointment },
                ...current,
              ].slice(0, MAX_NOTICES),
            );
        }
        // Bound memory for long-running reception sessions.
        while (known.size > 2000) {
          const id = known.keys().next().value;
          if (!id) break;
          known.delete(id);
          versions.delete(id);
        }
      },
    });
    return () => {
      closed = true;
      close();
      accessRequest?.abort();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [queryClient, staffId, refreshAccess]);
  return (
    <LiveContext.Provider value={live}>
      <InventoryRevisionContext.Provider value={inventoryRevision}>
        {children}
      </InventoryRevisionContext.Provider>
      <div className="calendar-live-notices" aria-live="polite" aria-relevant="additions">
        {notices.length > 1 ? (
          <GroupedNotice notices={notices} onDismiss={dismissAll} />
        ) : notices[0] ? (
          <AppointmentNotice
            key={notices[0].key}
            notice={notices[0]}
            onDismiss={() => setNotices([])}
          />
        ) : null}
      </div>
    </LiveContext.Provider>
  );
}

function AppointmentNotice({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  const { t, locale, timeZone } = useI18n();
  const [paused, setPaused] = useState(false);
  useAutoDismiss(paused, onDismiss, notice.key);
  const { appointment } = notice;
  const dateLabel = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${localDateOf(appointment.startsAt, timeZone)}T12:00:00Z`));
  return (
    <section
      className="calendar-live-notice"
      aria-label={t(`calendar.live.${notice.kind}`)}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false);
      }}
    >
      <BellIcon width={24} height={24} />
      <Link
        to="/admin/calendar"
        search={{
          view: "day",
          date: localDateOf(appointment.startsAt, timeZone),
          staff: appointment.staffId,
          appointment: appointment.id,
        }}
        className="calendar-live-notice-content"
        onClick={onDismiss}
      >
        <span className="sr-only">{t("calendar.live.open")} </span>
        <span className="calendar-live-notice-title">{t(`calendar.live.${notice.kind}`)}</span>
        <strong>
          {dateLabel} · {formatTime(appointment.startsAt, timeZone, locale)}
        </strong>
        <span>
          {appointment.clientName ?? t("drawer.client")} ·{" "}
          {appointment.services.map((service) => service.name).join(", ")}
        </span>
      </Link>
      <span className="calendar-live-avatar" aria-hidden="true">
        {appointment.clientName?.slice(0, 2) ?? "•"}
      </span>
      <button type="button" aria-label={t("common.dismiss")} onClick={onDismiss}>
        <CloseIcon />
      </button>
    </section>
  );
}

/** Restarts only when the shown notice changes, not on every provider render. */
function useAutoDismiss(paused: boolean, onDismiss: () => void, key: string) {
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  // a new key restarts the timer.
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(() => dismiss.current(), NOTICE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [paused, key]);
}

function GroupedNotice({ notices, onDismiss }: { notices: Notice[]; onDismiss: () => void }) {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);
  useAutoDismiss(paused, onDismiss, notices[0]?.key ?? "");
  const count = notices.length;
  const title = notices.every((notice) => notice.kind === "new")
    ? t("calendar.live.groupNew", { count })
    : t("calendar.live.group", { count });
  const names = [
    ...new Set(notices.map(({ appointment }) => appointment.clientName).filter(Boolean)),
  ];
  return (
    <section
      className="calendar-live-notice"
      aria-label={title}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false);
      }}
    >
      <BellIcon width={24} height={24} />
      <Link to="/admin/calendar" className="calendar-live-notice-content" onClick={onDismiss}>
        <span className="calendar-live-notice-title">{title}</span>
        <strong>{t("calendar.live.openAgenda")}</strong>
        {names.length > 0 ? <span>{names.slice(0, 3).join(", ")}</span> : null}
      </Link>
      <span className="calendar-live-avatar" aria-hidden="true">
        {count}
      </span>
      <button type="button" aria-label={t("common.dismiss")} onClick={onDismiss}>
        <CloseIcon />
      </button>
    </section>
  );
}
