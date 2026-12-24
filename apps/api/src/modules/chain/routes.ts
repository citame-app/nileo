import {
  chainCentreInputSchema,
  chainCentreUpdateSchema,
  chainClientImportSchema,
  chainClientLookupSchema,
  chainPaymentInputSchema,
  chainQuerySchema,
  chainShipmentInputSchema,
  idSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../../app";
import { requireRole } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import { importChainClient, listClientCentres, searchChainClients } from "./clients";
import { chainSettlement, listChainPayments, listRedeemCentres, payWithChain } from "./redeem";
import {
  addCentre,
  type ChainDeps,
  chainOverview,
  listCentres,
  publicChain,
  refreshCentres,
  removeCentre,
  signInAt,
  updateCentre,
} from "./service";
import { cancelShipment, listShipments, sendShipment } from "./stock";

export function chainDeps({
  db,
  config,
  chainFetch,
  chainLocal,
  chainLookup,
  now = () => new Date(),
}: AppDeps): ChainDeps {
  return {
    db,
    secret: config.auth.secret,
    now,
    ownOrigin: config.auth.baseURL,
    fetch: chainFetch,
    local: chainLocal,
    lookup: chainLookup,
  };
}

/** Mounted at `/admin/chain`; each service checks its own permission (centres are owner-only). */
export function chainAdminRoutes(app: AppDeps) {
  const deps = chainDeps(app);
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    })
    .get("/centres", async (c) => c.json(await listCentres(deps, c.get("principal"))))
    .post("/centres", bodyLimit({ maxSize: 4096 }), async (c) => {
      const input = parseOrThrow(chainCentreInputSchema, await readJson(c));
      return c.json(await addCentre(deps, c.get("principal"), input), 201);
    })
    .patch("/centres/:id", bodyLimit({ maxSize: 1024 }), async (c) => {
      const input = parseOrThrow(chainCentreUpdateSchema, await readJson(c));
      const id = parseOrThrow(idSchema, c.req.param("id"));
      return c.json(await updateCentre(deps, c.get("principal"), id, input));
    })
    .post("/centres/refresh", async (c) => {
      requireRole(c.get("principal"), "owner");
      await refreshCentres(deps);
      return c.json(await listCentres(deps, c.get("principal")));
    })
    .post("/centres/:id/sign-in", async (c) => {
      const id = parseOrThrow(idSchema, c.req.param("id"));
      return c.json(await signInAt(deps, c.get("principal"), id));
    })
    .delete("/centres/:id", async (c) => {
      await removeCentre(deps, c.get("principal"), parseOrThrow(idSchema, c.req.param("id")));
      return c.body(null, 204);
    })
    .get("/shipments", async (c) => c.json(await listShipments(deps.db, c.get("principal"))))
    .post("/shipments", bodyLimit({ maxSize: 16384 }), async (c) => {
      const input = parseOrThrow(chainShipmentInputSchema, await readJson(c));
      return c.json(await sendShipment(deps, c.get("principal"), input), 201);
    })
    .post("/shipments/:id/cancel", async (c) => {
      const id = parseOrThrow(idSchema, c.req.param("id"));
      return c.json(await cancelShipment(deps, c.get("principal"), id));
    })
    .get("/clients/centres", async (c) =>
      c.json(await listClientCentres(deps.db, c.get("principal"))),
    )
    .post("/clients/search", bodyLimit({ maxSize: 1024 }), async (c) => {
      const query = parseOrThrow(chainClientLookupSchema, await readJson(c));
      return c.json(await searchChainClients(deps, c.get("principal"), query));
    })
    .post("/clients/import", bodyLimit({ maxSize: 1024 }), async (c) => {
      const input = parseOrThrow(chainClientImportSchema, await readJson(c));
      return c.json(await importChainClient(deps, c.get("principal"), input), 201);
    })
    .get("/redeem/centres", async (c) =>
      c.json(await listRedeemCentres(deps.db, c.get("principal"))),
    )
    .get("/payments", async (c) => {
      const checkoutId = parseOrThrow(idSchema, c.req.query("checkoutId"));
      return c.json(await listChainPayments(deps.db, c.get("principal"), checkoutId));
    })
    .post("/payments", bodyLimit({ maxSize: 2048 }), async (c) => {
      const input = parseOrThrow(chainPaymentInputSchema, await readJson(c));
      return c.json(await payWithChain(deps, c.get("principal"), input), 201);
    })
    .get("/settlement", async (c) => {
      const query = parseOrThrow(chainQuerySchema, c.req.query());
      return c.json(await chainSettlement(deps.db, c.get("principal"), query));
    })
    .get("/overview", async (c) => {
      const query = parseOrThrow(chainQuerySchema, c.req.query());
      return c.json(await chainOverview(deps, c.get("principal"), query));
    });
}

/** Public, mounted at `/salon/chain`: the other centres the booking page offers. */
export function publicChainRoutes({ db }: Pick<AppDeps, "db">) {
  return new Hono().get("/", async (c) =>
    c.json(await publicChain(db), 200, { "Cache-Control": "public, max-age=300" }),
  );
}
