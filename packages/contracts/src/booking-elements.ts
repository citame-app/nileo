import { z } from "zod";
import { idSchema, instantSchema, localDateSchema, requiredTextSchema, LIMITS } from "./common.js";
import { hostedPaymentFormSchema, paymentProviderSchema } from "./hosted-payment.js";

const cents = z.int().nonnegative();
const currency = z.string().regex(/^[A-Z]{3}$/);
const timezone = z
  .string()
  .min(1)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  });
export const bookingCatalogSchema = z.strictObject({
  turnstileSiteKey: z.string().min(1).max(256).optional(),
  name: z.string().min(1),
  timezone,
  services: z.array(
    z.strictObject({
      id: idSchema,
      name: z.string(),
      description: z.string().nullable(),
      durationMinutes: z.int().positive(),
      priceCents: cents,
      currency,
    }),
  ),
  staff: z.array(
    z.strictObject({ id: idSchema, displayName: z.string(), serviceIds: z.array(idSchema) }),
  ),
});
export const bookingSlotQuerySchema = z.strictObject({
  serviceId: idSchema,
  date: localDateSchema,
  staffId: idSchema.optional(),
});
export const bookingAvailabilitySchema = z.strictObject({
  date: localDateSchema,
  timezone,
  slots: z.array(
    z.strictObject({ staffId: idSchema, startsAt: instantSchema, endsAt: instantSchema }),
  ),
});
export const bookingSelectionSchema = z.strictObject({
  serviceId: idSchema,
  staffId: idSchema,
  startsAt: instantSchema,
});
export const bookingMethodSchema = z.enum(["cash", "card", "bizum"]);
const review = z.string().regex(/^[a-f0-9]{64}$/);
export const bookingQuoteSchema = z.strictObject({
  totalCents: cents,
  currency,
  dueNowCents: cents,
  methods: z.array(bookingMethodSchema),
  provider: paymentProviderSchema.nullable(),
  approvalRequired: z.boolean(),
  policy: z
    .strictObject({
      version: z.int().positive(),
      holdMinutes: z.int().positive(),
      cancellationWindowMinutes: z.int().nonnegative(),
      lateCancellationBasisPoints: z.int().min(0).max(10000),
      noShowBasisPoints: z.int().min(0).max(10000),
    })
    .nullable(),
  review,
});
export const bookingCodeRequestSchema = z.strictObject({
  turnstileToken: z.string().min(1).max(2048).optional(),
  email: z.email().max(LIMITS.email).toLowerCase(),
  name: requiredTextSchema(LIMITS.name).refine((v) => !/[\p{Cc}]/u.test(v)),
  locale: z.enum(["es", "en"]),
});
export const bookingChallengeSchema = z.strictObject({ challengeId: idSchema });
export const bookingCodeVerificationSchema = bookingChallengeSchema.extend({
  code: z.string().regex(/^\d{6}$/),
});
export const bookingTokenSchema = z.strictObject({
  token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
});
export const bookingSubmissionSchema = bookingSelectionSchema.extend({
  requestId: idSchema,
  method: bookingMethodSchema,
  review,
  accepted: z.boolean().refine(Boolean),
});
export const bookingResultSchema = z
  .strictObject({
    id: idSchema,
    startsAt: instantSchema,
    state: z.enum(["confirmed", "approval", "payment", "paid", "cancelled", "failed"]),
    form: hostedPaymentFormSchema.nullable(),
  })
  .refine((result) => !result.form || result.state === "payment");
export type BookingCatalog = z.infer<typeof bookingCatalogSchema>;
export type BookingSlotQuery = z.infer<typeof bookingSlotQuerySchema>;
export type BookingAvailability = z.infer<typeof bookingAvailabilitySchema>;
export type BookingSelection = z.infer<typeof bookingSelectionSchema>;
export type BookingMethod = z.infer<typeof bookingMethodSchema>;
export type BookingQuote = z.infer<typeof bookingQuoteSchema>;
export type BookingCodeRequest = z.infer<typeof bookingCodeRequestSchema>;
export type BookingCodeVerification = z.infer<typeof bookingCodeVerificationSchema>;
export type BookingSubmission = z.infer<typeof bookingSubmissionSchema>;
export type BookingResult = z.infer<typeof bookingResultSchema>;
