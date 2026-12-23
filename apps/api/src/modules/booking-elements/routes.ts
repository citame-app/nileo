import {
  bookingAvailabilitySchema,
  bookingCatalogSchema,
  bookingChallengeSchema,
  bookingCodeRequestSchema,
  bookingCodeVerificationSchema,
  bookingQuoteSchema,
  bookingResultSchema,
  bookingSelectionSchema,
  bookingSlotQuerySchema,
  bookingSubmissionSchema,
  bookingTokenSchema,
  errorStatus,
  idSchema,
} from "@sob/contracts";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../../app";
import type { Auth } from "../../auth/auth";
import type { AppConfig } from "../../config";
import { DomainError } from "../../errors";
import { errorBody, parseOrThrow, readJson } from "../../http";
import { type RateLimiter, rateLimit } from "../../rate-limit";
import { assertOnlineBookingEnabled, getSalonSettings } from "../settings/service";
import { type Access, checkChallenge, readAccess } from "./access";
import { clientForToken, requestCode, verifyCode } from "./identity";
import {
  bookingCatalog,
  bookingQuote,
  bookingSlots,
  bookingStatus,
  submitBooking,
} from "./service";

const forbidden = (c: Context) => c.json(errorBody("forbidden", "Booking access denied"), 403);

// GET requests from the same origin may omit Origin. This fallback does not grant
// access unless that origin was explicitly listed too.
function storefront(c: Context, config: AppConfig) {
  return (
    c.req.header("origin") ?? (c.req.method === "GET" ? new URL(config.auth.baseURL).origin : "")
  );
}

/** Mounted before rate limiting so callers can also read 429 and Retry-After. */
type BookingEnv = { Variables: { access: Access } };
export function bookingAccess(deps: AppDeps): MiddlewareHandler<BookingEnv> {
  const { config } = deps;
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Vary", "Origin");
    const access = await readAccess(deps);
    c.set("access", access);
    const allowed = new Set(access.view.origins);
    if (!allowed.size) return c.json(errorBody("not_found", "Route not found"), 404);
    const origin = storefront(c, config);
    if (!allowed.has(origin)) return forbidden(c);
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Access-Control-Expose-Headers", "Retry-After");
    await next();
  };
}

function preflight(method: "GET" | "POST") {
  return (c: Context) => {
    c.header("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
    const headers = c.req.header("access-control-request-headers")?.toLowerCase().split(",") ?? [];
    if (
      c.req.header("access-control-request-method") !== method ||
      headers.some((h) => !["content-type", "authorization"].includes(h.trim()))
    )
      return forbidden(c);
    c.header("Access-Control-Allow-Methods", method);
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    c.header("Access-Control-Max-Age", "600");
    return c.body(null, 204);
  };
}

export function bookingRoutes(deps: AppDeps, auth: Auth, limiter: RateLimiter) {
  const { config } = deps;
  const limit = (scope: string) =>
    rateLimit({ limiter, scope, rule: config.rateLimit.auth, trustProxy: config.trustProxy });
  const body = bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json(errorBody("validation_error", "Request too large"), 413),
  });
  const open: MiddlewareHandler = async (_c, next) => {
    assertOnlineBookingEnabled(await getSalonSettings(deps.db), "client");
    await next();
  };
  function client(c: Context) {
    const token = c.req.header("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    if (!token) throw new DomainError("unauthorized", "Booking token required");
    return clientForToken(deps, storefront(c, config), token);
  }

  return new Hono<BookingEnv>()
    .onError((error, c) => {
      if (!(error instanceof DomainError)) throw error;
      return c.json(errorBody(error.code, "Booking request failed"), errorStatus[error.code]);
    })
    .use("*", async (c, next) => {
      if (
        c.req.method === "POST" &&
        c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      )
        return c.json(errorBody("validation_error", "JSON required"), 415);
      await next();
    })
    .options("/catalog", preflight("GET"))
    .options("/slots", preflight("GET"))
    .options("/quote", preflight("POST"))
    .options("/code", preflight("POST"))
    .options("/verify", preflight("POST"))
    .options("/bookings", preflight("POST"))
    .options("/bookings/:id", preflight("GET"))
    .get("/catalog", async (c) =>
      c.json(
        bookingCatalogSchema.parse({
          ...(await bookingCatalog(deps)),
          ...(c.get("access").view.enabled
            ? { turnstileSiteKey: c.get("access").view.siteKey }
            : {}),
        }),
      ),
    )
    .get("/slots", async (c) => {
      const input = parseOrThrow(bookingSlotQuerySchema, c.req.query());
      return c.json(bookingAvailabilitySchema.parse(await bookingSlots(deps, input)));
    })
    .post("/quote", body, async (c) => {
      const input = parseOrThrow(bookingSelectionSchema, await readJson(c));
      return c.json(bookingQuoteSchema.parse(await bookingQuote(deps, input)));
    })
    .post("/code", limit("booking-code"), body, open, async (c) => {
      const input = parseOrThrow(bookingCodeRequestSchema, await readJson(c));
      await checkChallenge(deps, c.get("access"), storefront(c, config), input.turnstileToken);
      return c.json(
        bookingChallengeSchema.parse(await requestCode(deps, storefront(c, config), input)),
      );
    })
    .post("/verify", limit("booking-verify"), body, open, async (c) => {
      const input = parseOrThrow(bookingCodeVerificationSchema, await readJson(c));
      return c.json(
        bookingTokenSchema.parse(await verifyCode(deps, auth, storefront(c, config), input)),
      );
    })
    .post("/bookings", limit("booking-create"), body, async (c) => {
      const principal = await client(c);
      const input = parseOrThrow(bookingSubmissionSchema, await readJson(c));
      return c.json(bookingResultSchema.parse(await submitBooking(deps, principal, input)), 201);
    })
    .get("/bookings/:id", async (c) => {
      const principal = await client(c);
      const id = parseOrThrow(idSchema, c.req.param("id"));
      return c.json(bookingResultSchema.parse(await bookingStatus(deps, principal, id)));
    });
}
