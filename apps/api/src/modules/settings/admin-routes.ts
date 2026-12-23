import { readAccess, saveAccess } from "../booking-elements/access";
import {
  bookingAccessUpdateSchema,
  paymentGatewayCredentialsSchema,
  paymentGatewayUpdateSchema,
  advanceInventoryNumberingSchema,
  bookingPolicyInputSchema,
  idSchema,
  initialSyncGeneration,
  inventoryNumberingSeriesSchema,
  profileMediaWriteSchema,
  reviewedBookingPolicyInputSchema,
  reviewedBusinessProfileRequestSchema,
  reviewedSalonSettingsRequestSchema,
  updateSalonSettingsRequestSchema,
} from "@sob/contracts";
import {
  checkPaymentGateway,
  getPaymentGateways,
  savePaymentGateways,
} from "../../payments/settings";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppDeps } from "../../app";
import { requireRole } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { DomainError } from "../../errors";
import { parseOrThrow, readJson } from "../../http";
import { getBookingPolicy, publishBookingPolicy } from "../booking-protection/policy";
import { cloudProof } from "./cloud";
import { readProfileCompleteness } from "./completeness";
import { advanceInventoryNumbering, reviewInventoryNumbering } from "./inventory-numbering";
import {
  readAppBrand,
  readAppLogo,
  readProfileImage,
  reviewProfileMedia,
  saveProfileMedia,
} from "./profile-media";
import {
  getSalonSettings,
  toOwnerSettings,
  toReviewedSettings,
  updateReviewedSettings,
  updateSalonSettings,
} from "./service";

/** Owner-only salon settings, mounted at `/admin/settings` behind `requireAuth`. */
export function settingsAdminRoutes({ db, config, now = () => new Date() }: AppDeps) {
  const ownerWeb: MiddlewareHandler<AppEnv> = async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    requireRole(c.get("principal"), "owner");
    if (c.get("mcpAuditSource") || c.get("desktopRequest") || c.get("appRequest"))
      throw new DomainError("forbidden", "Owner web session required");
    await next();
  };
  return new Hono<AppEnv>()
    .use("/payment-gateways/*", ownerWeb)
    .use("/booking-access/*", ownerWeb)
    .get("/booking-access", async (c) => c.json((await readAccess({ db, config })).view))
    .put("/booking-access", async (c) => {
      const parsed = bookingAccessUpdateSchema.safeParse(await readJson(c));
      if (!parsed.success)
        throw new DomainError("validation_error", "Invalid booking access settings");
      return c.json(await saveAccess({ db, config }, parsed.data, c.get("principal").userId));
    })
    .get("/payment-gateways", async (c) => c.json(await getPaymentGateways({ db, config })))
    .post("/payment-gateways/check", async (c) => {
      const parsed = paymentGatewayCredentialsSchema.safeParse(await readJson(c));
      if (!parsed.success) throw new DomainError("validation_error", "Invalid gateway credentials");
      return c.json(await checkPaymentGateway({ db, config }, parsed.data));
    })
    .put("/payment-gateways", async (c) => {
      const parsed = paymentGatewayUpdateSchema.safeParse(await readJson(c));
      if (!parsed.success)
        throw new DomainError("validation_error", "Invalid payment gateway settings");
      return c.json(
        await savePaymentGateways({ db, config }, parsed.data, c.get("principal").userId),
      );
    })
    .get("/cloud", (c) => {
      requireRole(c.get("principal"), "owner");
      const origin = new URL(config.notifications.publicUrl).origin;
      c.header("Cache-Control", "private, no-store");
      return c.json({
        origin,
        proof: cloudProof(config.auth.secret, origin, now().getTime(), c.get("principal").userId),
      });
    })
    .get("/booking-policy", async (c) => {
      requireRole(c.get("principal"), "owner");
      return c.json(await getBookingPolicy(db));
    })
    .put("/booking-policy", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const policy = parseOrThrow(bookingPolicyInputSchema, await readJson(c));
      const saved = await publishBookingPolicy(
        db,
        { generation: initialSyncGeneration, policy },
        principal,
        config.syncReplicaGeneration,
      );
      return c.json(saved.policy);
    })
    .get("/booking-policy/reviewed", async (c) => {
      requireRole(c.get("principal"), "owner");
      c.header("Cache-Control", "private, no-store");
      return c.json({
        generation: config.syncReplicaGeneration,
        policy: await getBookingPolicy(db),
      });
    })
    .put("/booking-policy/reviewed", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const reviewed = parseOrThrow(reviewedBookingPolicyInputSchema, await readJson(c));
      return c.json(
        await publishBookingPolicy(db, reviewed, principal, config.syncReplicaGeneration),
      );
    })
    .get("/", async (c) => {
      requireRole(c.get("principal"), "owner");
      return c.json(toOwnerSettings(await getSalonSettings(db)));
    })
    .get("/desktop", async (c) => {
      requireRole(c.get("principal"), "owner");
      c.header("Cache-Control", "private, no-store");
      return c.json({
        ...toReviewedSettings(await getSalonSettings(db)),
        generation: config.syncReplicaGeneration,
      });
    })
    .get("/inventory-numbering", async (c) => {
      requireRole(c.get("principal"), "owner");
      return c.json(await reviewInventoryNumbering(db, config.syncReplicaGeneration), 200, {
        "Cache-Control": "private, no-store",
      });
    })
    .put("/inventory-numbering/:series", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const series = parseOrThrow(inventoryNumberingSeriesSchema, c.req.param("series"));
      const input = parseOrThrow(advanceInventoryNumberingSchema, await readJson(c));
      return c.json(
        await advanceInventoryNumbering(db, series, input, principal, config.syncReplicaGeneration),
        200,
        {
          "Cache-Control": "private, no-store",
        },
      );
    })
    .get("/brand", async (c) => {
      requireRole(c.get("principal"), "owner", "staff");
      return c.json(await readAppBrand(db), 200, { "Cache-Control": "private, no-store" });
    })
    .get("/brand/logo/:version", (c) => {
      requireRole(c.get("principal"), "owner", "staff");
      return readAppLogo(db, parseOrThrow(idSchema, c.req.param("version")));
    })
    .get("/profile/completeness", async (c) => {
      requireRole(c.get("principal"), "owner");
      c.header("Cache-Control", "private, no-store");
      return c.json(await readProfileCompleteness(db));
    })
    .get("/profile/images", async (c) => {
      requireRole(c.get("principal"), "owner");
      return c.json(await reviewProfileMedia(db, config.syncReplicaGeneration), 200, {
        "Cache-Control": "private, no-store",
      });
    })
    .get("/profile/images/:id/:version", (c) => {
      c.header("Cache-Control", "private, no-store");
      requireRole(c.get("principal"), "owner");
      return readProfileImage(
        db,
        parseOrThrow(idSchema, c.req.param("id")),
        parseOrThrow(idSchema, c.req.param("version")),
        false,
      );
    })
    .put("/profile/images", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const change = parseOrThrow(profileMediaWriteSchema, await readJson(c));
      const snapshot = await saveProfileMedia(db, change, principal, config.syncReplicaGeneration);
      return c.json(snapshot, 200, { "Cache-Control": "private, no-store" });
    })
    .put("/profile", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const { generation, expectedRevision, changes } = parseOrThrow(
        reviewedBusinessProfileRequestSchema,
        await readJson(c),
      );
      if (generation !== config.syncReplicaGeneration)
        throw new DomainError(
          "version_conflict",
          "The salon settings were restored; review them again",
        );
      const saved = await updateReviewedSettings(
        db,
        { businessProfile: changes },
        principal,
        expectedRevision,
      );
      return c.json({ ...saved, generation }, 200, { "Cache-Control": "private, no-store" });
    })
    .put("/desktop", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const { expectedRevision, changes } = parseOrThrow(
        reviewedSalonSettingsRequestSchema,
        await readJson(c),
      );
      if (changes.businessProfile !== undefined)
        throw new DomainError(
          "version_conflict",
          "The business profile requires a reviewed generation",
        );
      return c.json(await updateReviewedSettings(db, changes, principal, expectedRevision));
    })
    .patch("/", async (c) => {
      const principal = c.get("principal");
      requireRole(principal, "owner");
      const body = parseOrThrow(updateSalonSettingsRequestSchema, await readJson(c));
      return c.json(await updateSalonSettings(db, body, principal));
    });
}
