import { z } from "zod";

const weekdaysSchema = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((days) => new Set(days).size === days.length);

/**
 * One Happy Hours window: local weekdays, a start-time range and its own discount (basis points
 * for percentage offers, cents for fixed ones).
 */
export const promotionWindowSchema = z
  .object({
    weekdays: weekdaysSchema,
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(1).max(1440),
    value: z.number().int().positive().max(100000000),
  })
  .strict()
  .refine((value) => value.startMinute < value.endMinute, {
    path: ["endMinute"],
    message: "End must follow the start on the same day",
  });
export type PromotionWindow = z.infer<typeof promotionWindowSchema>;
export const PROMOTION_WINDOWS_MAX = 21;

/**
 * Salon-local appointment start; an overnight offer needs two explicit windows. The top-level
 * weekdays and minutes describe the first window for older clients; `windows`, when present, is
 * the complete weekly schedule and each window carries its own discount.
 */
export const promotionTimingSchema = z
  .object({
    weekdays: weekdaysSchema,
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(1).max(1440),
    lastMinuteHours: z.number().int().min(1).max(168).nullable(),
    windows: z.array(promotionWindowSchema).min(1).max(PROMOTION_WINDOWS_MAX).optional(),
  })
  .strict()
  .refine((value) => value.startMinute < value.endMinute, {
    path: ["endMinute"],
    message: "End must follow the start on the same day",
  });
export type PromotionTiming = z.infer<typeof promotionTimingSchema>;
export const appointmentPromotionTimingSchema = z.object({
  timing: promotionTimingSchema,
  timeZone: z.string().min(1).max(100),
});

/** Keeps the legacy single-window fields in step with the first window of the schedule. */
export function normalizePromotionTiming(timing: PromotionTiming): PromotionTiming {
  const [first] = timing.windows ?? [];
  if (!first) return timing;
  return {
    ...timing,
    weekdays: first.weekdays,
    startMinute: first.startMinute,
    endMinute: first.endMinute,
  };
}
