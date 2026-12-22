import { CLIENT_MESSAGE_MAX, type PendingApproval } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { ClockIcon, CheckIcon } from "~/components/ui/icons";
import { TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatTime, localDateOf } from "~/lib/format";

export const pendingApprovalsKey = ["admin", "pending-approvals"] as const;

/**
 * Badge and tray of the online bookings waiting for the salon ("Reservas por confirmar"): each
 * one can be accepted or rejected with an optional message for the client.
 */
export function PendingApprovals() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: pendingApprovalsKey,
    queryFn: ({ signal }) => api().appointments.pendingApprovals(signal),
    refetchInterval: 30_000,
  });
  const total = query.data?.total ?? 0;
  // Nothing to show while the salon confirms online bookings automatically.
  if (!total && !open) return null;
  return (
    <>
      <button
        type="button"
        className="calendar-icon-button calendar-inbox-trigger"
        aria-label={t("bookingControls.approval.inboxCount", { count: total })}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <ClockIcon />
        {Boolean(total) && (
          <span className="calendar-inbox-count calendar-pending-count" aria-hidden="true">
            {Math.min(total, 99)}
            {total > 99 ? "+" : ""}
          </span>
        )}
      </button>
      <Sheet
        open={open}
        onOpenChange={setOpen}
        title={t("bookingControls.approval.inbox")}
        description={t("bookingControls.approval.lead")}
        dimBackground={false}
      >
        {query.isPending ? (
          <Skeleton className="h-48" />
        ) : query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        ) : query.data.entries.length === 0 ? (
          <EmptyState
            icon={<CheckIcon width={24} height={24} />}
            title={t("bookingControls.approval.empty")}
          />
        ) : (
          <ul className="divide-y divide-line">
            {query.data.entries.map((entry) => (
              <PendingEntry key={entry.id} entry={entry} onNavigate={() => setOpen(false)} />
            ))}
          </ul>
        )}
      </Sheet>
    </>
  );
}

function PendingEntry({ entry, onNavigate }: { entry: PendingApproval; onNavigate: () => void }) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const [message, setMessage] = useState("");
  const decide = useMutation({
    mutationFn: (decision: "accept" | "reject") =>
      api().appointments.decideApproval(entry.id, {
        version: entry.version,
        decision,
        ...(message.trim() ? { message: message.trim() } : {}),
      }),
    onSuccess: (_, decision) => {
      toast.success(
        t(
          decision === "accept"
            ? "bookingControls.approval.accepted"
            : "bookingControls.approval.rejectedToast",
        ),
      );
      void queries.invalidateQueries({ queryKey: pendingApprovalsKey });
      void queries.invalidateQueries({ queryKey: ["admin", "calendar"] });
      void queries.invalidateQueries({ queryKey: ["availability"] });
    },
    onError: () => void queries.invalidateQueries({ queryKey: pendingApprovalsKey }),
  });
  const day = localDateOf(entry.startsAt, timeZone);
  return (
    <li className="space-y-2 py-4">
      <Link
        to="/admin/calendar"
        search={{ view: "day", date: day, staff: entry.staffId, appointment: entry.id }}
        className="block space-y-1"
        onClick={onNavigate}
      >
        <strong className="block text-sm">
          {formatDateLong(day, locale)} · {formatTime(entry.startsAt, timeZone, locale)}
        </strong>
        <span className="block break-words text-sm">
          {entry.clientName} · {entry.serviceNames.join(", ")}
        </span>
        <span className="block text-sm text-muted">{entry.staffName}</span>
      </Link>
      {entry.customerComment && (
        <p className="break-words text-sm text-muted">
          {t("bookingControls.approval.comment", { comment: entry.customerComment })}
        </p>
      )}
      {entry.expiresAt && (
        <p className="text-sm text-warning-fg">
          {t("bookingControls.approval.expires", {
            date: formatDateLong(localDateOf(entry.expiresAt, timeZone), locale),
            time: formatTime(entry.expiresAt, timeZone, locale),
          })}
        </p>
      )}
      <TextAreaField
        label={t("bookingControls.approval.message")}
        hint={t("bookingControls.approval.messageHint")}
        maxLength={CLIENT_MESSAGE_MAX}
        value={message}
        onChange={(event) => setMessage(event.target.value)}
      />
      {decide.isError && <ErrorState error={decide.error} />}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!online || decide.isPending}
          loading={decide.isPending && decide.variables === "accept"}
          onClick={() => decide.mutate("accept")}
        >
          {t("bookingControls.approval.accept")}
        </Button>
        <Button
          variant="secondary"
          disabled={!online || decide.isPending}
          loading={decide.isPending && decide.variables === "reject"}
          onClick={() => decide.mutate("reject")}
        >
          {t("bookingControls.approval.reject")}
        </Button>
      </div>
    </li>
  );
}
