import {
  createPaymentHookSchema,
  idSchema,
  startTerminalChargeSchema,
  startVisitTerminalChargeSchema,
  updatePaymentHookSchema,
  updateTerminalConnectionSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  createPaymentHook,
  deletePaymentHook,
  listPaymentHooks,
  retryPaymentHook,
  testPaymentHook,
  updatePaymentHook,
} from "./payment-hooks";
import {
  cancelTerminalCharge,
  connectTerminal,
  currentTerminalCharge,
  disconnectTerminal,
  getTerminal,
  settleUnrecorded,
  startTerminalCharge,
  startVisitTerminalCharge,
  testTerminal,
} from "./terminal";

const id = (value: string) => parseOrThrow(idSchema, value);
const PRIVATE = { "Cache-Control": "private, no-store" };

/** Terminals of the counter methods and payment hooks, under `/admin/commerce`. */
export function paymentHookRoutes(deps: AppDeps) {
  return new Hono<AppEnv>()
    .get("/counter-methods/:id/terminal", async (c) =>
      c.json(await getTerminal(deps, id(c.req.param("id")), c.get("principal")), 200, PRIVATE),
    )
    .put("/counter-methods/:id/terminal", async (c) =>
      c.json(
        await connectTerminal(
          deps,
          id(c.req.param("id")),
          parseOrThrow(updateTerminalConnectionSchema, await readJson(c)),
          c.get("principal"),
        ),
        200,
        PRIVATE,
      ),
    )
    .delete("/counter-methods/:id/terminal", async (c) =>
      c.json(await disconnectTerminal(deps, id(c.req.param("id")), c.get("principal"))),
    )
    .post("/counter-methods/:id/terminal/test", async (c) =>
      c.json(await testTerminal(deps, id(c.req.param("id")), c.get("principal"))),
    )
    .post("/checkouts/:id/terminal-charges", async (c) =>
      c.json(
        await startTerminalCharge(
          deps,
          id(c.req.param("id")),
          parseOrThrow(startTerminalChargeSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
        PRIVATE,
      ),
    )
    .post("/visits/:id/terminal-charges", async (c) =>
      c.json(
        await startVisitTerminalCharge(
          deps,
          id(c.req.param("id")),
          parseOrThrow(startVisitTerminalChargeSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
        PRIVATE,
      ),
    )
    .get("/checkouts/:id/terminal-charges/current", async (c) =>
      c.json(
        { charge: await currentTerminalCharge(deps, id(c.req.param("id")), c.get("principal")) },
        200,
        PRIVATE,
      ),
    )
    .post("/terminal-charges/:id/cancel", async (c) =>
      c.json(await cancelTerminalCharge(deps, id(c.req.param("id")), c.get("principal"))),
    )
    .post("/terminal-charges/:id/record", async (c) =>
      c.json(await settleUnrecorded(deps, id(c.req.param("id")), "record", c.get("principal"))),
    )
    .post("/terminal-charges/:id/resolve", async (c) =>
      c.json(await settleUnrecorded(deps, id(c.req.param("id")), "resolve", c.get("principal"))),
    )
    .get("/payment-hooks", async (c) =>
      c.json({ hooks: await listPaymentHooks(deps, c.get("principal")) }, 200, PRIVATE),
    )
    .post("/payment-hooks", async (c) =>
      c.json(
        await createPaymentHook(
          deps,
          parseOrThrow(createPaymentHookSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
        PRIVATE,
      ),
    )
    .patch("/payment-hooks/:id", async (c) =>
      c.json(
        await updatePaymentHook(
          deps,
          id(c.req.param("id")),
          parseOrThrow(updatePaymentHookSchema, await readJson(c)),
          c.get("principal"),
        ),
        200,
        PRIVATE,
      ),
    )
    .delete("/payment-hooks/:id", async (c) => {
      await deletePaymentHook(deps, id(c.req.param("id")), c.get("principal"));
      return c.json({ ok: true });
    })
    .post("/payment-hooks/:id/test", async (c) =>
      c.json(await testPaymentHook(deps, id(c.req.param("id")), c.get("principal"))),
    )
    .post("/payment-hooks/:id/deliveries/:deliveryId/retry", async (c) =>
      c.json(
        await retryPaymentHook(
          deps,
          id(c.req.param("id")),
          id(c.req.param("deliveryId")),
          c.get("principal"),
        ),
        200,
        PRIVATE,
      ),
    );
}
