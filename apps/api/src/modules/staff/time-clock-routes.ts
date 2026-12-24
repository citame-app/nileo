import {
  idSchema,
  timeClockCorrectionSchema,
  timeClockCreateSchema,
  timeClockPunchSchema,
  timeClockQuerySchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  clockIn,
  clockOut,
  correctTimeEntry,
  createTimeEntry,
  listTimeClock,
  timeClockCsv,
  timeClockStatus,
} from "./time-clock";

const noStore = { "Cache-Control": "private, no-store" };

export function timeClockRoutes({ db, now = () => new Date() }: AppDeps) {
  return new Hono<AppEnv>()
    .get("/", async (c) =>
      c.json(await timeClockStatus(db, c.get("principal"), now()), 200, noStore),
    )
    .post("/clock-in", async (c) =>
      c.json(
        await clockIn(
          db,
          c.get("principal"),
          parseOrThrow(timeClockPunchSchema, await readJson(c)),
          now(),
        ),
        201,
      ),
    )
    .post("/clock-out", async (c) =>
      c.json(
        await clockOut(
          db,
          c.get("principal"),
          parseOrThrow(timeClockPunchSchema, await readJson(c)),
          now(),
        ),
      ),
    )
    .get("/entries", async (c) =>
      c.json(
        await listTimeClock(
          db,
          c.get("principal"),
          parseOrThrow(timeClockQuerySchema, c.req.query()),
        ),
        200,
        noStore,
      ),
    )
    .on(["GET", "HEAD"], "/entries/export", async (c) =>
      timeClockCsv(
        db,
        c.get("principal"),
        parseOrThrow(timeClockQuerySchema, c.req.query()),
        c.req.method === "HEAD",
      ),
    )
    .post("/entries", async (c) =>
      c.json(
        await createTimeEntry(
          db,
          c.get("principal"),
          parseOrThrow(timeClockCreateSchema, await readJson(c)),
          now(),
        ),
        201,
      ),
    )
    .put("/entries/:id", async (c) =>
      c.json(
        await correctTimeEntry(
          db,
          c.get("principal"),
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(timeClockCorrectionSchema, await readJson(c)),
          now(),
        ),
      ),
    );
}
