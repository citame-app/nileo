import { deskPinInputSchema, deskSettingsSchema, deskUnlockSchema, idSchema } from "@sob/contracts";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppDeps } from "../../app";
import { requireRole } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  deskOperators,
  deskTeam,
  readDeskSettings,
  revealDeskPin,
  saveDeskSettings,
  setDeskPin,
  unlockDesk,
} from "./service";

const noStore = { "Cache-Control": "private, no-store" };

export function deskAdminRoutes({ db, config }: AppDeps, unlockLimit: MiddlewareHandler<AppEnv>) {
  const secret = config.auth.secret;
  return new Hono<AppEnv>()
    .get("/settings", async (c) => {
      requireRole(c.get("principal"), "owner", "staff");
      return c.json(await readDeskSettings(db), 200, noStore);
    })
    .post("/unlock", unlockLimit, async (c) => {
      const { pin } = parseOrThrow(deskUnlockSchema, await readJson(c));
      return c.json(await unlockDesk(db, secret, c.get("principal"), pin), 200, noStore);
    })
    .get("/", async (c) => c.json(await deskTeam(db, secret, c.get("principal")), 200, noStore))
    .put("/", async (c) =>
      c.json(
        await saveDeskSettings(
          db,
          secret,
          parseOrThrow(deskSettingsSchema, await readJson(c)),
          c.get("principal"),
        ),
        200,
        noStore,
      ),
    )
    .put("/pins/:staffId", async (c) => {
      const { pin } = parseOrThrow(deskPinInputSchema, await readJson(c));
      const staffId = parseOrThrow(idSchema, c.req.param("staffId"));
      return c.json(await setDeskPin(db, secret, staffId, pin, c.get("principal")), 200, noStore);
    })
    .post("/pins/:staffId/reveal", async (c) => {
      const staffId = parseOrThrow(idSchema, c.req.param("staffId"));
      return c.json(await revealDeskPin(db, secret, staffId, c.get("principal")), 200, noStore);
    })
    .get("/operators", async (c) =>
      c.json(await deskOperators(db, secret, c.get("principal")), 200, noStore),
    );
}
