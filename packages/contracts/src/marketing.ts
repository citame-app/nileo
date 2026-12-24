import { z } from "zod";
import { clientTagsSchema } from "./client-controls";
import { rasterImageBase64Schema } from "./client-photos";
import { CLIENT_SELECTION_MAX, clientFilterSchema } from "./client-segments";
import { idSchema, instantSchema, pageInfoSchema } from "./common";

export const marketingChannelSchema = z.enum(["email", "sms", "optimized"]);
export const marketingTriggerSchema = z.enum([
  "manual",
  "first_visit",
  "inactive",
  "birthday",
  "annual",
]);
/** Local delivery slots in the salon timezone: 09-12, 16-19 and 19-21. */
export const campaignSendWindowSchema = z.enum(["morning", "afternoon", "evening"]);
export type CampaignSendWindow = z.infer<typeof campaignSendWindowSchema>;
export const CAMPAIGN_SEND_WINDOWS: Record<CampaignSendWindow, { from: number; to: number }> = {
  morning: { from: 9, to: 12 },
  afternoon: { from: 16, to: 19 },
  evening: { from: 19, to: 21 },
};
/** A yearly date: a fixed day, or the nth (or last, -1) ISO weekday of a month. */
export const campaignAnnualRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("date"),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
  }),
  z.strictObject({
    kind: z.literal("weekday"),
    month: z.number().int().min(1).max(12),
    /** ISO weekday, 1 = Monday ... 7 = Sunday. */
    weekday: z.number().int().min(1).max(7),
    nth: z.union([z.literal(-1), z.number().int().min(1).max(5)]),
  }),
]);
export type CampaignAnnualRule = z.infer<typeof campaignAnnualRuleSchema>;

/** The date the rule falls on in a year, or null when it does not exist (5th Monday, 31 June). */
export function annualRuleDate(
  rule: CampaignAnnualRule,
  year: number,
): { month: number; day: number } | null {
  const daysIn = new Date(Date.UTC(year, rule.month, 0)).getUTCDate();
  if (rule.kind === "date") return rule.day <= daysIn ? { month: rule.month, day: rule.day } : null;
  const isoWeekday = (day: number) => {
    const weekday = new Date(Date.UTC(year, rule.month - 1, day)).getUTCDay();
    return weekday === 0 ? 7 : weekday;
  };
  if (rule.nth === -1) {
    for (let day = daysIn; day > daysIn - 7; day--)
      if (isoWeekday(day) === rule.weekday) return { month: rule.month, day };
    return null;
  }
  const first = ((rule.weekday - isoWeekday(1) + 7) % 7) + 1;
  const day = first + (rule.nth - 1) * 7;
  return day <= daysIn ? { month: rule.month, day } : null;
}
export const campaignStatusSchema = z.enum([
  "draft",
  "scheduled",
  "active",
  "completed",
  "cancelled",
]);
export const BOOKING_INVITATION_MAX_CONTACTS = 100;
export const CAMPAIGN_EMAIL_LIMITS = {
  heading: 140,
  preheader: 150,
  imageAlt: 180,
  bookingLabel: 80,
  blocks: 16,
  paragraphLines: 256,
  body: 10000,
} as const;

const layoutText = (max: number, min = 0) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .refine((value) => !value.includes("\0"), "Text cannot contain NUL");
const layoutLine = (max: number, min = 0) =>
  layoutText(max, min).refine((value) => !/[\r\n]/.test(value), "Enter a single line");
const campaignEmailLayoutFields = z.strictObject({
  heading: layoutLine(CAMPAIGN_EMAIL_LIMITS.heading).default(""),
  preheader: layoutLine(CAMPAIGN_EMAIL_LIMITS.preheader).default(""),
  headerImage: z
    .strictObject({
      imageBase64: rasterImageBase64Schema,
      alt: layoutLine(CAMPAIGN_EMAIL_LIMITS.imageAlt, 1),
    })
    .nullable()
    .optional(),
  blocks: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("heading"),
          text: layoutLine(CAMPAIGN_EMAIL_LIMITS.heading, 1),
        }),
        z.strictObject({
          kind: z.literal("paragraph"),
          text: layoutText(CAMPAIGN_EMAIL_LIMITS.body, 1)
            .transform((value) => value.replace(/\r\n?/g, "\n"))
            .refine(
              (value) => value.split("\n").length <= CAMPAIGN_EMAIL_LIMITS.paragraphLines,
              "Split long messages into paragraphs of at most 256 lines",
            ),
          emphasis: z.enum(["none", "strong", "italic"]),
        }),
        z.strictObject({
          kind: z.literal("booking"),
          label: layoutLine(CAMPAIGN_EMAIL_LIMITS.bookingLabel, 1),
        }),
      ]),
    )
    .min(1)
    .max(CAMPAIGN_EMAIL_LIMITS.blocks),
});
export type CampaignEmailLayout = z.infer<typeof campaignEmailLayoutFields>;

export function campaignEmailLayoutText(layout: CampaignEmailLayout): string {
  return [
    layout.heading,
    layout.preheader,
    ...layout.blocks.map((block) =>
      block.kind === "booking" ? `${block.label}: {{booking_url}}` : block.text,
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function campaignEmailHasBookingLink(
  body: string,
  layout?: CampaignEmailLayout | null,
): boolean {
  const hasLink = (text: string) => text.includes("{{booking_url}}");
  return layout
    ? hasLink(layout.heading) ||
        layout.blocks.some((block) => block.kind === "booking" || hasLink(block.text))
    : hasLink(body);
}

export const campaignEmailLayoutSchema = campaignEmailLayoutFields.refine(
  (layout) => campaignEmailLayoutText(layout).length <= CAMPAIGN_EMAIL_LIMITS.body,
  "Email layout exceeds the message limit",
);

export const campaignAudienceSchema = z
  .object({
    tags: clientTagsSchema.default([]),
    inactiveDays: z.number().int().min(1).max(3650).nullable().default(null),
    noFutureAppointments: z.boolean().default(false),
    selectedClientIds: z
      .array(idSchema)
      .min(1)
      .max(BOOKING_INVITATION_MAX_CONTACTS)
      .transform((ids) => ids.map((id) => id.toLowerCase()))
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Clients must be selected once",
      })
      .optional(),
    /** Automatic group, tag, search or booking filter from the client directory. */
    filter: clientFilterSchema.optional(),
    /** Clients picked in the directory; unlike invitations, these are regular campaigns. */
    clientIds: z
      .array(idSchema)
      .min(1)
      .max(CLIENT_SELECTION_MAX)
      .transform((ids) => ids.map((id) => id.toLowerCase()))
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "Clients must be selected once",
      })
      .optional(),
  })
  .strict()
  .refine((audience) => !(audience.selectedClientIds && (audience.filter || audience.clientIds)), {
    message: "Invitations select their contacts directly",
  });
const campaignFields = {
  name: z.string().trim().min(1).max(160),
  channel: marketingChannelSchema,
  subject: z
    .string()
    .trim()
    .max(200)
    .regex(/^[^\r\n]*$/),
  emailBody: z.string().trim().max(CAMPAIGN_EMAIL_LIMITS.body),
  emailLayout: campaignEmailLayoutSchema.nullable().optional(),
  smsBody: z.string().trim().max(304),
  audience: campaignAudienceSchema,
  trigger: marketingTriggerSchema,
  delayMinutes: z.number().int().min(0).max(525600),
  birthdayLeadDays: z.number().int().min(0).max(30),
  annualRule: campaignAnnualRuleSchema.nullable().optional(),
  sendWindow: campaignSendWindowSchema.nullable().optional(),
};
const annualRuleMatchesTrigger: [
  (draft: { trigger: string; annualRule?: CampaignAnnualRule | null }) => boolean,
  { path: string[]; message: string },
] = [
  (draft) => (draft.trigger === "annual") === Boolean(draft.annualRule),
  { path: ["annualRule"], message: "Yearly campaigns need a date, and only they use one" },
];
const campaignDraftObject = z.object(campaignFields).strict();
export const campaignDraftSchema = campaignDraftObject.refine(...annualRuleMatchesTrigger);
export const campaignCreateSchema = campaignDraftObject
  .extend({ id: idSchema })
  .strict()
  .refine(...annualRuleMatchesTrigger);
export const campaignUpdateSchema = campaignDraftObject
  .extend({ version: z.number().int().positive() })
  .strict()
  .refine(...annualRuleMatchesTrigger);
export const campaignDetailQuerySchema = z.object({
  emailLayout: z.literal("1").optional(),
  headerImages: z.literal("1").optional(),
});
export const campaignQuerySchema = campaignDetailQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  status: campaignStatusSchema.optional(),
  bookingInvitations: z.literal("1").optional(),
});
export const campaignCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  processing: z.number().int().nonnegative(),
  sent: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});
export const campaignSchema = campaignDraftObject.extend({
  hasHeaderImage: z.literal(true).optional(),
  id: idSchema,
  status: campaignStatusSchema,
  version: z.number().int().positive(),
  scheduledFor: instantSchema.nullable(),
  activatedAt: instantSchema.nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  counts: campaignCountsSchema,
  selectedContacts: z.array(z.object({ id: idSchema, name: z.string() })).optional(),
});
export const CAMPAIGN_COMPARISON_MAX = 4;
export const campaignComparisonQuerySchema = z.object({
  ids: z
    .string()
    .max(CAMPAIGN_COMPARISON_MAX * 37 - 1)
    .transform((value) => value.toLowerCase().split(","))
    .pipe(z.array(idSchema).min(2).max(CAMPAIGN_COMPARISON_MAX))
    .refine((ids) => new Set(ids).size === ids.length),
});
export const campaignComparisonSchema = z.object({
  campaigns: z.array(
    campaignSchema.pick({ id: true, name: true, channel: true, status: true, counts: true }),
  ),
});
export const campaignListSchema = z.object({
  campaigns: z.array(campaignSchema),
  pagination: pageInfoSchema,
  bookingInvitations: z.boolean().optional(),
});
export const campaignCapabilitySchema = z.object({
  email: z.boolean(),
  sms: z.boolean(),
  worker: z.boolean(),
  canTestEmail: z.boolean().optional(),
});
const campaignSmsTestReviewSchema = z.object({
  lastFour: z.string().regex(/^\d{4}$/),
  message: z.string(),
  reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
  generation: z.string().min(1),
});
export type CampaignSmsTestReview = z.infer<typeof campaignSmsTestReviewSchema>;
export const campaignPreviewSchema = z.object({
  campaignId: idSchema,
  version: z.number().int().positive(),
  audienceHash: z.string().regex(/^[a-f0-9]{64}$/),
  eligible: z.number().int().nonnegative(),
  email: z.number().int().nonnegative(),
  sms: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  /** Why `excluded` clients were left out: not due yet, no permission, no contact, duplicates. */
  exclusions: z
    .object({
      notDue: z.number().int().nonnegative(),
      noPermission: z.number().int().nonnegative(),
      noContact: z.number().int().nonnegative(),
      duplicate: z.number().int().nonnegative(),
      unavailable: z.number().int().nonnegative(),
    })
    .optional(),
  smsTest: campaignSmsTestReviewSchema.optional(),
  sample: z
    .array(z.object({ clientId: idSchema, name: z.string(), channel: z.enum(["email", "sms"]) }))
    .max(BOOKING_INVITATION_MAX_CONTACTS),
});
export const campaignQueueSchema = z
  .object({
    version: z.number().int().positive(),
    audienceHash: z.string().regex(/^[a-f0-9]{64}$/),
    scheduledFor: instantSchema.nullable(),
  })
  .strict();
export const campaignCancelSchema = z.object({ version: z.number().int().positive() }).strict();
export const campaignTestRequestSchema = z.strictObject({
  version: z.number().int().positive(),
  requestId: idSchema,
  mode: z.enum(["send", "check", "replace_unconfirmed"]).default("send"),
});
export const campaignTestReceiptSchema = z.object({
  status: z.enum(["accepted", "pending", "unconfirmed", "rejected", "not_requested"]),
  requestId: idSchema,
});
export const campaignTestSmsSchema = campaignTestRequestSchema
  .extend({
    reviewToken: campaignSmsTestReviewSchema.shape.reviewToken,
    replacesRequestId: idSchema.optional(),
  })
  .refine(
    ({ mode, replacesRequestId }) =>
      (mode === "replace_unconfirmed") === Boolean(replacesRequestId),
    {
      path: ["replacesRequestId"],
      message: "Identify the unconfirmed test when replacing it",
    },
  );
export type CampaignTestRequest = z.infer<typeof campaignTestRequestSchema>;
export type CampaignTestSms = z.infer<typeof campaignTestSmsSchema>;
export type CampaignTestReceipt = z.infer<typeof campaignTestReceiptSchema>;
export const marketingConsentSchema = z.object({
  clientId: idSchema,
  email: z.object({
    enabled: z.boolean(),
    version: z.number().int().nonnegative(),
    source: z.string().nullable(),
    updatedAt: instantSchema.nullable(),
  }),
  sms: z.object({
    enabled: z.boolean(),
    version: z.number().int().nonnegative(),
    source: z.string().nullable(),
    updatedAt: instantSchema.nullable(),
  }),
});
export const marketingConsentInputSchema = z
  .object({
    channel: z.enum(["email", "sms"]),
    enabled: z.boolean(),
    version: z.number().int().nonnegative(),
    source: z.string().trim().min(3).max(500),
  })
  .strict();
export const campaignDeliverySchema = z.object({
  id: idSchema,
  clientId: idSchema,
  clientName: z.string(),
  channel: z.enum(["email", "sms"]),
  status: z.enum(["pending", "processing", "sent", "skipped", "failed", "unknown", "cancelled"]),
  reason: z.string().nullable(),
  createdAt: instantSchema,
  sentAt: instantSchema.nullable(),
});
export const campaignDeliveriesSchema = z.object({
  deliveries: z.array(campaignDeliverySchema),
  pagination: pageInfoSchema,
});
export type CampaignDraft = z.infer<typeof campaignDraftSchema>;
export type CampaignCreate = z.infer<typeof campaignCreateSchema>;
export type CampaignUpdate = z.infer<typeof campaignUpdateSchema>;
export type Campaign = z.infer<typeof campaignSchema>;
export type CampaignQuery = z.infer<typeof campaignQuerySchema>;
export type CampaignDetailQuery = z.infer<typeof campaignDetailQuerySchema>;
export type CampaignQueue = z.infer<typeof campaignQueueSchema>;
export type MarketingConsentInput = z.infer<typeof marketingConsentInputSchema>;

/** Bookings attributed to a campaign: appointments the recipient created after a delivery. */
export const CAMPAIGN_ATTRIBUTION_DAYS_DEFAULT = 7;
export const campaignAttributionQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(CAMPAIGN_ATTRIBUTION_DAYS_DEFAULT),
});
export const campaignAttributionSchema = z.object({
  campaignId: idSchema,
  days: z.number().int().positive(),
  /** Deliveries accepted by the provider. */
  sent: z.number().int().nonnegative(),
  /** Recipients who booked at least once in the window. */
  clients: z.number().int().nonnegative(),
  /** Appointments created within the window after the recipient's delivery. */
  appointments: z.number().int().nonnegative(),
  /** Net collected on those appointments (payments minus refunds, excluding stored value). */
  netCents: z.number().int(),
});
export type CampaignAttribution = z.infer<typeof campaignAttributionSchema>;
export const marketingOverviewSchema = z.object({
  days: z.number().int().positive(),
  totals: z.object({
    campaigns: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    sent: z.number().int().nonnegative(),
    appointments: z.number().int().nonnegative(),
    netCents: z.number().int(),
  }),
  campaigns: z.array(
    campaignAttributionSchema.extend({
      name: z.string(),
      status: campaignStatusSchema,
      trigger: marketingTriggerSchema,
      lastSentAt: instantSchema.nullable(),
    }),
  ),
});
export type MarketingOverview = z.infer<typeof marketingOverviewSchema>;

/**
 * "Añadir e invitar": sends the booking link to one client right after adding them. It is a
 * commercial message, so it only goes on a channel the client agreed to (`consent` records an
 * agreement given now at the counter; it needs the same permission as editing the consent).
 */
export const clientBookingInviteSchema = z
  .strictObject({
    /** Also the id of the one-person booking invitation; a retry with it returns the same result. */
    requestId: idSchema,
    channel: marketingChannelSchema,
    name: z.string().trim().min(1).max(160),
    subject: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]*$/),
    body: z.string().trim().min(1).max(304),
    consent: z
      .array(z.enum(["email", "sms"]))
      .max(2)
      .default([]),
  })
  .refine((input) => input.body.includes("{{booking_url}}"), {
    path: ["body"],
    message: "The message must include the booking link",
  });
export type ClientBookingInvite = z.input<typeof clientBookingInviteSchema>;
export const clientBookingInviteResultSchema = z.object({
  status: z.enum(["queued", "skipped"]),
  /** Why nothing was sent: no agreement, no address or number, or delivery not configured. */
  reason: z.enum(["no_consent", "no_contact", "not_configured"]).nullable(),
  campaignId: idSchema.nullable(),
  channel: z.enum(["email", "sms"]).nullable(),
});
export type ClientBookingInviteResult = z.infer<typeof clientBookingInviteResultSchema>;

/** The channels a one-person invitation may use, best first, or why there is none. */
export function bookingInviteChannels(input: {
  channel: z.infer<typeof marketingChannelSchema>;
  email: string | null;
  phone: string | null;
  consent: { email: boolean; sms: boolean };
  configured: { email: boolean; sms: boolean };
}): { channels: ("email" | "sms")[]; reason: ClientBookingInviteResult["reason"] } {
  const wanted: ("email" | "sms")[] =
    input.channel === "optimized" ? ["email", "sms"] : [input.channel];
  const reachable = wanted.filter((channel) =>
    channel === "email" ? Boolean(input.email?.trim()) : Boolean(input.phone?.trim()),
  );
  if (!reachable.length) return { channels: [], reason: "no_contact" };
  const configured = reachable.filter((channel) => input.configured[channel]);
  if (!configured.length) return { channels: [], reason: "not_configured" };
  const allowed = configured.filter((channel) => input.consent[channel]);
  if (!allowed.length) return { channels: [], reason: "no_consent" };
  return { channels: allowed, reason: null };
}

/** Channels the salon sends messages through. */
export const messageUsageChannelSchema = z.enum(["email", "sms", "whatsapp"]);
export type MessageUsageChannel = z.infer<typeof messageUsageChannelSchema>;
export const messageUsageQuerySchema = z.strictObject({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});
/**
 * Messages sent this month and last month by channel, and this month's split by source.
 * `appointment` sources are named by notification kind (confirmation, reminder_24h…),
 * `account` covers account and receipt emails, and campaigns and automations carry their name.
 */
export const messageUsageSchema = z.object({
  month: z.string(),
  previousMonth: z.string(),
  channels: z.array(
    z.object({
      channel: messageUsageChannelSchema,
      current: z.number().int().nonnegative(),
      previous: z.number().int().nonnegative(),
    }),
  ),
  sources: z.array(
    z.object({
      kind: z.enum(["appointment", "account", "campaign", "automation"]),
      id: idSchema.nullable(),
      name: z.string().nullable(),
      channel: messageUsageChannelSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
});
export type MessageUsage = z.infer<typeof messageUsageSchema>;
