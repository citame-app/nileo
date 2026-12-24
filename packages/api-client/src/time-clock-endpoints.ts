import {
  type TimeClockCorrection,
  type TimeClockCreate,
  type TimeClockPunch,
  type TimeClockQuery,
  timeClockEntrySchema,
  timeClockListSchema,
  timeClockStatusSchema,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export function timeClockEndpoints(client: ApiClient) {
  return {
    status: (signal?: AbortSignal) =>
      client.get("/admin/time-clock", timeClockStatusSchema, { signal }),
    clockIn: (input: TimeClockPunch) =>
      client.post("/admin/time-clock/clock-in", input, timeClockEntrySchema),
    clockOut: (input: TimeClockPunch) =>
      client.post("/admin/time-clock/clock-out", input, timeClockEntrySchema),
    entries: (query: Omit<TimeClockQuery, "currency">, signal?: AbortSignal) =>
      client.get("/admin/time-clock/entries", timeClockListSchema, { query, signal }),
    create: (input: TimeClockCreate) =>
      client.post("/admin/time-clock/entries", input, timeClockEntrySchema),
    correct: (id: string, input: TimeClockCorrection) =>
      client.put(`/admin/time-clock/entries/${id}`, input, timeClockEntrySchema),
  };
}
