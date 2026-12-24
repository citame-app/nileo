import { z } from "zod";
import { idSchema, instantSchema, syncGenerationSchema } from "./common";

export const bookingPolicyTermsSchema = z.object({
  enabled: z.boolean(),
  depositKind: z.enum(["percent", "fixed"]),
  depositValue: z.number().int().min(1).max(999999999),
  holdMinutes: z.number().int().min(5).max(60),
  cancellationWindowMinutes: z.number().int().min(0).max(43200),
  lateCancellationBasisPoints: z.number().int().min(0).max(10000),
  noShowBasisPoints: z.number().int().min(0).max(10000),
  cloudContinuity: z
    .object({
      hours: z.number().int().min(0).max(24),
      margin: z.number().int().min(1).max(24),
      alerts: z.boolean(),
    })
    .optional(),
  cloudCashAllowed: z.boolean().optional(),
  trustedExempt: z.boolean(),
  /** Clients with at least this many completed visits count as trusted; null keeps it manual. */
  trustedAfterCompleted: z.number().int().min(1).max(1000).nullable().optional(),
});
export const bookingPolicySchema = bookingPolicyTermsSchema.extend({
  version: z.number().int().positive(),
});
export const bookingPolicyInputSchema = bookingPolicySchema
  .strict()
  .refine((p) => p.depositKind !== "percent" || p.depositValue <= 10000, {
    path: ["depositValue"],
    message: "Percentage cannot exceed 100%",
  });
export const reviewedBookingPolicySchema = z.object({
  generation: syncGenerationSchema,
  policy: bookingPolicySchema,
});
export type ReviewedBookingPolicy = z.infer<typeof reviewedBookingPolicySchema>;

export const reviewedBookingPolicyInputSchema = z.strictObject({
  generation: syncGenerationSchema,
  policy: bookingPolicyInputSchema,
});
export const bookingProtectionSchema = z.object({
  checkoutId: idSchema,
  state: z.enum(["pending", "confirmed", "waived", "completed", "cancelled", "expired", "no_show"]),
  depositCents: z.number().int().nonnegative(),
  policyVersion: z.number().int().positive(),
  expiresAt: instantSchema,
  cancellationCutoff: instantSchema,
  lateCancellationBasisPoints: z.number().int().nonnegative(),
  noShowBasisPoints: z.number().int().nonnegative(),
  feeCents: z.number().int().nonnegative(),
  refundDueCents: z.number().int().nonnegative(),
});
/** Operational deposit state safe to include in the calendar replica. */
export const appointmentDepositStatusSchema = bookingProtectionSchema
  .pick({ state: true, expiresAt: true, cancellationCutoff: true })
  .extend({
    attendanceBlock: z.enum(["pending_deposit", "closed_protection"]).optional(),
  });

export type BookingPolicy = z.infer<typeof bookingPolicySchema>;
export type BookingProtection = z.infer<typeof bookingProtectionSchema>;
