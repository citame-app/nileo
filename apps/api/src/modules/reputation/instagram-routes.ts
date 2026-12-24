import {
  instagramConnectSchema,
  instagramImportSchema,
  instagramMediaQuerySchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  connectInstagram,
  disconnectInstagram,
  type InstagramDeps,
  importInstagram,
  instagramMedia,
  instagramStatus,
} from "./instagram";

export function instagramRoutes({ db, config, instagramFetch, now = () => new Date() }: AppDeps) {
  const deps: InstagramDeps = { db, secret: config.auth.secret, fetch: instagramFetch, now };
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.header("cache-control", "private, no-store");
      await next();
    })
    .get("/", async (c) => c.json(await instagramStatus(deps, c.get("principal"))))
    .put("/", async (c) =>
      c.json(
        await connectInstagram(
          deps,
          c.get("principal"),
          parseOrThrow(instagramConnectSchema, await readJson(c)),
        ),
      ),
    )
    .delete("/", async (c) => c.json(await disconnectInstagram(deps, c.get("principal"))))
    .get("/media", async (c) =>
      c.json(
        await instagramMedia(
          deps,
          c.get("principal"),
          parseOrThrow(instagramMediaQuerySchema, c.req.query()).after,
        ),
      ),
    )
    .post("/import", async (c) =>
      c.json(
        await importInstagram(
          deps,
          c.get("principal"),
          parseOrThrow(instagramImportSchema, await readJson(c)),
        ),
        201,
      ),
    );
}
