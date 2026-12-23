import { z } from "zod";
/** Online providers. A payment keeps the provider that holds its order, for refunds. */
export const paymentProviderSchema = z.enum(["redsys", "stripe", "addon"]);
export type PaymentProvider = z.infer<typeof paymentProviderSchema>;
/** Hosted payment pages the browser may be sent to: nothing else is ever followed. */
export const HOSTED_PAYMENT_POST_ACTIONS = [
  "https://sis.redsys.es/sis/realizarPago",
  "https://sis-t.redsys.es:25443/sis/realizarPago",
  "https://hpp.addonpayments.com/pay",
  "https://hpp.sandbox.addonpayments.com/pay",
] as const;
const hostedFieldsSchema = z
  .record(z.string().regex(/^[A-Za-z0-9_]{1,64}$/), z.string().max(8192))
  .refine((fields) => Object.keys(fields).length <= 40);
export const hostedPaymentFormSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("POST"),
    action: z.enum(HOSTED_PAYMENT_POST_ACTIONS),
    fields: hostedFieldsSchema,
  }),
  z.object({
    method: z.literal("GET"),
    action: z
      .string()
      .max(2048)
      .regex(/^https:\/\/checkout\.stripe\.com\/[^\s"'<>]+$/),
    fields: z.object({}).strict(),
  }),
]);
export type HostedPaymentForm = z.infer<typeof hostedPaymentFormSchema>;
