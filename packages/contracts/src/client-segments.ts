import { z } from "zod";
import { appointmentStatusSchema } from "./appointments";
import { clientTagsSchema } from "./client-controls";
import { idSchema, localDateSchema } from "./common";

/**
 * Automatic client groups computed by the server from visits, bookings, birthdays, gift cards,
 * passes and booking controls. Dates use the salon timezone.
 */
export const clientSegmentSchema = z.enum([
  /** First completed visit in the last 30 days. */
  "new",
  /** At least three completed visits in the last three months. */
  "loyal",
  /** Birthday today or in the next 6 days (7 calendar days). */
  "birthday",
  /** Visited before, but nothing booked or visited in the last N days (default 60). */
  "lapsed",
  /** No appointment that was not cancelled, ever. */
  "never_booked",
  /** A non-cancelled appointment starts today. */
  "today",
  /** Bought a gift card that still has an available balance. */
  "gift_card",
  /** Holds an active package or membership. */
  "pass",
  /** Online booking is blocked for the client. */
  "blocked",
]);
export type ClientSegment = z.infer<typeof clientSegmentSchema>;
export const CLIENT_SEGMENTS = clientSegmentSchema.options;
export const CLIENT_LAPSED_DAYS_DEFAULT = 60;
/** Explicit client lists and filtered selections are capped like a campaign audience. */
export const CLIENT_SELECTION_MAX = 10000;

/**
 * Shared client filter: the directory list, the "select all" id query and campaign audiences
 * all evaluate it on the server.
 */
export const clientFilterFields = {
  search: z.string().trim().max(100).optional(),
  tag: clientTagsSchema.element.optional(),
  segment: clientSegmentSchema.optional(),
  lapsedDays: z.coerce.number().int().min(1).max(3650).optional(),
  /** "Buscar por reservas": local dates (inclusive), service, professional and status. */
  bookedFrom: localDateSchema.optional(),
  bookedTo: localDateSchema.optional(),
  serviceId: idSchema.optional(),
  staffId: idSchema.optional(),
  appointmentStatus: appointmentStatusSchema.optional(),
};
const bookingRangeValid = (value: { bookedFrom?: string; bookedTo?: string }) =>
  !value.bookedFrom || !value.bookedTo || value.bookedFrom <= value.bookedTo;
export const clientFilterSchema = z
  .object(clientFilterFields)
  .strict()
  .refine(bookingRangeValid, { path: ["bookedTo"], message: "End date precedes start date" });
export type ClientFilter = z.infer<typeof clientFilterSchema>;

/** True when the filter narrows by a booking (any of the "Buscar por reservas" fields). */
export function clientFilterHasBookings(filter: ClientFilter) {
  return Boolean(
    filter.bookedFrom ||
    filter.bookedTo ||
    filter.serviceId ||
    filter.staffId ||
    filter.appointmentStatus,
  );
}

export const clientSegmentCountsSchema = z.object({
  lapsedDays: z.number().int().positive(),
  segments: z.array(z.object({ segment: clientSegmentSchema, count: z.number().int().min(0) })),
});
export type ClientSegmentCounts = z.infer<typeof clientSegmentCountsSchema>;

export const clientSegmentCountsQuerySchema = z.object({
  lapsedDays: clientFilterFields.lapsedDays,
});

export const clientIdsQuerySchema = z
  .object(clientFilterFields)
  .refine(bookingRangeValid, { path: ["bookedTo"], message: "End date precedes start date" });
export const clientIdsResponseSchema = z.object({
  /** Matching directory clients, at most CLIENT_SELECTION_MAX. */
  ids: z.array(idSchema),
  total: z.number().int().min(0),
});
export type ClientIdsResponse = z.infer<typeof clientIdsResponseSchema>;

/** Header figures of the client profile. */
export const clientLifetimeSchema = z.object({
  /** Completed visits (appointments of a shared visit count once). */
  visits: z.number().int().min(0),
  /** Net collected (payments minus refunds, excluding stored value); null without permission. */
  netCents: z.number().int().nullable(),
});
export type ClientLifetime = z.infer<typeof clientLifetimeSchema>;
