import {
  type ConnectChainCalendar,
  type ConnectExternalCalendar,
  externalCalendarsSchema,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export const externalCalendarsKey = (staffId: string) => ["admin", "external-calendars", staffId];

export function externalCalendarEndpoints(client: ApiClient) {
  const base = (staffId: string) => `/admin/staff-calendars/${staffId}`;
  return {
    list: (staffId: string, signal?: AbortSignal) =>
      client.get(base(staffId), externalCalendarsSchema, { signal }),
    connect: (staffId: string, input: ConnectExternalCalendar) =>
      client.post(base(staffId), input, externalCalendarsSchema),
    connectChain: (staffId: string, input: ConnectChainCalendar) =>
      client.post(`${base(staffId)}/chain`, input, externalCalendarsSchema),
    refresh: (staffId: string, id: string) =>
      client.post(`${base(staffId)}/${id}/refresh`, {}, externalCalendarsSchema),
    remove: (staffId: string, id: string) =>
      client.delete(`${base(staffId)}/${id}`, externalCalendarsSchema),
  };
}
