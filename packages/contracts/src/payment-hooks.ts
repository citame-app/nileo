import { z } from "zod";
import { idempotencyKeySchema, moneyCentsSchema } from "./commerce";
import { idSchema, instantSchema } from "./common";

/** Where Nileo sends a request: a public https address, checked again by the server. */
const endpointUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => {
    try {
      return ["https:", "http:"].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  }, "Write a complete address, such as https://example.com/charge");

/** Connection of a counter method with a card terminal, a cash machine or any other device. */
export const terminalConnectionSchema = z.object({
  url: z.string().nullable(),
  /** Signing secret; only in the answer that creates it. */
  secret: z.string().optional(),
});
export type TerminalConnection = z.infer<typeof terminalConnectionSchema>;
export const updateTerminalConnectionSchema = z.strictObject({
  url: endpointUrlSchema,
  /** Replaces the secret; the first connection always creates one. */
  rotateSecret: z.boolean().optional(),
});
export type UpdateTerminalConnection = z.infer<typeof updateTerminalConnectionSchema>;

export const hookTestResultSchema = z.object({
  ok: z.boolean(),
  status: z.number().int().nullable(),
  error: z.enum(["not_public", "unreachable", "timeout", "http"]).nullable(),
});
export type HookTestResult = z.infer<typeof hookTestResultSchema>;

export const terminalChargeStatusSchema = z.enum([
  "waiting",
  "approved",
  "declined",
  "cancelled",
  "expired",
  "failed",
  "unrecorded",
  "resolved",
]);
export type TerminalChargeStatus = z.infer<typeof terminalChargeStatusSchema>;
export const terminalChargeSchema = z.object({
  id: idSchema,
  checkoutId: idSchema,
  counterMethodId: idSchema,
  amountCents: moneyCentsSchema,
  status: terminalChargeStatusSchema,
  reference: z.string().nullable(),
  /** What the device said, or why the payment could not be recorded. */
  message: z.string().nullable(),
  paymentId: idSchema.nullable(),
  /** Set when one charge collects every receipt of a visit; `checkoutId` is then the first. */
  visitAppointmentId: idSchema.nullable().optional(),
  createdAt: instantSchema,
  expiresAt: instantSchema,
});
export type TerminalCharge = z.infer<typeof terminalChargeSchema>;
export const currentTerminalChargeSchema = z.object({ charge: terminalChargeSchema.nullable() });
export const startTerminalChargeSchema = z.strictObject({
  counterMethodId: idSchema,
  amountCents: moneyCentsSchema.refine((value) => value > 0),
  idempotencyKey: idempotencyKeySchema,
});
export type StartTerminalCharge = z.infer<typeof startTerminalChargeSchema>;
/** Sends the reviewed balance of a whole visit to the terminal in one charge. */
export const startVisitTerminalChargeSchema = z.strictObject({
  counterMethodId: idSchema,
  reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: idempotencyKeySchema,
});
export type StartVisitTerminalCharge = z.infer<typeof startVisitTerminalChargeSchema>;

/** The device's answer, in the response itself or later at the callback address. */
export const terminalOutcomeSchema = z.object({
  status: z.enum(["approved", "declined", "pending"]),
  /** When given it must match the amount that was asked for. */
  amountCents: moneyCentsSchema.optional(),
  reference: z.string().trim().max(120).nullish(),
  message: z.string().trim().max(300).nullish(),
});
export type TerminalOutcome = z.infer<typeof terminalOutcomeSchema>;

export const paymentHookEventSchema = z.enum(["payment.succeeded", "payment.refunded"]);
export type PaymentHookEvent = z.infer<typeof paymentHookEventSchema>;
const hookNameSchema = z.string().trim().min(1).max(60);
const hookEventsSchema = z
  .array(paymentHookEventSchema)
  .min(1)
  .refine((events) => new Set(events).size === events.length, "Events must be unique");
export const paymentHookDeliverySchema = z.object({
  id: idSchema,
  event: paymentHookEventSchema,
  status: z.enum(["pending", "delivered", "failed"]),
  attempts: z.number().int().nonnegative(),
  responseStatus: z.number().int().nullable(),
  error: z.string().nullable(),
  createdAt: instantSchema,
  nextAttemptAt: instantSchema.nullable(),
});
export type PaymentHookDelivery = z.infer<typeof paymentHookDeliverySchema>;
export const paymentHookSchema = z.object({
  id: idSchema,
  name: z.string(),
  url: z.string(),
  events: z.array(paymentHookEventSchema),
  enabled: z.boolean(),
  /** Signing secret; only in the answer that creates it. */
  secret: z.string().optional(),
  /** Newest first, a few at most. */
  deliveries: z.array(paymentHookDeliverySchema),
});
export type PaymentHook = z.infer<typeof paymentHookSchema>;
export const paymentHookListSchema = z.object({ hooks: z.array(paymentHookSchema) });
export const createPaymentHookSchema = z.strictObject({
  name: hookNameSchema,
  url: endpointUrlSchema,
  events: hookEventsSchema,
});
export type CreatePaymentHook = z.infer<typeof createPaymentHookSchema>;
export const updatePaymentHookSchema = z
  .strictObject({
    name: hookNameSchema,
    url: endpointUrlSchema,
    events: hookEventsSchema,
    enabled: z.boolean(),
    rotateSecret: z.literal(true),
  })
  .partial()
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: "Provide at least one change",
  });
export type UpdatePaymentHook = z.infer<typeof updatePaymentHookSchema>;
