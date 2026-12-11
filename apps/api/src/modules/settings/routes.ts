import { idSchema } from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import { parseOrThrow } from "../../http";
import { apiKeyFrom, createApiKey, verifyApiKey } from "../../integrations/keys";
import { StripeGateway } from "../../payments/stripe";
import { getBookingPolicy } from "../booking-protection/policy";
import { gatewayFor } from "../commerce/hosted-tenders";
import { checkCloudProof, cloudListing } from "./cloud";
import { readProfileImage, reviewPublicProfile } from "./profile-media";
import { getSalonSettings, toSalonResponse } from "./service";

/** Public: the booking site shows the salon name and renders every time in its timezone. */
export function salonRoutes(deps: AppDeps) {
  const { db, config, now = () => new Date() } = deps;
  const gateway = gatewayFor(deps);
  return new Hono()
    .post("/cloud/pair", async (c) => {
      c.header("Cache-Control", "private, no-store");
      const origin = new URL(config.notifications.publicUrl).origin;
      const proof = c.req.header("X-Citame-Proof") ?? "";
      if (!checkCloudProof(config.auth.secret, origin, proof, now().getTime()))
        return c.json({ verified: false }, 403);
      const [, nonce, owner] = proof.split(".");
      if (!owner || !nonce) return c.json({ verified: false }, 403);
      const key = await createApiKey(
        db,
        Buffer.from(owner, "base64url").toString(),
        { name: "Cítame Cloud", scopes: ["catalog:read", "bookings:write"] },
        nonce,
      );
      return c.json({ secret: key.secret }, 201);
    })
    .get("/cloud", async (c) => {
      c.header("Cache-Control", "no-store");
      const origin = new URL(config.notifications.publicUrl).origin;
      const proof = c.req.header("X-Citame-Proof");
      if (
        proof !== undefined &&
        !checkCloudProof(config.auth.secret, origin, proof, now().getTime())
      )
        return c.json({ verified: false }, 403);
      if (!proof) {
        const token = apiKeyFrom(c.req.header("authorization"));
        const key = token ? await verifyApiKey(db, token, now()) : null;
        if (
          !key?.cloud ||
          !key.scopes.includes("catalog:read") ||
          !key.scopes.includes("bookings:write")
        )
          return c.json({ verified: false }, 401);
      }
      return c.json({
        version: 1,
        origin,
        verified: !!proof,
        listing: await cloudListing(
          db,
          now(),
          gateway instanceof StripeGateway && gateway.supportsEmbedded,
        ),
      });
    })
    .get("/booking-policy", async (c) => c.json(await getBookingPolicy(db)))
    .get("/profile", async (c) =>
      c.json(await reviewPublicProfile(db), 200, { "Cache-Control": "no-store" }),
    )
    .get("/profile/images/:id/:version", (c) => {
      c.header("Cache-Control", "private, no-store");
      return readProfileImage(
        db,
        parseOrThrow(idSchema, c.req.param("id")),
        parseOrThrow(idSchema, c.req.param("version")),
        true,
      );
    })
    .get("/", async (c) => c.json(toSalonResponse(await getSalonSettings(db))));
}
