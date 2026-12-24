import type {
  Appointment,
  AppointmentStatus,
  CalendarAppointment,
  CancellationReason,
} from "@sob/contracts";
import type { TranslationKey } from "~/i18n";
import type { NewAppointmentInitial } from "./new-appointment";

export const appointmentStatuses = ["booked", "completed", "no_show", "cancelled"] as const;

export interface AppointmentFilters {
  /** Shown statuses; empty means every status, cancelled ones only with `showCancelled`. */
  statuses: AppointmentStatus[];
  showCancelled: boolean;
  payment: "all" | "paid" | "unpaid";
  /** Whether the client picked the professional or the booking was assigned automatically. */
  staffChoice: "all" | "requested" | "automatic";
}

export const DEFAULT_APPOINTMENT_FILTERS: AppointmentFilters = {
  statuses: [],
  showCancelled: false,
  payment: "all",
  staffChoice: "all",
};

type Badged = Pick<CalendarAppointment, "serviceBadges">;

/** Every service is paid. Without billing badges an appointment counts as unpaid. */
export const isPaid = ({ serviceBadges }: Badged) =>
  Boolean(serviceBadges?.length) && (serviceBadges ?? []).every((badge) => badge.paid);

/** The client chose this professional for at least one service. */
export const isRequested = ({ serviceBadges }: Badged) =>
  (serviceBadges ?? []).some((badge) => badge.requested);

export function matchesAppointmentFilters(
  appointment: Badged & Pick<CalendarAppointment, "status">,
  filters: AppointmentFilters,
): boolean {
  if (filters.statuses.length > 0) {
    if (!filters.statuses.includes(appointment.status)) return false;
  } else if (appointment.status === "cancelled" && !filters.showCancelled) return false;
  if (filters.payment !== "all" && isPaid(appointment) !== (filters.payment === "paid"))
    return false;
  if (
    filters.staffChoice !== "all" &&
    isRequested(appointment) !== (filters.staffChoice === "requested")
  )
    return false;
  return true;
}

export const cancellationReasons: readonly CancellationReason[] = [
  "client_request",
  "salon_issue",
  "staff_unavailable",
  "duplicate",
  "other",
];

export const cancellationReasonKey = (reason: CancellationReason): TranslationKey =>
  `calendar.cancelReason.${reason}`;

/** "Book again": the same client, services and professional, on the date being viewed. */
export function rebookInitial(
  appointment: Pick<Appointment, "clientId" | "staffId" | "services"> & { clientName?: string },
  date: string,
): NewAppointmentInitial {
  return {
    date,
    staffId: appointment.staffId,
    clientId: appointment.clientId,
    ...(appointment.clientName ? { clientName: appointment.clientName } : {}),
    serviceIds: appointment.services.flatMap((s) => (s.serviceId ? [s.serviceId] : [])),
  };
}
