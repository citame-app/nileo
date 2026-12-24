import {
  CAMPAIGN_TEMPLATES,
  campaignAttributionQuerySchema,
  campaignCancelSchema,
  campaignComparisonQuerySchema,
  campaignCreateSchema,
  campaignDetailQuerySchema,
  campaignQuerySchema,
  campaignQueueSchema,
  campaignTestReceiptSchema,
  campaignTestRequestSchema,
  campaignTestSmsSchema,
  campaignUpdateSchema,
  clientBookingInviteSchema,
  idSchema,
  marketingConsentInputSchema,
  messageUsageQuerySchema,
  optOutRequestSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../../app";
import { requirePermission } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { clientRoot } from "../../client-identity";
import { DomainError } from "../../errors";
import { errorBody, parseOrThrow, readJson } from "../../http";
import { campaignAttribution, marketingOverview } from "./attribution";
import { marketingCapabilities } from "./audience";
import { inviteClientToBook } from "./client-invite";
import { consentFor, setMarketingConsent, unsubscribeMarketing } from "./consent";
import {
  campaignDeliveries,
  cancelCampaign,
  compareCampaigns,
  createCampaign,
  getCampaign,
  listCampaigns,
  previewCampaign,
  queueCampaign,
  updateCampaign,
} from "./service";
import { canTestCampaignEmail, requestCampaignTest, reviewCampaignTestSms } from "./test-delivery";
import { verifyMarketingOptOut } from "./tokens";
import { messageUsage } from "./usage";

const id = (value: string) => parseOrThrow(idSchema, value);

export function marketingAdminRoutes(deps: AppDeps, { deliveryTests = false } = {}) {
  const now = deps.now ?? (() => new Date());
  const routes = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      requirePermission(c.get("principal"), "editCatalog");
      const generation = c.req.header("x-citame-generation");
      if (
        c.req.method !== "GET" &&
        (c.get("desktopRequest") || generation !== undefined || c.req.path.endsWith("/test-sms")) &&
        generation !== deps.config.syncReplicaGeneration
      )
        throw new DomainError(
          "sync_generation_changed",
          "Review the campaign on the restored server",
        );
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .get("/capabilities", async (c) => {
      const capabilities = marketingCapabilities(deps.config.notifications);
      return c.json({
        ...capabilities,
        canTestEmail: deliveryTests && (await canTestCampaignEmail(deps, c.get("principal"))),
      });
    })
    .get("/usage", async (c) =>
      c.json(
        await messageUsage(
          deps.db,
          now(),
          parseOrThrow(messageUsageQuerySchema, c.req.query()).month,
        ),
      ),
    )
    .get("/campaigns", async (c) =>
      c.json(
        await listCampaigns(
          deps.db,
          parseOrThrow(campaignQuerySchema, c.req.query()),
          c.get("principal"),
        ),
      ),
    )
    .post("/campaigns", async (c) =>
      c.json(
        await createCampaign(
          deps.db,
          parseOrThrow(campaignCreateSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
      ),
    )
    .get("/templates", (c) => c.json({ templates: CAMPAIGN_TEMPLATES }))
    .get("/overview", async (c) => {
      const { days } = parseOrThrow(campaignAttributionQuerySchema, c.req.query());
      c.header("cache-control", "private, no-store");
      return c.json(await marketingOverview(deps.db, days, c.get("principal")));
    })
    .get("/campaigns/:id/attribution", async (c) => {
      const { days } = parseOrThrow(campaignAttributionQuerySchema, c.req.query());
      c.header("cache-control", "private, no-store");
      return c.json(
        await campaignAttribution(deps.db, id(c.req.param("id")), days, c.get("principal")),
      );
    })
    .get("/campaigns/comparison", async (c) => {
      const { ids } = parseOrThrow(campaignComparisonQuerySchema, c.req.query());
      return c.json(await compareCampaigns(deps.db, ids, c.get("principal")));
    })
    .get("/campaigns/:id", async (c) =>
      c.json(
        await getCampaign(
          deps.db,
          id(c.req.param("id")),
          c.get("principal"),
          parseOrThrow(campaignDetailQuerySchema, c.req.query()),
        ),
      ),
    )
    .patch("/campaigns/:id", async (c) =>
      c.json(
        await updateCampaign(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(campaignUpdateSchema, await readJson(c)),
          c.get("principal"),
          c.req.header("x-citame-generation") !== undefined,
        ),
      ),
    )
    .get("/campaigns/:id/preview", async (c) => {
      const campaignId = id(c.req.param("id"));
      const principal = c.get("principal");
      const preview = await previewCampaign(
        deps.db,
        campaignId,
        principal,
        deps.config.notifications,
        now(),
      );
      const smsTest = deliveryTests
        ? await reviewCampaignTestSms(deps, principal, campaignId, preview.version)
        : undefined;
      return c.json({ ...preview, smsTest });
    })
    .post("/campaigns/:id/queue", async (c) =>
      c.json(
        await queueCampaign(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(campaignQueueSchema, await readJson(c)),
          c.get("principal"),
          deps.config.notifications,
          now(),
        ),
      ),
    )
    .post("/campaigns/:id/cancel", async (c) =>
      c.json(
        await cancelCampaign(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(campaignCancelSchema, await readJson(c)).version,
          c.get("principal"),
        ),
      ),
    )
    .get("/campaigns/:id/deliveries", async (c) =>
      c.json(
        await campaignDeliveries(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(campaignQuerySchema, c.req.query()),
          c.get("principal"),
        ),
      ),
    );
  for (const channel of deliveryTests ? (["email", "sms"] as const) : []) {
    routes.post(
      `/campaigns/:id/test-${channel}`,
      bodyLimit({
        maxSize: 4096,
        onError: (c) =>
          c.json(errorBody("validation_error", "Campaign test request is too large"), 413),
      }),
      async (c) => {
        const schema = channel === "sms" ? campaignTestSmsSchema : campaignTestRequestSchema;
        const result = await requestCampaignTest(
          deps,
          c.get("principal"),
          id(c.req.param("id")),
          channel,
          parseOrThrow(schema, await readJson(c)),
        );
        if ("retryAfterSeconds" in result) {
          c.header("Retry-After", String(result.retryAfterSeconds));
          return c.json(
            errorBody(
              "rate_limited",
              `Too many ${channel === "email" ? "email" : "SMS"} tests; try again later`,
            ),
            429,
          );
        }
        return c.json(campaignTestReceiptSchema.parse(result));
      },
    );
  }
  return routes;
}
export function clientMarketingRoutes(deps: AppDeps) {
  return new Hono<AppEnv>()
    .get("/:id/marketing-consent", async (c) => {
      requirePermission(c.get("principal"), "clients");
      c.header("Cache-Control", "private, no-store");
      return c.json(await consentFor(deps.db, id(c.req.param("id"))));
    })
    .patch("/:id/marketing-consent", async (c) =>
      c.json(
        await setMarketingConsent(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(marketingConsentInputSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .post("/:id/booking-invitation", async (c) =>
      c.json(
        await inviteClientToBook(
          deps,
          id(c.req.param("id")),
          parseOrThrow(clientBookingInviteSchema, await readJson(c)),
          c.get("principal"),
          (deps.now ?? (() => new Date()))(),
        ),
      ),
    );
}
export function selfMarketingRoutes(deps: AppDeps) {
  return new Hono<AppEnv>()
    .get("/marketing-consent", async (c) => {
      const p = c.get("principal");
      if (!p.clientId)
        throw new DomainError("forbidden", "Only clients have marketing preferences");
      c.header("Cache-Control", "private, no-store");
      return c.json(await consentFor(deps.db, p.clientId));
    })
    .patch("/marketing-consent", async (c) => {
      const p = c.get("principal");
      if (!p.clientId)
        throw new DomainError("forbidden", "Only clients have marketing preferences");
      return c.json(
        await setMarketingConsent(
          deps.db,
          p.clientId,
          parseOrThrow(marketingConsentInputSchema, await readJson(c)),
          p,
          true,
        ),
      );
    });
}
export function marketingPublicRoutes(deps: AppDeps) {
  const claims = (token: string) => {
    const value = verifyMarketingOptOut(deps.config.notifications.signingSecret, token);
    if (!value) throw new DomainError("validation_error", "This marketing opt-out link is invalid");
    return value;
  };
  return new Hono()
    .get("/opt-out", async (c) => {
      const value = claims(c.req.query("token") ?? "");
      await clientRoot(deps.db, value.clientId);
      c.header("Cache-Control", "private, no-store");
      return c.json({ channel: value.channel });
    })
    .post("/opt-out", async (c) => {
      const token =
        c.req.query("token") ?? parseOrThrow(optOutRequestSchema, await readJson(c)).token;
      const value = claims(token);
      return c.json(await unsubscribeMarketing(deps.db, value.clientId, value.channel));
    });
}
