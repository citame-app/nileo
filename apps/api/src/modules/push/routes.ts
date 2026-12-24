import {
  idSchema,
  type PushDevice,
  type PushDeviceList,
  type PushPreferences,
  type PushStatus,
  pushDeviceInputSchema,
  updatePushPreferencesSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  getPushPreferences,
  listPushDevices,
  pushStatus,
  registerPushDevice,
  removePushDevice,
  requirePushAccount,
  updatePushPreferences,
} from "./service";

const noStore = { "Cache-Control": "private, no-store" };

/** Mounted at `/me` (session or app token required). Staff and owners only. */
export function pushRoutes({ db, config }: Pick<AppDeps, "db" | "config">) {
  const push = config.notifications.push;
  return new Hono<AppEnv>()
    .get("/push-status", (c) => {
      requirePushAccount(c.get("principal"));
      return c.json<PushStatus>(pushStatus(push), 200, noStore);
    })
    .get("/push-devices", async (c) =>
      c.json<PushDeviceList>(await listPushDevices(db, c.get("principal")), 200, noStore),
    )
    .put("/push-devices/:id", async (c) => {
      const principal = c.get("principal");
      requirePushAccount(principal);
      const id = parseOrThrow(idSchema, c.req.param("id"));
      const input = parseOrThrow(pushDeviceInputSchema, await readJson(c));
      const { device, created } = await registerPushDevice(db, principal, push, id, input);
      return c.json<PushDevice>(device, created ? 201 : 200, noStore);
    })
    .delete("/push-devices/:id", async (c) => {
      const principal = c.get("principal");
      requirePushAccount(principal);
      await removePushDevice(db, principal, parseOrThrow(idSchema, c.req.param("id")));
      return c.body(null, 204);
    })
    .get("/push-preferences", async (c) =>
      c.json<PushPreferences>(await getPushPreferences(db, c.get("principal")), 200, noStore),
    )
    .put("/push-preferences", async (c) => {
      const principal = c.get("principal");
      requirePushAccount(principal);
      const input = parseOrThrow(updatePushPreferencesSchema, await readJson(c));
      return c.json<PushPreferences>(
        await updatePushPreferences(db, principal, input),
        200,
        noStore,
      );
    });
}
