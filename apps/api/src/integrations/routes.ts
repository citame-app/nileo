import {
  apiKeyInputSchema,
  apiKeyListSchema,
  chainArrivalInputSchema,
  chainClientLookupSchema,
  chainQuerySchema,
  chainRedemptionRequestSchema,
  chainReversalRequestSchema,
  chainSignInRequestSchema,
  chainStaffBusyQuerySchema,
  createdApiKeySchema,
  type IntegrationScope,
  idSchema,
  integrationAvailabilitySchema,
  integrationBookingSchema,
  integrationPhoneSchema,
  integrationQuoteSchema,
  visitAvailabilitySchema,
} from "@sob/contracts";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../app";
import { requireRole } from "../auth/policy";
import type { AppEnv } from "../auth/principal";
import { DomainError } from "../errors";
import { errorBody, parseOrThrow, readJson } from "../http";
import { findAvailability } from "../modules/availability/service";
import { clientByRef, lookupClients } from "../modules/chain/clients";
import { redeemHere, reverseHere } from "../modules/chain/redeem";
import { centreHello, centreSummary } from "../modules/chain/service";
import { issueSignInTicket } from "../modules/chain/sign-in";
import { staffBusy } from "../modules/chain/staff-busy";
import { cancelArrival, getArrival, receiveArrival } from "../modules/chain/stock";
import { gatewayFor } from "../modules/commerce/hosted-tenders";
import { previewPeakSlot } from "../modules/peak-prices/service";
import { listServices } from "../modules/services/service";
import { getSalonSettings } from "../modules/settings/service";
import { listStaff } from "../modules/staff/service";
import { cloudCommand, cloudVisitCommand } from "./cloud";
import { cloudQuote, cloudQuoteSchema, splitSlots } from "./cloud-plan";
import {
  apiKeyFrom,
  createApiKey,
  type IntegrationKey,
  listApiKeys,
  revokeApiKey,
  verifyApiKey,
} from "./keys";
import { bookForCaller, cancelForCaller, upcomingAppointments } from "./service";

/** Owner-only key management, behind the normal dashboard session. */
export function apiKeyAdminRoutes({ db, now = () => new Date() }: AppDeps) {
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      requireRole(c.get("principal"), "owner");
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .get("/", async (c) => c.json(apiKeyListSchema.parse({ keys: await listApiKeys(db) })))
    .post("/", bodyLimit({ maxSize: 4096 }), async (c) => {
      const input = parseOrThrow(apiKeyInputSchema, await readJson(c));
      const created = await createApiKey(db, c.get("principal").userId, input);
      return c.json(createdApiKeySchema.parse(created), 201);
    })
    .delete("/:id", async (c) => {
      const id = parseOrThrow(idSchema, c.req.param("id"));
      await revokeApiKey(db, c.get("principal").userId, id, now());
      return c.body(null, 204);
    });
}

type KeyEnv = { Variables: { apiKey: IntegrationKey } };

export async function catalog(db: AppDeps["db"]) {
  const [services, staff, settings] = await Promise.all([
    listServices(db),
    listStaff(db),
    getSalonSettings(db),
  ]);
  return { salon: settings.name, timezone: settings.timezone, services, staff };
}

/** REST for integrations: `Authorization: Bearer ctm_…`. Cookies are never read here. */
export function integrationRoutes(deps: AppDeps) {
  const { db, now = () => new Date() } = deps;
  const app = new Hono<KeyEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const secret = apiKeyFrom(c.req.header("authorization"));
    const key = secret ? await verifyApiKey(db, secret, now()) : null;
    if (!key) return c.json(errorBody("unauthorized", "A valid API key is required"), 401);
    if (key.cloud && c.req.path.includes("/appointments"))
      throw new DomainError("forbidden", "Use the Cloud visit protocol");
    c.set("apiKey", key);
    await next();
  });
  const scope =
    (needed: IntegrationScope): MiddlewareHandler<KeyEnv> =>
    async (c, next) => {
      if (!c.get("apiKey").scopes.includes(needed))
        throw new DomainError("forbidden", `This key lacks the "${needed}" permission`);
      await next();
    };
  const limit = bodyLimit({ maxSize: 8192 });
  const context = (key: IntegrationKey, caller?: string) => ({ db, key, now: now(), caller });

  return app
    .get("/services", scope("catalog:read"), async (c) => c.json(await catalog(db)))
    .get("/chain/hello", async (c) => {
      const scopes = c.get("apiKey").scopes;
      if (!scopes.some((item) => item.startsWith("chain:")))
        throw new DomainError("forbidden", "This key has no chain permission");
      return c.json(await centreHello(db, scopes));
    })
    .post("/chain/sign-in", scope("chain:sign-in"), limit, async (c) => {
      const { email } = parseOrThrow(chainSignInRequestSchema, await readJson(c));
      return c.json(await issueSignInTicket(deps, email, c.get("apiKey").id));
    })
    .get("/chain/staff-busy", scope("chain:staff"), async (c) => {
      const query = parseOrThrow(chainStaffBusyQuerySchema, c.req.query());
      return c.json(await staffBusy(db, query));
    })
    .post(
      "/chain/stock-arrivals",
      scope("chain:stock"),
      bodyLimit({ maxSize: 65536 }),
      async (c) => {
        const input = parseOrThrow(chainArrivalInputSchema, await readJson(c));
        return c.json(await receiveArrival(db, input, c.get("apiKey").id));
      },
    )
    .post("/chain/stock-arrivals/:id/cancel", scope("chain:stock"), async (c) =>
      c.json(
        await cancelArrival(db, parseOrThrow(idSchema, c.req.param("id")), c.get("apiKey").id),
      ),
    )
    .get("/chain/stock-arrivals/:id", scope("chain:stock"), async (c) =>
      c.json(await getArrival(db, parseOrThrow(idSchema, c.req.param("id")))),
    )
    .post("/chain/clients/lookup", scope("chain:clients"), limit, async (c) => {
      const query = parseOrThrow(chainClientLookupSchema, await readJson(c));
      return c.json(await lookupClients(db, query, c.get("apiKey").id, now()));
    })
    .get("/chain/clients/:ref", scope("chain:clients"), async (c) => {
      const ref = parseOrThrow(idSchema, c.req.param("ref"));
      return c.json(await clientByRef(db, ref, c.get("apiKey").id, now()));
    })
    .post("/chain/redemptions", scope("chain:redeem"), limit, async (c) => {
      const input = parseOrThrow(chainRedemptionRequestSchema, await readJson(c));
      return c.json(await redeemHere(db, input, c.get("apiKey").id, now()), 201);
    })
    .post("/chain/redemptions/:id/reverse", scope("chain:redeem"), limit, async (c) => {
      const id = parseOrThrow(idSchema, c.req.param("id"));
      const { from } = parseOrThrow(chainReversalRequestSchema, await readJson(c));
      return c.json(await reverseHere(db, id, from, c.get("apiKey").id, now()));
    })
    .get("/chain/summary", scope("chain:read"), async (c) => {
      const query = parseOrThrow(chainQuerySchema, c.req.query());
      return c.json(await centreSummary(db, query));
    })
    .get("/availability", scope("catalog:read"), async (c) => {
      const query = c.req.query();
      const input = parseOrThrow(integrationAvailabilitySchema, {
        ...query,
        serviceIds: (query.serviceIds ?? "").split(",").filter(Boolean),
      });
      return c.json(await findAvailability(db, input, now(), { onlineOnly: true }));
    })
    .post("/quote", scope("catalog:read"), limit, async (c) => {
      const input = parseOrThrow(integrationQuoteSchema, await readJson(c));
      return c.json(
        await previewPeakSlot(db, input.serviceIds, input.startsAt, true, undefined, input.staffId),
      );
    })
    .post("/cloud/availability", scope("catalog:read"), limit, async (c) => {
      if (!c.get("apiKey").cloud) throw new DomainError("forbidden", "Cloud pairing required");
      const input = parseOrThrow(visitAvailabilitySchema, await readJson(c));
      return c.json(
        await splitSlots(
          db,
          input.date,
          input.parts.map((p) => {
            if (!p.staffId) throw new DomainError("validation_error", "Select each professional");
            return { ...p, staffId: p.staffId };
          }),
          now(),
        ),
      );
    })
    .post("/cloud/quote", scope("catalog:read"), limit, async (c) => {
      if (!c.get("apiKey").cloud) throw new DomainError("forbidden", "Cloud pairing required");
      return c.json(await cloudQuote(db, parseOrThrow(cloudQuoteSchema, await readJson(c))));
    })
    .post("/cloud/visits", scope("bookings:write"), bodyLimit({ maxSize: 524288 }), async (c) =>
      c.json(
        await cloudVisitCommand(
          context(c.get("apiKey")),
          parseOrThrow(cloudCommand, await readJson(c)),
          await gatewayFor(deps),
        ),
      ),
    )
    .get("/appointments", scope("bookings:read"), async (c) => {
      const ctx = context(c.get("apiKey"), c.req.header("x-customer-number"));
      return c.json({ appointments: await upcomingAppointments(ctx, c.req.query("phone")) });
    })
    .post("/appointments", scope("bookings:write"), limit, async (c) => {
      const input = parseOrThrow(integrationBookingSchema, await readJson(c));
      const ctx = context(c.get("apiKey"), c.req.header("x-customer-number"));
      const result = await bookForCaller(ctx, input);
      return c.json(result, result.replayed ? 200 : 201);
    })
    .post("/appointments/:id/cancel", scope("bookings:write"), limit, async (c) => {
      const id = parseOrThrow(idSchema, c.req.param("id"));
      const { phone } = parseOrThrow(integrationPhoneSchema, await readJson(c));
      const ctx = context(c.get("apiKey"), c.req.header("x-customer-number"));
      return c.json({ appointment: await cancelForCaller(ctx, id, phone) });
    });
}
