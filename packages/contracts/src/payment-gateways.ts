import { z } from "zod";
import { paymentProviderSchema } from "./commerce";

const environment = z.enum(["test", "live"]);
const active = paymentProviderSchema.or(z.literal("none"));
const revision = z.number().int().min(0).max(2_147_483_647);
const addonSecret = z.string().regex(/^[\x21-\x7e]{1,128}$/);

export const paymentGatewayCredentialsSchema = z.discriminatedUnion("provider", [
  z
    .strictObject({
      provider: z.literal("stripe"),
      secretKey: z
        .string()
        .max(512)
        .regex(/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/),
      webhookSecret: z
        .string()
        .max(512)
        .regex(/^whsec_[A-Za-z0-9+/=_-]{16,}$/),
      publishableKey: z
        .string()
        .max(512)
        .regex(/^pk_(test|live)_[A-Za-z0-9]{8,}$/)
        .optional(),
      linkEnabled: z.boolean().optional(),
    })
    .refine(
      ({ publishableKey, secretKey, linkEnabled }) =>
        publishableKey ? publishableKey.split("_")[1] === secretKey.split("_")[1] : !linkEnabled,
      {
        path: ["publishableKey"],
        message: "Use a publishable key from the same Stripe environment",
      },
    ),
  z.strictObject({
    provider: z.literal("redsys"),
    environment,
    merchantCode: z.string().regex(/^\d{9}$/),
    terminal: z.string().regex(/^\d{1,3}$/),
    secret: z
      .string()
      .regex(/^[\x20-\x7e]{1,256}$/)
      .regex(/\S/),
    bizumEnabled: z.boolean(),
  }),
  z.strictObject({
    provider: z.literal("addon"),
    environment,
    merchantId: z.string().regex(/^[A-Za-z0-9._-]{1,50}$/),
    account: z.string().regex(/^[A-Za-z0-9._-]{1,30}$/),
    sharedSecret: addonSecret,
    rebatePassword: addonSecret.optional(),
  }),
]);
export type PaymentGatewayCredentials = z.infer<typeof paymentGatewayCredentialsSchema>;

export const paymentGatewayUpdateSchema = z
  .strictObject({
    revision,
    active,
    credentials: paymentGatewayCredentialsSchema.optional(),
    confirmLive: z.boolean().optional(),
  })
  .refine(({ active, credentials }) => !credentials || credentials.provider === active, {
    path: ["credentials"],
    message: "Credentials must match the selected provider",
  });
export type PaymentGatewayUpdate = z.infer<typeof paymentGatewayUpdateSchema>;

export const paymentGatewaySettingsSchema = z.strictObject({
  revision,
  active,
  providers: z.array(
    z.strictObject({
      provider: paymentProviderSchema,
      source: z.enum(["environment", "dashboard", "none"]),
      environment: environment.nullable(),
      notificationUrl: z.url({ protocol: /^https?$/ }),
    }),
  ),
});
export type PaymentGatewaySettings = z.infer<typeof paymentGatewaySettingsSchema>;

export const paymentGatewayCheckSchema = z.strictObject({
  provider: paymentProviderSchema,
  environment,
  verification: z.enum(["local", "remote"]),
});
export type PaymentGatewayCheck = z.infer<typeof paymentGatewayCheckSchema>;
