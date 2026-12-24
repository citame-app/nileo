import { z } from "zod";
const fields = {
  revision: z.int().nonnegative(),
  enabled: z.boolean(),
  siteKey: z
    .string()
    .trim()
    .max(256)
    .regex(/^[A-Za-z0-9_-]*$/),
};
export const bookingAccessUpdateSchema = z.strictObject({
  ...fields,
  origins: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(512)
        .regex(/^https:\/\/[^\s\\/?#@*%,]+\/?$/i),
    )
    .max(50)
    .nullable(),
  secret: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
export const bookingAccessViewSchema = z.strictObject({
  ...fields,
  serverOrigins: z.array(z.string()),
  origins: z.array(z.string()),
  fromEnvironment: z.boolean(),
  hasSecret: z.boolean(),
});
export type BookingAccessUpdate = z.infer<typeof bookingAccessUpdateSchema>;
export type BookingAccessView = z.infer<typeof bookingAccessViewSchema>;
