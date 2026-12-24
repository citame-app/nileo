import { uuidv7 } from "@sob/db";
import {
  emailDeliveryInputSchema,
  type EmailDeliverySettings,
  emailDeliverySettingsSchema,
  emailDeliveryTestInputSchema,
  emailDeliveryTestReceiptSchema,
} from "@sob/contracts";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../app";
import { recordAudit } from "../audit";
import { requireRole } from "../auth/policy";
import type { AppEnv } from "../auth/principal";
import { DomainError } from "../errors";
import { errorBody, parseOrThrow, readJson } from "../http";
import type { RateLimiter } from "../rate-limit";
import { getEmailDelivery, resolveNotificationEmail, updateEmailDelivery } from "./email-delivery";
import { createProviders } from "./providers";

export function emailDeliveryRoutes(
  { db, config, emailFetch, disableProviderTests }: AppDeps,
  limiter: RateLimiter,
) {
  function settingsResponse(c: Context<AppEnv>, settings: EmailDeliverySettings) {
    // Older clients reject unknown keys, even on a successful save.
    if (c.req.query("capabilities") === "1" && config.notifications.email.smtpAvailable === false)
      return c.json(emailDeliverySettingsSchema.parse({ ...settings, smtpAvailable: false }));
    return c.json(emailDeliverySettingsSchema.parse(settings));
  }

  async function sendTest(c: Context<AppEnv>, revision?: string | null) {
    if (disableProviderTests)
      throw new DomainError("forbidden", "Los envíos están desactivados en las pruebas locales.");
    const { email, userId } = c.get("principal");
    const budget = await limiter.hit("email-delivery-test", userId, {
      max: 3,
      windowSeconds: 60,
    });
    if (!budget.allowed) {
      c.header("Retry-After", String(budget.retryAfterSeconds));
      return c.json(errorBody("rate_limited", "Too many email tests; try again later"), 429);
    }
    const fallback = createProviders(config.notifications).email;
    try {
      const provider = await resolveNotificationEmail(
        db,
        config.notifications,
        fallback,
        emailFetch,
        revision,
      );
      if (!provider) throw new DomainError("invalid_state", "Email delivery is disabled");
      try {
        await provider.send({
          to: email,
          subject: "Nileo · Prueba de correo / Email test",
          text: "Nileo ha podido enviar un correo con esta configuración. Nileo could send email with these settings.",
          html: "<p>Nileo ha podido enviar un correo con esta configuración.</p><p>Nileo could send email with these settings.</p>",
          idempotencyKey: uuidv7(),
        });
      } catch {
        throw new DomainError(
          "invalid_state",
          "The email provider did not accept the test message",
        );
      }
    } finally {
      await fallback?.close?.();
    }
    await recordAudit(db, {
      actorUserId: userId,
      action: "notification.email_test_sent",
      entity: "email_delivery",
    });
    return c.json(emailDeliveryTestReceiptSchema.parse({ ok: true }));
  }

  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      requireRole(c.get("principal"), "owner");
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .get("/", async (c) => settingsResponse(c, await getEmailDelivery(db, config.notifications)))
    .put("/", bodyLimit({ maxSize: 4096 }), async (c) => {
      const input = parseOrThrow(emailDeliveryInputSchema, await readJson(c));
      return settingsResponse(
        c,
        await updateEmailDelivery(db, config.notifications, c.get("principal").userId, input),
      );
    })
    .post("/test", (c) => sendTest(c))
    .post("/test-reviewed", bodyLimit({ maxSize: 4096 }), async (c) => {
      const { revision } = parseOrThrow(emailDeliveryTestInputSchema, await readJson(c));
      return sendTest(c, revision);
    });
}
