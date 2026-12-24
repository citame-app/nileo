import { z } from "zod";
import {
  appointmentStatusSchema,
  approvalStateSchema,
  createAppointmentBaseSchema,
} from "./appointments";
import { idSchema, instantSchema, localDateSchema } from "./common";

export const INTEGRATION_SCOPES = [
  "catalog:read",
  "bookings:read",
  "bookings:write",
  "chain:read",
  "chain:sign-in",
  "chain:staff",
  "chain:stock",
  "chain:clients",
  "chain:redeem",
] as const;
export const integrationScopeSchema = z.enum(INTEGRATION_SCOPES);
export type IntegrationScope = z.infer<typeof integrationScopeSchema>;

export const INTEGRATION_KEY_PREFIX = "ctm_";

export const apiKeyInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(integrationScopeSchema).min(1).max(INTEGRATION_SCOPES.length),
  expiresAt: instantSchema.nullable().optional(),
});
export type ApiKeyInput = z.infer<typeof apiKeyInputSchema>;

export const apiKeySchema = z.object({
  id: idSchema,
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(integrationScopeSchema),
  createdAt: instantSchema,
  expiresAt: instantSchema.nullable(),
  lastUsedAt: instantSchema.nullable(),
  revokedAt: instantSchema.nullable(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;
export const apiKeyListSchema = z.object({ keys: z.array(apiKeySchema) });
/** The only response that ever carries the secret. */
export const createdApiKeySchema = apiKeySchema.extend({ secret: z.string() });
export type CreatedApiKey = z.infer<typeof createdApiKeySchema>;

const phoneSchema = z
  .string()
  .max(32)
  .describe("Phone number, with country code (+34...) or a 9 digit Spanish number.");

export const integrationBookingSchema = z.object({
  name: z.string().trim().min(1).max(120).describe("Name of the person the booking is for."),
  phone: phoneSchema.optional(),
  serviceIds: createAppointmentBaseSchema.shape.serviceIds,
  staffId: idSchema.optional().describe("Omit to book whoever is free at that time."),
  startsAt: instantSchema.describe("A start instant returned by find_availability."),
  requestId: idSchema.describe("A UUID you generate once per booking, so retries are safe."),
  peakPriceReview: createAppointmentBaseSchema.shape.peakPriceReview.describe(
    "Copy review from quote_appointment_price after the customer accepts the price.",
  ),
  priceTermsAccepted: createAppointmentBaseSchema.shape.priceTermsAccepted.describe(
    "True only after the customer accepts that variable prices are settled at the salon.",
  ),
});
export type IntegrationBooking = z.infer<typeof integrationBookingSchema>;

export const integrationPhoneSchema = z.object({ phone: phoneSchema.optional() });
export const integrationCancelSchema = integrationPhoneSchema.extend({ appointmentId: idSchema });
export const integrationQuoteSchema = z.object({
  serviceIds: createAppointmentBaseSchema.shape.serviceIds,
  startsAt: instantSchema,
  /** Only when the caller asks for that professional, who may charge their own price. */
  staffId: idSchema.optional(),
});
export const integrationAvailabilitySchema = z.object({
  date: localDateSchema.describe("Calendar day in the salon's timezone, YYYY-MM-DD."),
  serviceIds: createAppointmentBaseSchema.shape.serviceIds,
  staffId: idSchema.optional(),
});

/** What an integration learns about an appointment: never the person's name, notes or contacts. */
export const integrationAppointmentSchema = z.object({
  id: idSchema,
  status: appointmentStatusSchema,
  approvalState: approvalStateSchema.optional(),
  approvalExpiresAt: instantSchema.optional(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  staffName: z.string(),
  services: z.array(
    z.object({
      name: z.string(),
      priceCents: z.number().int(),
      currency: z.string(),
      sourceUnpriced: z.literal(true).optional(),
    }),
  ),
});
export type IntegrationAppointment = z.infer<typeof integrationAppointmentSchema>;
