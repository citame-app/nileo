import type {
  ClientListQuery,
  MeResponse,
  ReportSummaryQuery,
  ResourceOccupancy,
} from "@sob/contracts";
import { scheduleAccessScope } from "@sob/contracts";
import { type QueryClient, type QueryKey, queryOptions } from "@tanstack/react-query";
import { api } from "./api/instance";
import { clearPrivateQueryData } from "./private-queries";

/** SSE refreshes the web calendar; focus/interval remain the fallback when disconnected. */
export const CALENDAR_POLL_MS = 30_000;

export function calendarScope(session: MeResponse) {
  return scheduleAccessScope({
    userId: session.user.id,
    role: session.user.role,
    accessPreset: session.accessPreset,
    staffId: session.staffId,
    clientId: session.clientId,
  });
}

export const calendarResourceQueryKey = ["admin", "calendar", "resources"] as const;
export const calendarInboxQueryKey = ["calendar-inbox"] as const;
export const calendarInboxUserKey = (userId: string) => [...calendarInboxQueryKey, userId] as const;

export function clearCalendarInbox(queries: QueryClient, userId: string, failingKey?: QueryKey) {
  return clearPrivateQueryData(queries, calendarInboxUserKey(userId), failingKey);
}

const resourceSnapshotReceipts = new WeakMap<ResourceOccupancy, number>();

/** Browser-monotonic receipt time, including queries prefetched before the view opens. */
export function observeResourceSnapshot(snapshot: ResourceOccupancy): number {
  const known = resourceSnapshotReceipts.get(snapshot);
  if (known !== undefined) return known;
  const timestamp = performance.now();
  resourceSnapshotReceipts.set(snapshot, timestamp);
  return timestamp;
}

export interface CalendarParams {
  from: string;
  to: string;
  staffIds?: string[];
  accessScope?: string;
  resourceOccupancy?: "1";
}

export const calendarQuery = (params: CalendarParams, endpoints = api) =>
  queryOptions({
    queryKey: [
      ...(params.resourceOccupancy ? calendarResourceQueryKey : ["admin", "calendar"]),
      params.from,
      params.to,
      (params.staffIds ?? []).join(","),
      params.accessScope,
    ],
    queryFn: async ({ signal }) => {
      const data = await endpoints().admin.calendar(params, signal);
      if (typeof window !== "undefined" && data.resourceOccupancy)
        observeResourceSnapshot(data.resourceOccupancy);
      return data;
    },
    staleTime: params.resourceOccupancy ? 0 : 5_000,
    // Preserve the identity associated with the browser receipt timestamp.
    ...(params.resourceOccupancy ? { structuralSharing: false } : {}),
    refetchInterval: CALENDAR_POLL_MS,
    refetchOnWindowFocus: true,
  });

export const calendarEntryQueryKey = (id?: string) =>
  id ? (["admin", "calendar-entry", id] as const) : (["admin", "calendar-entry"] as const);

export const calendarEntryQuery = (id: string, accessScope?: string) =>
  queryOptions({
    queryKey: [...calendarEntryQueryKey(id), accessScope],
    queryFn: ({ signal }) => api().appointments.calendarEntry(id, signal),
    refetchInterval: CALENDAR_POLL_MS,
  });

/** How the signed-in person likes the calendar to open (`/me/calendar-preferences`). */
export const calendarPreferencesQuery = (userId: string) =>
  queryOptions({
    queryKey: ["me", "calendar-preferences", userId] as const,
    queryFn: ({ signal }) => api().calendarPreferences.get(signal),
    staleTime: 5 * 60_000,
  });

export const staffQuery = (endpoints = api) =>
  queryOptions({
    queryKey: ["admin", "staff"],
    queryFn: async ({ signal }) => (await endpoints().admin.staff.list(signal)).staff,
    staleTime: 30_000,
  });
export const adminStaffQuery = staffQuery();

export const teamShiftWeekKey = ["admin", "team-shifts"] as const;

export const adminServicesQuery = queryOptions({
  queryKey: ["admin", "services"],
  queryFn: async ({ signal }) => (await api().admin.services.list(signal)).services,
  staleTime: 30_000,
});

export const inventoryNumberingQueryKey = ["admin", "settings", "inventory-numbering"] as const;
export const inventoryNumberingQuery = queryOptions({
  queryKey: inventoryNumberingQueryKey,
  queryFn: () => api().admin.settings.inventoryNumbering(),
});

export const adminSettingsQuery = queryOptions({
  queryKey: ["admin", "settings"],
  queryFn: () => api().admin.settings.get(),
});

export const clientsQuery = (query: Partial<ClientListQuery>) =>
  queryOptions({
    queryKey: ["admin", "clients", query],
    queryFn: () => api().admin.clients.list(query),
    staleTime: 10_000,
    placeholderData: (previous) => previous,
  });

export const clientDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "client", id],
    queryFn: () => api().admin.clients.get(id),
  });

export const workingHoursQuery = (staffId: string) =>
  queryOptions({
    queryKey: ["admin", "working-hours", staffId],
    queryFn: () => api().admin.staff.workingHours(staffId),
  });

export const timeOffQuery = (staffId: string) =>
  queryOptions({
    queryKey: ["admin", "time-off", staffId],
    queryFn: async () => (await api().admin.staff.timeOff(staffId)).timeOff,
  });

export const reportQuery = (params: ReportSummaryQuery, viewerId?: string) =>
  queryOptions({
    queryKey: ["admin", "report", params, viewerId],
    queryFn: ({ signal }) => api().admin.reports(params, signal),
    staleTime: 15_000,
  });
