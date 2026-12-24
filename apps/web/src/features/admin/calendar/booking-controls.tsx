import { type CalendarAppointment, CLIENT_MESSAGE_MAX } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextAreaField } from "~/components/ui/select-field";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatTime, localDateOf } from "~/lib/format";
import { pendingApprovalsKey } from "./pending-approvals";

/**
 * Drawer section for the booking controls of one appointment: accept or reject a booking that is
 * pending confirmation, the overbooking mark and the other people of a group booking.
 */
export function AppointmentBookingControls({
  appointment,
  readOnly,
  onDecided,
}: {
  appointment: CalendarAppointment;
  readOnly: boolean;
  onDecided: () => void;
}) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const [message, setMessage] = useState("");
  const pending = appointment.status === "booked" && appointment.approvalState === "pending";
  const group = useQuery({
    queryKey: ["admin", "group-booking", appointment.groupBookingId],
    queryFn: ({ signal }) => api().appointments.group(appointment.groupBookingId ?? "", signal),
    enabled: Boolean(appointment.groupBookingId),
  });
  const decide = useMutation({
    mutationFn: (decision: "accept" | "reject") =>
      api().appointments.decideApproval(appointment.id, {
        version: appointment.version,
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
      onDecided();
    },
  });
  const others = (group.data?.appointments ?? []).filter((other) => other.id !== appointment.id);
  if (!pending && !appointment.overbooked && !appointment.groupBookingId) return null;
  return (
    <section className="space-y-3 rounded-lg border border-line p-3 text-sm">
      {appointment.overbooked && (
        <p className="font-medium text-danger-fg">{t("bookingControls.overbook.badge")}</p>
      )}
      {pending && (
        <div className="space-y-2">
          <h3 className="font-medium text-warning-fg">{t("bookingControls.approval.pending")}</h3>
          {appointment.approvalExpiresAt && (
            <p className="text-muted">
              {t("bookingControls.approval.expires", {
                date: formatDateLong(localDateOf(appointment.approvalExpiresAt, timeZone), locale),
                time: formatTime(appointment.approvalExpiresAt, timeZone, locale),
              })}
            </p>
          )}
          {!readOnly && (
            <>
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
            </>
          )}
        </div>
      )}
      {appointment.groupBookingId && (
        <div className="space-y-1">
          <h3 className="font-medium">
            {t("bookingControls.group.badge", {
              count: group.data?.appointments.length ?? others.length + 1,
            })}
          </h3>
          {group.isError && <ErrorState error={group.error} onRetry={() => void group.refetch()} />}
          <ul className="space-y-1">
            {others.map((other) => (
              <li key={other.id} className="text-muted">
                {other.clientName ?? "—"} · {formatTime(other.startsAt, timeZone, locale)} ·{" "}
                {other.services.map((service) => service.name).join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
