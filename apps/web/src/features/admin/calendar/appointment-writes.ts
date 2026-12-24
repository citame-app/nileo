import type { Appointment, AppointmentContextUpdate, CancellationReason } from "@sob/contracts";
import { type Mutation, type QueryClient, useMutationState } from "@tanstack/react-query";
import { useMemo } from "react";
import { api } from "~/lib/api/instance";

export type MoveRequest = Pick<Appointment, "staffId" | "startsAt">;
export type CalendarMove = {
  appointment: Pick<Appointment, "id" | "version" | "staffId" | "startsAt" | "endsAt">;
  to: MoveRequest;
  override: boolean;
  includeStaff?: boolean;
};

export type CalendarStatusChange = {
  appointment: Pick<Appointment, "id" | "version">;
  status: "completed" | "no_show" | "cancelled";
  /** With `status: "cancelled"`: why, and an optional message for the client. */
  cancellation?: { reason?: CancellationReason; note?: string };
};

export type CalendarNoteChange = {
  appointment: Pick<Appointment, "id" | "version">;
  notes: string;
};

export type CalendarServiceContextChange = {
  appointment: Pick<Appointment, "id" | "version">;
  context: Omit<AppointmentContextUpdate, "appointmentVersion">;
};

type CalendarWrite =
  CalendarMove | CalendarStatusChange | CalendarNoteChange | CalendarServiceContextChange;

export const calendarWriteKey = ["appointments", "calendar-write"] as const;
const writeFilter = { mutationKey: calendarWriteKey, exact: true };

// Writers sharing this key use a reviewed appointment command.
const requestFor = (mutation: Mutation) => mutation.state.variables as CalendarWrite;

export function usePendingCalendarWrites() {
  const pending = useMutationState({
    filters: { ...writeFilter, status: "pending" },
    select: requestFor,
  });
  return useMemo(() => new Map(pending.map((write) => [write.appointment.id, write])), [pending]);
}

export function startCalendarWrite<Write extends CalendarWrite>(
  client: QueryClient,
  write: Write,
  submit: (write: Write) => void,
) {
  if (
    client.isMutating({
      ...writeFilter,
      predicate: (mutation) => requestFor(mutation).appointment.id === write.appointment.id,
    })
  )
    return;
  submit(write);
}

export function persistCalendarMove({ appointment, to, override, includeStaff }: CalendarMove) {
  return api().appointments.update(appointment.id, {
    version: appointment.version,
    startsAt: to.startsAt,
    ...(includeStaff || to.staffId !== appointment.staffId ? { staffId: to.staffId } : {}),
    ...(override ? { override: true } : {}),
  });
}

export function isLocalCalendarWrite(
  client: QueryClient,
  appointment: Pick<Appointment, "id" | "version" | "staffId" | "startsAt" | "status">,
  kind: "rescheduled" | "cancelled",
) {
  return client
    .getMutationCache()
    .findAll(writeFilter)
    .some((mutation) => {
      const { status, data } = mutation.state;
      const write = requestFor(mutation);
      if (write.appointment.id !== appointment.id || (status !== "pending" && status !== "success"))
        return false;
      const committed = status === "success" ? (data as Appointment) : undefined;
      if ((committed?.version ?? write.appointment.version + 1) !== appointment.version)
        return false;
      if ("status" in write)
        return kind === "cancelled" && committed?.status === appointment.status;
      return (
        "to" in write &&
        kind === "rescheduled" &&
        (committed?.staffId ?? write.to.staffId) === appointment.staffId &&
        Date.parse(committed?.startsAt ?? write.to.startsAt) === Date.parse(appointment.startsAt)
      );
    });
}

/** Mutation key of the "New appointment" form, so live updates can recognise its own bookings. */
export const calendarCreateKey = ["calendar", "create-appointment"] as const;
const localCreations = new Set<string>();

/** Remember appointments this tab created; the live stream then stays quiet about them. */
export function rememberLocalCreation(ids: Iterable<string>) {
  for (const id of ids) localCreations.add(id);
  while (localCreations.size > 200) {
    const first = localCreations.values().next().value;
    if (first === undefined) break;
    localCreations.delete(first);
  }
}

/** A "new appointment" event caused by this tab: one it created, or one still being created. */
export function isLocalCalendarCreation(client: QueryClient, appointment: Pick<Appointment, "id">) {
  return (
    localCreations.has(appointment.id) || client.isMutating({ mutationKey: calendarCreateKey }) > 0
  );
}
