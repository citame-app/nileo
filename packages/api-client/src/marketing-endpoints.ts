import {
  type CampaignCreate,
  type CampaignQuery,
  type CampaignQueue,
  type CampaignSmsTestReview,
  type CampaignTestRequest,
  type CampaignUpdate,
  type ClientBookingInvite,
  campaignAttributionSchema,
  campaignCapabilitySchema,
  campaignComparisonSchema,
  campaignDeliveriesSchema,
  campaignListSchema,
  campaignPreviewSchema,
  campaignSchema,
  campaignTemplatesSchema,
  campaignTestReceiptSchema,
  clientBookingInviteResultSchema,
  type MarketingConsentInput,
  marketingConsentSchema,
  marketingOverviewSchema,
  messageUsageSchema,
} from "@sob/contracts";
import { z } from "zod";
import type { ApiClient } from "./client";

const base = "/admin/marketing/campaigns";
export function marketingEndpoints(client: ApiClient) {
  return {
    capabilities: () => client.get("/admin/marketing/capabilities", campaignCapabilitySchema),
    usage: (month?: string) =>
      client.get("/admin/marketing/usage", messageUsageSchema, {
        query: { month },
        cache: "no-store",
      }),
    list: (query: Partial<CampaignQuery> = {}) => client.get(base, campaignListSchema, { query }),
    compare: (ids: string[]) =>
      client.get(`${base}/comparison`, campaignComparisonSchema, { query: { ids: ids.join(",") } }),
    get: (id: string, includeLayout = false) =>
      client.get(
        `${base}/${id}`,
        campaignSchema,
        includeLayout ? { query: { emailLayout: "1", headerImages: "1" } } : undefined,
      ),
    create: (input: CampaignCreate) => client.post(base, input, campaignSchema),
    update: (id: string, input: CampaignUpdate) =>
      client.patch(`${base}/${id}`, input, campaignSchema),
    preview: (id: string) => client.get(`${base}/${id}/preview`, campaignPreviewSchema),
    attribution: (id: string, days?: number) =>
      client.get(`${base}/${id}/attribution`, campaignAttributionSchema, {
        query: days ? { days: String(days) } : {},
      }),
    overview: (days?: number) =>
      client.get("/admin/marketing/overview", marketingOverviewSchema, {
        query: days ? { days: String(days) } : {},
      }),
    templates: () => client.get("/admin/marketing/templates", campaignTemplatesSchema),
    testDelivery: (
      id: string,
      input: CampaignTestRequest & { replacesRequestId?: string },
      smsReview?: CampaignSmsTestReview,
    ) =>
      smsReview
        ? client.post(
            `${base}/${id}/test-sms`,
            { ...input, reviewToken: smsReview.reviewToken },
            campaignTestReceiptSchema,
            { reviewedGeneration: smsReview.generation },
          )
        : client.post(`${base}/${id}/test-email`, input, campaignTestReceiptSchema),
    queue: (id: string, input: CampaignQueue) =>
      client.post(`${base}/${id}/queue`, input, campaignSchema),
    cancel: (id: string, version: number) =>
      client.post(`${base}/${id}/cancel`, { version }, campaignSchema),
    deliveries: (id: string, query: Partial<CampaignQuery> = {}) =>
      client.get(`${base}/${id}/deliveries`, campaignDeliveriesSchema, { query }),
    consent: (id: string) =>
      client.get(`/admin/clients/${id}/marketing-consent`, marketingConsentSchema),
    setConsent: (id: string, input: MarketingConsentInput) =>
      client.patch(`/admin/clients/${id}/marketing-consent`, input, marketingConsentSchema),
    /** "Añadir e invitar": the booking link to one client, on a channel they agreed to. */
    inviteClient: (id: string, input: ClientBookingInvite) =>
      client.post(
        `/admin/clients/${id}/booking-invitation`,
        input,
        clientBookingInviteResultSchema,
      ),
    ownConsent: () => client.get("/me/marketing-consent", marketingConsentSchema),
    setOwnConsent: (input: MarketingConsentInput) =>
      client.patch("/me/marketing-consent", input, marketingConsentSchema),
    optOutPreview: (token: string) =>
      client.get("/marketing/opt-out", z.object({ channel: z.enum(["email", "sms"]) }), {
        query: { token },
      }),
    optOut: (token: string) =>
      client.post("/marketing/opt-out", { token }, z.object({ unsubscribed: z.literal(true) })),
  };
}
