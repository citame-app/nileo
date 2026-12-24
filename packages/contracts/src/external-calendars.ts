import { z } from "zod";
import { idSchema, instantSchema } from "./common";

/**
 * A staff member's own calendar (Google Calendar, iCloud or any iCal address) whose busy
 * times block online booking as read-only time off. The secret address is never returned.
 */
export const EXTERNAL_CALENDARS_PER_STAFF = 3;
export const externalCalendarErrorSchema = z.enum([
  "unreachable",
  "not_public",
  "not_calendar",
  "too_large",
  "rejected",
  /** The other centre of the chain no longer has a professional with that email. */
  "not_found",
]);
export type ExternalCalendarError = z.infer<typeof externalCalendarErrorSchema>;

export const externalCalendarSchema = z.object({
  id: idSchema,
  staffId: idSchema,
  label: z.string(),
  host: z.string(),
  lastSyncedAt: instantSchema.nullable(),
  lastAttemptAt: instantSchema.nullable(),
  lastError: externalCalendarErrorSchema.nullable(),
  /** Busy times currently copied into the calendar. */
  busyCount: z.number().int().nonnegative(),
  /** Upcoming appointments that overlap a copied busy time. */
  conflicts: z.number().int().nonnegative(),
  /** Set when the busy times are this professional's appointments in another centre of the chain. */
  chainCentreId: idSchema.nullable().optional(),
});
export type ExternalCalendar = z.infer<typeof externalCalendarSchema>;

export const externalCalendarsSchema = z.object({
  calendars: z.array(externalCalendarSchema),
  canManage: z.boolean(),
});
export type ExternalCalendars = z.infer<typeof externalCalendarsSchema>;

export const connectExternalCalendarSchema = z.object({
  label: z.string().trim().min(1).max(60),
  url: z
    .string()
    .trim()
    .max(2000)
    .regex(/^(https|webcal):\/\//i, "Use the calendar's https:// or webcal:// address"),
});
export type ConnectExternalCalendar = z.infer<typeof connectExternalCalendarSchema>;

/** The same professional's appointments in another centre of the chain, matched by email. */
export const connectChainCalendarSchema = z.object({
  centreId: idSchema,
  email: z.email().max(254),
});
export type ConnectChainCalendar = z.infer<typeof connectChainCalendarSchema>;
