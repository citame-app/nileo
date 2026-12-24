import {
  connectChainCalendarSchema,
  connectExternalCalendarSchema,
  idSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import { chainDeps } from "../chain/routes";
import {
  type CalendarImportDeps,
  connectChainCalendar,
  connectExternalCalendar,
  listExternalCalendars,
  refreshExternalCalendar,
  removeExternalCalendar,
} from "./service";

const id = (value: string | undefined) => parseOrThrow(idSchema, value);

/** Mounted at `/admin/staff-calendars/:staffId`. */
export function calendarImportRoutes(app: AppDeps) {
  const { db, config, calendarFetch, calendarLookup, now = () => new Date() } = app;
  const deps: CalendarImportDeps = {
    db,
    secret: config.auth.secret,
    now,
    fetch: calendarFetch,
    lookup: calendarLookup,
    chain: chainDeps(app),
  };
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.header("cache-control", "private, no-store");
      await next();
    })
    .get("/:staffId", async (c) =>
      c.json(await listExternalCalendars(deps, c.get("principal"), id(c.req.param("staffId")))),
    )
    .post("/:staffId", async (c) =>
      c.json(
        await connectExternalCalendar(
          deps,
          c.get("principal"),
          id(c.req.param("staffId")),
          parseOrThrow(connectExternalCalendarSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .post("/:staffId/chain", async (c) =>
      c.json(
        await connectChainCalendar(
          deps,
          c.get("principal"),
          id(c.req.param("staffId")),
          parseOrThrow(connectChainCalendarSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .post("/:staffId/:id/refresh", async (c) =>
      c.json(
        await refreshExternalCalendar(
          deps,
          c.get("principal"),
          id(c.req.param("staffId")),
          id(c.req.param("id")),
        ),
      ),
    )
    .delete("/:staffId/:id", async (c) =>
      c.json(
        await removeExternalCalendar(
          deps,
          c.get("principal"),
          id(c.req.param("staffId")),
          id(c.req.param("id")),
        ),
      ),
    );
}
