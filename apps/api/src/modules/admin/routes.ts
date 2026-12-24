import {
  type ChangeRoleResponse,
  changeRoleRequestSchema,
  createStaffAccountRequestSchema,
  idSchema,
  ownerCalendarInputSchema,
  reviewedStaffRoleInputSchema,
  reviewedUnlinkedRoleInputSchema,
  unlinkedAccountLookupSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../../app";
import {
  createOwnerCalendar,
  assignRole,
  lookupUnlinkedAccount,
  provisionStaffAccount,
} from "../../auth/accounts";
import type { Auth } from "../../auth/auth";
import { requireRole } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { DomainError } from "../../errors";
import { parseOrThrow, readJson } from "../../http";
import { updates } from "./updates";

const ownerOnly = createMiddleware<AppEnv>(async (c, next) => {
  requireRole(c.get("principal"), "owner");
  await next();
});

/** Owner-only account administration. Mounted behind `requireAuth`. */
export function adminRoutes(deps: AppDeps, auth: Auth) {
  const { db, now = () => new Date() } = deps;
  return (
    new Hono<AppEnv>()
      // Scoped to this router's own paths: a `use("*")` here would leak onto every other
      // router mounted under /admin.
      .get("/updates", ownerOnly, updates(deps.config.updates))
      .post("/updates", ownerOnly, updates(deps.config.updates))
      .use("/staff-accounts", ownerOnly)
      .use("/users/*", ownerOnly)
      .post("/accounts/my-calendar", ownerOnly, async (c) => {
        const { displayName } = parseOrThrow(ownerCalendarInputSchema, await readJson(c));
        return c.json(await createOwnerCalendar(db, c.get("principal").userId, displayName), 201);
      })
      .post("/accounts/lookup", ownerOnly, async (c) => {
        const { email } = parseOrThrow(unlinkedAccountLookupSchema, await readJson(c));
        c.header("Cache-Control", "private, no-store");
        return c.json(
          await lookupUnlinkedAccount(
            db,
            c.get("principal").userId,
            email,
            deps.config.syncReplicaGeneration,
          ),
        );
      })
      .put("/accounts/role/reviewed", ownerOnly, async (c) => {
        const { userId, role, ...input } = parseOrThrow(
          reviewedUnlinkedRoleInputSchema,
          await readJson(c),
        );
        const { staffId, clientId } = await assignRole(
          db,
          userId,
          role,
          { actorUserId: c.get("principal").userId },
          { now: now(), review: { generation: deps.config.syncReplicaGeneration, input } },
        );
        c.header("Cache-Control", "private, no-store");
        const response: ChangeRoleResponse = { userId, role, staffId, clientId };
        return c.json(response);
      })
      .post("/staff-accounts", async (c) => {
        const body = parseOrThrow(createStaffAccountRequestSchema, await readJson(c));
        if (c.get("desktopRequest") && !body.existingCalendar && !body.newCalendar)
          throw new DomainError("validation_error", "Explicitly choose a staff calendar operation");
        const response = await provisionStaffAccount(
          { auth, db },
          deps.config,
          body,
          c.get("principal").userId,
          c.req.raw,
        );
        return c.json(response, 201);
      })
      .patch("/users/:id/role", async (c) => {
        const principal = c.get("principal");
        const userId = c.req.param("id");
        const { role } = parseOrThrow(changeRoleRequestSchema, await readJson(c));
        const result = await assignRole(
          db,
          userId,
          role,
          { actorUserId: principal.userId },
          { now: now() },
        );
        const response: ChangeRoleResponse = result;
        return c.json(response);
      })
      .put("/staff/:id/account-role/reviewed", ownerOnly, async (c) => {
        const principal = c.get("principal");
        const staffId = parseOrThrow(idSchema, c.req.param("id")).toLowerCase();
        const { accountId, role, ...input } = parseOrThrow(
          reviewedStaffRoleInputSchema,
          await readJson(c),
        );
        const result = await assignRole(
          db,
          accountId,
          role,
          { actorUserId: principal.userId },
          {
            now: now(),
            review: { staffId, generation: deps.config.syncReplicaGeneration, input },
          },
        );
        if (!result.reviewedAccess) throw new Error("Reviewed role mutation returned no access");
        return c.json(result.reviewedAccess);
      })
  );
}
