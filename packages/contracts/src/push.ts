import { z } from "zod";
import { idSchema, instantSchema } from "./common";
import { calendarNoticeKindSchema } from "./notifications";

/**
 * Push notifications of the Nileo app (ADR 0033): staff and owner devices register a token and
 * receive the staff inbox notices they chose. Clients cannot register devices.
 */
export const PUSH_PLATFORMS = ["ios", "android", "macos", "windows", "linux"] as const;
export const pushPlatformSchema = z.enum(PUSH_PLATFORMS);
export type PushPlatform = z.infer<typeof pushPlatformSchema>;

export const PUSH_PROVIDERS = ["fcm", "apns"] as const;
export const pushProviderSchema = z.enum(PUSH_PROVIDERS);
export type PushProvider = z.infer<typeof pushProviderSchema>;

/** Platforms each provider can reach. Windows and Linux have no provider yet. */
export const PUSH_PROVIDER_PLATFORMS: Record<PushProvider, readonly PushPlatform[]> = {
  fcm: ["android", "ios", "macos"],
  apns: ["ios", "macos"],
};

/** FCM registration tokens: URL-safe base64 plus `:` (for example `cXk...:APA91b...`). */
export const FCM_TOKEN_PATTERN = /^[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*$/;
/** APNs device tokens: hexadecimal bytes, 32 today, up to 100 per Apple. */
export const APNS_TOKEN_PATTERN = /^(?:[0-9a-fA-F]{2}){32,100}$/;

/** Language of the notification text. `es` and the former `es-AR` mean Spain Spanish. */
export const pushLocaleSchema = z
  .enum(["en", "es-ES", "es", "es-AR"])
  .transform((locale): "en" | "es-ES" => (locale === "en" ? "en" : "es-ES"));

export const pushDeviceInputSchema = z
  .strictObject({
    platform: pushPlatformSchema,
    provider: pushProviderSchema,
    token: z.string().trim(),
    locale: pushLocaleSchema,
    /** The `deviceId` from `/api/auth/app/link`; revoking that device stops its pushes. */
    appDeviceId: idSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (!PUSH_PROVIDER_PLATFORMS[value.provider].includes(value.platform))
      ctx.addIssue({
        code: "custom",
        path: ["provider"],
        message: `${value.provider} cannot reach ${value.platform} devices`,
      });
    const valid =
      value.provider === "fcm"
        ? value.token.length >= 64 &&
          value.token.length <= 4096 &&
          FCM_TOKEN_PATTERN.test(value.token)
        : APNS_TOKEN_PATTERN.test(value.token);
    if (!valid)
      ctx.addIssue({
        code: "custom",
        path: ["token"],
        message: `Not a valid ${value.provider === "fcm" ? "FCM registration" : "APNs device"} token`,
      });
  })
  .transform((value) => ({
    ...value,
    // APNs tokens are hexadecimal; one spelling keeps the per-provider uniqueness meaningful.
    token: value.provider === "apns" ? value.token.toLowerCase() : value.token,
  }));
export type PushDeviceInput = z.infer<typeof pushDeviceInputSchema>;

/** A registered device as its owner sees it. The token is never echoed back. */
export const pushDeviceSchema = z.object({
  id: idSchema,
  platform: pushPlatformSchema,
  provider: pushProviderSchema,
  locale: z.enum(["en", "es-ES"]),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  lastSeenAt: instantSchema,
  /** Set when the provider reported the token as invalid; registering again re-enables it. */
  disabledAt: instantSchema.nullable(),
});
export type PushDevice = z.infer<typeof pushDeviceSchema>;

export const pushDeviceListSchema = z.object({ devices: z.array(pushDeviceSchema) });
export type PushDeviceList = z.infer<typeof pushDeviceListSchema>;

export const PUSH_NOTICE_KINDS = calendarNoticeKindSchema.options;
export type PushNoticeKind = z.infer<typeof calendarNoticeKindSchema>;

/** Which inbox notice kinds reach the user's devices. Every kind is on by default. */
export const pushPreferencesSchema = z.object({
  kinds: z.object({ new: z.boolean(), rescheduled: z.boolean(), cancelled: z.boolean() }),
});
export type PushPreferences = z.infer<typeof pushPreferencesSchema>;

export const updatePushPreferencesSchema = z.strictObject({
  kinds: z
    .strictObject({
      new: z.boolean(),
      rescheduled: z.boolean(),
      cancelled: z.boolean(),
    })
    .partial()
    .refine((kinds) => Object.keys(kinds).length > 0, "Choose at least one kind"),
});
export type UpdatePushPreferences = z.infer<typeof updatePushPreferencesSchema>;

/** Which providers this server can deliver through. Both false: push is off. */
export const pushStatusSchema = z.object({ fcm: z.boolean(), apns: z.boolean() });
export type PushStatus = z.infer<typeof pushStatusSchema>;

/**
 * The `data` map of every push (all values are strings, as FCM requires). It carries ids only;
 * the app fetches anything else through the API.
 */
export const pushDataSchema = z.object({
  type: z.literal("calendar_notice"),
  kind: calendarNoticeKindSchema,
  noticeId: idSchema,
  appointmentId: idSchema,
});
export type PushData = z.infer<typeof pushDataSchema>;
