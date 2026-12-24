import { idSchema, saveFamilyMemberSchema } from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  addClientFamily,
  addOwnFamily,
  archiveClientFamily,
  archiveOwnFamily,
  clientFamily,
  type FamilyDeps,
  ownFamily,
  updateClientFamily,
  updateOwnFamily,
} from "./service";

const router = () =>
  new Hono<AppEnv>().use("*", async (c, next) => {
    c.header("cache-control", "private, no-store");
    await next();
  });

const familyDeps = ({ db, now = () => new Date() }: AppDeps): FamilyDeps => ({ db, now });
const id = (value: string | undefined) => parseOrThrow(idSchema, value);

/** Mounted at `/me/family`. */
export function clientFamilyRoutes(app: AppDeps) {
  const deps = familyDeps(app);
  return router()
    .get("/", async (c) => c.json(await ownFamily(deps, c.get("principal"))))
    .post("/", async (c) =>
      c.json(
        await addOwnFamily(
          deps,
          c.get("principal"),
          parseOrThrow(saveFamilyMemberSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .put("/:id", async (c) =>
      c.json(
        await updateOwnFamily(
          deps,
          c.get("principal"),
          id(c.req.param("id")),
          parseOrThrow(saveFamilyMemberSchema, await readJson(c)),
        ),
      ),
    )
    .delete("/:id", async (c) =>
      c.json(await archiveOwnFamily(deps, c.get("principal"), id(c.req.param("id")))),
    );
}

/** Mounted at `/admin/client-family`. */
export function staffFamilyRoutes(app: AppDeps) {
  const deps = familyDeps(app);
  return router()
    .get("/:clientId", async (c) =>
      c.json(await clientFamily(deps, c.get("principal"), id(c.req.param("clientId")))),
    )
    .post("/:clientId", async (c) =>
      c.json(
        await addClientFamily(
          deps,
          c.get("principal"),
          id(c.req.param("clientId")),
          parseOrThrow(saveFamilyMemberSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .put("/:clientId/:id", async (c) =>
      c.json(
        await updateClientFamily(
          deps,
          c.get("principal"),
          id(c.req.param("clientId")),
          id(c.req.param("id")),
          parseOrThrow(saveFamilyMemberSchema, await readJson(c)),
        ),
      ),
    )
    .delete("/:clientId/:id", async (c) =>
      c.json(
        await archiveClientFamily(
          deps,
          c.get("principal"),
          id(c.req.param("clientId")),
          id(c.req.param("id")),
        ),
      ),
    );
}
