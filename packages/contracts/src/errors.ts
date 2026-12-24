import { z } from "zod";

export const errorCodeSchema = z.enum([
  "validation_error",
  "unauthorized",
  "forbidden",
  "not_found",
  "slot_taken",
  "version_conflict",
  "invalid_state",
  "promotion_timing_mismatch",
  "booking_promotion_changed",
  "peak_price_changed",
  "client_merged",
  "storage_limit",
  "intake_required",
  "booking_intent_conflict",
  "sync_generation_changed",
  "online_booking_paused",
  /** A staff member (or client) cannot be deactivated while they still have upcoming bookings. */
  "has_future_appointments",
  /** The requested time is outside working hours, during time off, or breaks the notice window. */
  "slot_unavailable",
  "rate_limited",
  "payment_unavailable",
  "email_unavailable",
  /**
   * The database could not take a lock in time (a burst of bookings or a slow disk). Nothing was
   * written, so the same request can be sent again after `Retry-After`.
   */
  "busy",
  "internal_error",
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** Stable error envelope returned by every non-2xx API response. */
export const errorResponseSchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    message: z.string(),
  }),
});

export type ErrorResponse = z.infer<typeof errorResponseSchema>;

/** HTTP status for each error code. Shared so every transport maps errors the same way. */
export const errorStatus = {
  validation_error: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  slot_taken: 409,
  version_conflict: 409,
  invalid_state: 409,
  promotion_timing_mismatch: 409,
  booking_promotion_changed: 409,
  peak_price_changed: 409,
  client_merged: 409,
  storage_limit: 409,
  intake_required: 409,
  booking_intent_conflict: 409,
  sync_generation_changed: 409,
  online_booking_paused: 409,
  has_future_appointments: 409,
  slot_unavailable: 409,
  rate_limited: 429,
  payment_unavailable: 503,
  email_unavailable: 503,
  busy: 503,
  internal_error: 500,
} as const satisfies Record<ErrorCode, number>;
