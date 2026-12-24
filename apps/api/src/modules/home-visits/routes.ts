import { homeVisitQuoteQuerySchema, idSchema, upsertHomeVisitZoneSchema } from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  createZone,
  deleteZone,
  listZones,
  offersHomeVisits,
  quoteHomeVisit,
  updateZone,
} from "./service";

const id = (value: string | undefined) => parseOrThrow(idSchema, value);

/** Mounted at `/admin/home-visits`. */
export function homeVisitAdminRoutes({ db }: AppDeps) {
  return new Hono<AppEnv>()
    .get("/zones", async (c) => c.json(await listZones(db, c.get("principal"))))
    .post("/zones", async (c) =>
      c.json(
        await createZone(
          db,
          c.get("principal"),
          parseOrThrow(upsertHomeVisitZoneSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .put("/zones/:id", async (c) =>
      c.json(
        await updateZone(
          db,
          c.get("principal"),
          id(c.req.param("id")),
          parseOrThrow(upsertHomeVisitZoneSchema, await readJson(c)),
        ),
      ),
    )
    .delete("/zones/:id", async (c) =>
      c.json(await deleteZone(db, c.get("principal"), id(c.req.param("id")))),
    );
}

/** Mounted at `/home-visits`: public, used by the booking flow. */
export function homeVisitPublicRoutes({ db }: AppDeps) {
  return new Hono<AppEnv>()
    .get("/", async (c) => c.json(await offersHomeVisits(db)))
    .get("/quote", async (c) =>
      c.json(
        await quoteHomeVisit(db, parseOrThrow(homeVisitQuoteQuerySchema, c.req.query()).postcode),
      ),
    );
}
