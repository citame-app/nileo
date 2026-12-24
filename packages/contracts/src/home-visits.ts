import { z } from "zod";
import { idSchema } from "./common";

/**
 * Home visits: the salon travels to the client within zones matched by postcode. The travel
 * fee is added to the receipt and the travel time blocks the professional's agenda before and
 * after the visit, while the appointment keeps the time the professional arrives.
 */
export const HOME_VISIT_ZONES_MAX = 50;
export const HOME_VISIT_TRAVEL_MAX_MINUTES = 180;

/** Spanish postcode: five digits, 01 to 52 for the province. */
export const postcodeSchema = z
  .string()
  .trim()
  .regex(/^(0[1-9]|[1-4]\d|5[0-2])\d{3}$/, "Enter a five-digit Spanish postcode");
/** A full postcode or a prefix of it (`28` for a province, `280` for part of a city). */
export const postcodePrefixSchema = z
  .string()
  .trim()
  .regex(/^\d{2,5}$/, "Use 2 to 5 digits");

export const homeVisitZoneSchema = z.object({
  id: idSchema,
  name: z.string(),
  postcodes: z.array(z.string()),
  feeCents: z.number().int().min(0),
  travelMinutes: z.number().int().min(0),
  active: z.boolean(),
  sortOrder: z.number().int().min(0),
});
export type HomeVisitZone = z.infer<typeof homeVisitZoneSchema>;

export const upsertHomeVisitZoneSchema = z.object({
  name: z.string().trim().min(1).max(80),
  postcodes: z
    .array(postcodePrefixSchema)
    .min(1)
    .max(200)
    .transform((codes) => [...new Set(codes)]),
  feeCents: z.number().int().min(0).max(100_000),
  travelMinutes: z.number().int().min(0).max(HOME_VISIT_TRAVEL_MAX_MINUTES),
  active: z.boolean(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});
export type UpsertHomeVisitZone = z.infer<typeof upsertHomeVisitZoneSchema>;

export const homeVisitZonesSchema = z.object({
  zones: z.array(homeVisitZoneSchema),
  canManage: z.boolean(),
});
export type HomeVisitZones = z.infer<typeof homeVisitZonesSchema>;

/** Terms for one postcode, before booking. */
export const homeVisitQuoteSchema = z.object({
  postcode: z.string(),
  zoneName: z.string(),
  feeCents: z.number().int().min(0),
  travelMinutes: z.number().int().min(0),
});
export type HomeVisitQuote = z.infer<typeof homeVisitQuoteSchema>;

/** Where the client wants the visit. */
export const homeVisitRequestSchema = homeVisitQuoteSchema.partial().extend({
  address: z.string().trim().min(5).max(200),
  postcode: postcodeSchema,
});
export type HomeVisitRequest = z.infer<typeof homeVisitRequestSchema>;

export const homeVisitQuoteQuerySchema = z.object({ postcode: postcodeSchema });

/** Public summary: whether the salon travels at all, for the booking flow. */
export const homeVisitOfferSchema = z.object({ available: z.boolean() });

/** Frozen terms of a booked home visit. */
export const appointmentHomeVisitSchema = z.object({
  address: z.string(),
  postcode: z.string(),
  zoneName: z.string(),
  feeCents: z.number().int().min(0),
  travelMinutes: z.number().int().min(0),
});
export type AppointmentHomeVisit = z.infer<typeof appointmentHomeVisitSchema>;
