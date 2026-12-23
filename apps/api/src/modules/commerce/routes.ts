import {
  calendarQuerySchema,
  cancellationFeeChargeSchema,
  cancellationFeeListQuerySchema,
  cancellationFeeWaiverSchema,
  cashAdjustmentSchema,
  cashCloseSchema,
  cashOpenSchema,
  cashReopenSchema,
  checkoutAttributionSchema,
  checkoutListQuerySchema,
  checkoutPricesSchema,
  createCheckoutSchema,
  createCounterPaymentMethodSchema,
  idSchema,
  importedPartialPaymentSchema,
  importedPriceReviewSchema,
  importedSettlementSchema,
  importedUnpaidReviewResponseSchema,
  importedUnpaidReviewSchema,
  payoutIdSchema,
  payoutQuerySchema,
  permissionsFor,
  receiptEmailInputSchema,
  reconcileRefundSchema,
  refundRequestSchema,
  settlementImportSchema,
  reviseCheckoutSchema,
  startPaymentSchema,
  updateCounterPaymentMethodSchema,
  visitPaymentInputSchema,
} from "@sob/contracts";
import { checkoutPayment } from "@sob/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../../app";
import type { AppEnv, Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { errorBody, parseOrThrow, readJson } from "../../http";
import { cloudPaymentOrder } from "../../integrations/cloud-payments";
import type { PaymentGateways } from "../../payments/registry";
import { recurringSettings } from "../../payments/recurring-settings";
import { InvalidBankNotificationError, isPaymentProvider } from "../../payments/types";
import {
  chargeCancellationFee,
  listCancellationFees,
  waiveCancellationFee,
} from "../booking-protection/cancellation-fees";
import { checkoutRewardRoutes } from "../rewards/routes";
import { getSalonSettings } from "../settings/service";
import {
  compatibleBillingReasons,
  confirmImportedPartialPayment,
  confirmImportedSettlement,
  confirmImportedUnpaid,
  getImportedSettlement,
  previewImportedAppointmentPrice,
  previewImportedPartialPayment,
  reviewImportedAppointmentPrice,
} from "./appointment-billing";
import { reassignCheckoutLines } from "./attribution";
import { checkoutCatalogPrice } from "./catalog";
import { createCounterMethod, listCounterMethods, updateCounterMethod } from "./counter-methods";
import { paymentHookRoutes } from "./hook-routes";
import { bizumAvailable, checkoutBankTenders, gatewayFor, gatewaysFor } from "./hosted-tenders";
import { payoutTransactions, providerPayouts, reconcileSettlement } from "./payouts";
import { finalizeCheckoutPrices } from "./prices";
import { receiptRecipient, sendReceiptEmail } from "./receipt-email";
import {
  adjustCash,
  cancelRefund,
  closeCashSession,
  createCheckout,
  currentCashSession,
  executeRefund,
  getCheckout,
  listCashDrawers,
  listCheckouts,
  manualRefund,
  openCashSession,
  receiveBankNotification,
  reconcilePayment,
  reviseCheckout,
  reconcileRefund,
  reopenCashSession,
  requireOperator,
  resumeHostedPayment,
  startPayment,
  voidCheckout,
} from "./service";
import { receiveTerminalOutcome } from "./terminal";
import { unpaidAppointments } from "./unpaid";
import { collectVisitPayment, prepareVisitCheckouts } from "./visit-checkouts";

const operator = createMiddleware<AppEnv>(async (c, next) => {
  requireOperator(c.get("principal"));
  await next();
});
const checkoutId = (value: string) => parseOrThrow(idSchema, value);

function hostedContinuation(deps: AppDeps) {
  return new Hono<AppEnv>().post("/:id/payments/:paymentId/continue", async (c) => {
    const gateway = await gatewayFor(deps);
    return c.json(
      await resumeHostedPayment(
        deps.db,
        checkoutId(c.req.param("id")),
        checkoutId(c.req.param("paymentId")),
        c.get("principal"),
        gateway,
        bizumAvailable(gateway),
        deps.now?.() ?? new Date(),
      ),
      200,
      { "Cache-Control": "private, no-store" },
    );
  });
}

/** `onEmailQueued` wakes the account mail worker after a receipt email is queued. */
export function commerceAdminRoutes(deps: AppDeps, onEmailQueued: () => void = () => {}) {
  const withActions = (
    receipt: Awaited<ReturnType<typeof getCheckout>>,
    principal: Principal,
    gateways: PaymentGateways,
  ) => {
    const gateway = gateways.active;
    const permissions = permissionsFor(principal.role, principal.accessPreset);
    return {
      ...receipt,
      canRefund: permissions.refunds,
      canDispatchBankRefunds:
        permissions.refunds &&
        (gateway !== null ||
          receipt.payments.some(
            (payment) => payment.order && gateways.get(payment.provider ?? "redsys") !== null,
          )),
      ...checkoutBankTenders(deps, gateway),
      ...(permissions.refunds ? { refundReviewGeneration: deps.config.syncReplicaGeneration } : {}),
      ...(permissions.writeInventory && receipt.fulfilledAt
        ? { stockReturnGeneration: deps.config.syncReplicaGeneration }
        : {}),
    };
  };
  return new Hono<AppEnv>()
    .use("*", operator)
    .route("/", paymentHookRoutes(deps))
    .route("/checkouts", checkoutRewardRoutes(deps))
    .route("/checkouts", hostedContinuation(deps))
    .get("/catalog-price", async (c) => {
      const kind = c.req.query("kind");
      if (kind !== "service" && kind !== "product")
        throw new DomainError("not_found", "Catalog item not found");
      const current = await checkoutCatalogPrice(
        deps.db,
        kind,
        parseOrThrow(idSchema, c.req.query("id")),
      );
      return c.json(current, 200, { "Cache-Control": "private, no-store" });
    })
    .get("/unpaid", async (c) => {
      const query = parseOrThrow(calendarQuerySchema, c.req.query());
      const result = await unpaidAppointments(deps.db, query, c.get("principal"));
      for (const entry of result.billingReview ?? [])
        entry.reasons = compatibleBillingReasons(entry.reasons, query);
      return c.json(result, 200, { "Cache-Control": "private, no-store" });
    })
    .get("/appointments/:id/imported-price", async (c) =>
      c.json(
        await previewImportedAppointmentPrice(
          deps.db,
          checkoutId(c.req.param("id")),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/appointments/:id/imported-price", async (c) =>
      c.json(
        await reviewImportedAppointmentPrice(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(importedPriceReviewSchema, await readJson(c)),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
      ),
    )
    .get("/appointments/:id/imported-settlement", async (c) =>
      c.json(
        await getImportedSettlement(deps.db, checkoutId(c.req.param("id")), c.get("principal")),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/appointments/:id/imported-settlement", async (c) =>
      c.json(
        await confirmImportedSettlement(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(importedSettlementSchema, await readJson(c)),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/appointments/:id/imported-unpaid", async (c) =>
      c.json(
        importedUnpaidReviewResponseSchema.parse(
          await confirmImportedUnpaid(
            deps.db,
            checkoutId(c.req.param("id")),
            parseOrThrow(importedUnpaidReviewSchema, await readJson(c)),
            c.get("principal"),
            deps.now?.() ?? new Date(),
          ),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/appointments/:id/imported-partial-payment", async (c) =>
      c.json(
        await previewImportedPartialPayment(
          deps.db,
          checkoutId(c.req.param("id")),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/appointments/:id/imported-partial-payment", async (c) =>
      c.json(
        await confirmImportedPartialPayment(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(importedPartialPaymentSchema, await readJson(c)),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/capabilities", async (c) => {
      const [settings, gateway] = await Promise.all([getSalonSettings(deps.db), gatewayFor(deps)]);
      return c.json({
        permissions: permissionsFor(c.get("principal").role, c.get("principal").accessPreset),
        provider: gateway?.provider ?? "none",
        environment: gateway?.environment ?? null,
        card: Boolean(gateway),
        bizum: bizumAvailable(gateway),
        currency: "EUR",
        giftCards: true,
        recurring: Boolean(recurringSettings(deps.config, gateway)),
        tipsEnabled: settings.tipsEnabled,
        receiptFooter: settings.receiptFooter,
        taxRegime: settings.taxRegime,
        counterMethods: await listCounterMethods(deps.db),
      });
    })
    .get("/counter-methods", async (c) =>
      c.json({ methods: await listCounterMethods(deps.db) }, 200, {
        "Cache-Control": "private, no-store",
      }),
    )
    .post("/counter-methods", async (c) =>
      c.json(
        await createCounterMethod(
          deps.db,
          parseOrThrow(createCounterPaymentMethodSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
      ),
    )
    .patch("/counter-methods/:id", async (c) =>
      c.json(
        await updateCounterMethod(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(updateCounterPaymentMethodSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .get("/cancellation-fees", async (c) =>
      c.json(
        await listCancellationFees(
          deps.db,
          parseOrThrow(cancellationFeeListQuerySchema, c.req.query()),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/cancellation-fees/:id/checkout", async (c) => {
      const principal = c.get("principal");
      const { idempotencyKey } = parseOrThrow(cancellationFeeChargeSchema, await readJson(c));
      const gateways = await gatewaysFor(deps);
      const charged = await chargeCancellationFee(
        deps.db,
        checkoutId(c.req.param("id")),
        idempotencyKey,
        principal,
      );
      return c.json(withActions(charged.receipt, principal, gateways), charged.created ? 201 : 200);
    })
    .post("/cancellation-fees/:id/waive", async (c) =>
      c.json(
        await waiveCancellationFee(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(cancellationFeeWaiverSchema, await readJson(c)).reason,
          c.get("principal"),
        ),
      ),
    )
    .get("/checkouts", async (c) =>
      c.json(
        await listCheckouts(
          deps.db,
          c.get("principal"),
          parseOrThrow(checkoutListQuerySchema, c.req.query()),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/visits/:appointmentId/checkouts", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const visit = await prepareVisitCheckouts(
        deps.db,
        checkoutId(c.req.param("appointmentId")),
        principal,
        { now: deps.now ?? (() => new Date()), generation: deps.config.syncReplicaGeneration },
      );
      return c.json(
        {
          ...visit,
          appointments: visit.appointments.map((item) => ({
            ...item,
            receipt: item.receipt && withActions(item.receipt, principal, gateways),
          })),
        },
        200,
        { "Cache-Control": "private, no-store" },
      );
    })
    .post("/visits/:appointmentId/payments", async (c) =>
      c.json(
        await collectVisitPayment(
          deps.db,
          checkoutId(c.req.param("appointmentId")),
          parseOrThrow(visitPaymentInputSchema, await readJson(c)),
          c.get("principal"),
          { now: deps.now ?? (() => new Date()), generation: deps.config.syncReplicaGeneration },
        ),
        201,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/checkouts", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const receipt = await createCheckout(
        deps.db,
        parseOrThrow(createCheckoutSchema, await readJson(c)),
        principal,
      );
      return c.json(withActions(receipt, principal, gateways), 201);
    })
    .get("/checkouts/:id", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const receipt = await getCheckout(
        deps.db,
        checkoutId(c.req.param("id")),
        principal,
        deps.now?.() ?? new Date(),
      );
      return c.json(withActions(receipt, principal, gateways));
    })
    .post("/checkouts/:id/void", async (c) =>
      c.json(await voidCheckout(deps.db, checkoutId(c.req.param("id")), c.get("principal"))),
    )
    .post("/checkouts/:id/revise", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const receipt = await reviseCheckout(
        deps.db,
        checkoutId(c.req.param("id")),
        parseOrThrow(reviseCheckoutSchema, await readJson(c)),
        principal,
      );
      return c.json(withActions(receipt, principal, gateways), 201);
    })
    .put("/checkouts/:id/attribution", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const receipt = await reassignCheckoutLines(
        deps.db,
        checkoutId(c.req.param("id")),
        parseOrThrow(checkoutAttributionSchema, await readJson(c)),
        principal,
      );
      return c.json(withActions(receipt, principal, gateways));
    })
    .get("/checkouts/:id/email", async (c) =>
      c.json(
        await receiptRecipient(deps.db, checkoutId(c.req.param("id")), c.get("principal")),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/checkouts/:id/email", async (c) => {
      const sent = await sendReceiptEmail(
        deps.db,
        deps.config,
        checkoutId(c.req.param("id")),
        parseOrThrow(receiptEmailInputSchema, await readJson(c)),
        c.get("principal"),
      );
      onEmailQueued();
      return c.json(sent, 202);
    })
    .put("/checkouts/:id/prices", async (c) => {
      const principal = c.get("principal");
      const gateways = await gatewaysFor(deps);
      const receipt = await finalizeCheckoutPrices(
        deps.db,
        checkoutId(c.req.param("id")),
        parseOrThrow(checkoutPricesSchema, await readJson(c)),
        principal,
        deps.now?.() ?? new Date(),
      );
      return c.json(withActions(receipt, principal, gateways));
    })
    .post("/checkouts/:id/payments", async (c) => {
      const input = parseOrThrow(startPaymentSchema, await readJson(c));
      const generation = c.req.header("x-citame-generation");
      if (
        (c.get("desktopRequest") || generation !== undefined) &&
        (input.method === "online_card" || input.method === "online_bizum") &&
        generation !== deps.config.syncReplicaGeneration
      )
        throw new DomainError(
          "sync_generation_changed",
          "Review the receipt on the restored server",
        );

      const gateway = await gatewayFor(deps);
      return c.json(
        await startPayment(
          deps.db,
          checkoutId(c.req.param("id")),
          input,
          c.get("principal"),
          gateway,
          bizumAvailable(gateway),
          recurringSettings(deps.config, gateway),
          deps.now?.() ?? new Date(),
        ),
        201,
        { "Cache-Control": "private, no-store" },
      );
    })
    .post("/payments/:id/refunds", async (c) => {
      return c.json(
        await manualRefund(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(refundRequestSchema, await readJson(c)),
          c.get("principal"),
          deps.config.syncReplicaGeneration,
        ),
        201,
      );
    })
    .post("/payments/:id/reconcile", async (c) =>
      c.json(
        await reconcilePayment(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(reconcileRefundSchema, await readJson(c)),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
      ),
    )
    .post("/refunds/:id/cancel", async (c) =>
      c.json(await cancelRefund(deps.db, checkoutId(c.req.param("id")), c.get("principal"))),
    )
    .post("/refunds/:id/execute", async (c) =>
      c.json(
        await executeRefund(
          deps.db,
          checkoutId(c.req.param("id")),
          c.get("principal"),
          (await gatewaysFor(deps)).get,
        ),
      ),
    )
    .post("/refunds/:id/reconcile", async (c) =>
      c.json(
        await reconcileRefund(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(reconcileRefundSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .get("/cash-sessions/current", async (c) =>
      c.json({ session: await currentCashSession(deps.db, c.get("principal")) }),
    )
    .get("/payouts", async (c) => {
      const { after } = parseOrThrow(payoutQuerySchema, c.req.query());
      return c.json(await providerPayouts(await gatewayFor(deps), c.get("principal"), after), 200, {
        "Cache-Control": "private, no-store",
      });
    })
    .get("/payouts/:id/transactions", async (c) =>
      c.json(
        await payoutTransactions(
          deps.db,
          await gatewayFor(deps),
          parseOrThrow(payoutIdSchema, c.req.param("id")),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/payouts/reconciliation", async (c) =>
      c.json(
        await reconcileSettlement(
          deps.db,
          parseOrThrow(settlementImportSchema, await readJson(c)).csv,
          c.get("principal"),
        ),
      ),
    )
    .get("/cash-sessions/drawers", async (c) =>
      c.json(await listCashDrawers(deps.db, c.get("principal")), 200, {
        "Cache-Control": "private, no-store",
      }),
    )
    .post("/cash-sessions", async (c) => {
      const { openingCents, sessionId, name, staffId } = parseOrThrow(
        cashOpenSchema,
        await readJson(c),
      );
      return c.json(
        await openCashSession(deps.db, openingCents, c.get("principal"), sessionId, {
          name,
          staffId,
        }),
        201,
      );
    })
    .post("/cash-sessions/:id/reopen", async (c) => {
      const { reason } = parseOrThrow(cashReopenSchema, await readJson(c));
      return c.json(
        await reopenCashSession(deps.db, checkoutId(c.req.param("id")), reason, c.get("principal")),
      );
    })
    .post("/cash-sessions/:id/close", async (c) => {
      const { countedCents, reviewedExpectedCents, reopenCount } = parseOrThrow(
        cashCloseSchema,
        await readJson(c),
      );
      return c.json(
        await closeCashSession(
          deps.db,
          checkoutId(c.req.param("id")),
          countedCents,
          c.get("principal"),
          reviewedExpectedCents,
          reopenCount,
        ),
      );
    })
    .post("/cash-sessions/adjust", async (c) =>
      c.json(
        await adjustCash(
          deps.db,
          parseOrThrow(cashAdjustmentSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    );
}
export function commerceClientRoutes(deps: AppDeps) {
  return new Hono<AppEnv>()
    .route("/checkouts", checkoutRewardRoutes(deps))
    .route("/checkouts", hostedContinuation(deps))
    .get("/commerce/capabilities", async (c) => {
      const gateway = await gatewayFor(deps);
      return c.json({
        permissions: permissionsFor(c.get("principal").role, c.get("principal").accessPreset),
        provider: gateway?.provider ?? "none",
        environment: gateway?.environment ?? null,
        card: Boolean(gateway),
        bizum: bizumAvailable(gateway),
        currency: "EUR",
        giftCards: true,
        recurring: Boolean(recurringSettings(deps.config, gateway)),
      });
    })
    .post("/checkouts", async (c) =>
      c.json(
        await createCheckout(
          deps.db,
          parseOrThrow(createCheckoutSchema, await readJson(c)),
          c.get("principal"),
        ),
        201,
      ),
    )
    .get("/checkouts/:id", async (c) =>
      c.json(
        await getCheckout(
          deps.db,
          checkoutId(c.req.param("id")),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
      ),
    )
    .get("/payments/by-order/:order", async (c) => {
      const [payment] = await deps.db
        .select({ checkoutId: checkoutPayment.checkoutId })
        .from(checkoutPayment)
        .where(eq(checkoutPayment.bankOrder, c.req.param("order")));
      if (!payment) throw new DomainError("not_found", "Payment not found");
      return c.json(
        await getCheckout(
          deps.db,
          payment.checkoutId,
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
      );
    })
    .post("/checkouts/:id/void", async (c) =>
      c.json(await voidCheckout(deps.db, checkoutId(c.req.param("id")), c.get("principal"))),
    )
    .post("/checkouts/:id/payments", async (c) => {
      const gateway = await gatewayFor(deps);
      return c.json(
        await startPayment(
          deps.db,
          checkoutId(c.req.param("id")),
          parseOrThrow(startPaymentSchema, await readJson(c)),
          c.get("principal"),
          gateway,
          bizumAvailable(gateway),
          recurringSettings(deps.config, gateway),
          deps.now?.() ?? new Date(),
        ),
        201,
      );
    });
}
/**
 * Mounted before visitor rate limits: authentic provider retries must remain processable.
 * `/redsys/notify`, `/stripe/notify` and `/addon/notify`; each provider checks its own signature.
 */
export function paymentNotificationRoutes(deps: AppDeps) {
  const callbacks = new Hono().post("/terminal/:id", async (c) => {
    await receiveTerminalOutcome(
      deps,
      checkoutId(c.req.param("id")),
      await c.req.text(),
      c.req.header("x-nileo-signature"),
    );
    return c.json({ received: true });
  });
  return callbacks.post("/:provider/notify", async (c) => {
    const provider = c.req.param("provider");
    const gateway = isPaymentProvider(provider) ? (await gatewaysFor(deps)).get(provider) : null;
    if (!gateway)
      return c.json(errorBody("payment_unavailable", "Online payments are not configured"), 503);
    try {
      const body = await c.req.text();
      const received = await gateway.receive({ body, headers: c.req.raw.headers });
      if (received.notification)
        await receiveBankNotification(
          deps.db,
          gateway.provider,
          received.notification,
          gateway.provider === "redsys" ? recurringSettings(deps.config, gateway) : null,
          deps.now?.() ?? new Date(),
        );
      const reply = received.reply;
      if (reply?.kind === "redirect")
        return c.html(returnPage(reply.order, await cloudPaymentOrder(deps.db, reply.order)), 200);
      return reply ? c.text(reply.body, 200) : c.json({ received: true }, 200);
    } catch (error) {
      // No provider payloads or error strings are logged: bank fields may contain personal data.
      if (
        !(error instanceof InvalidBankNotificationError) &&
        !(error instanceof DomainError && error.code === "validation_error")
      )
        throw error;
      return c.json(errorBody("validation_error", "Invalid payment notification"), 400);
    }
  });
}

/** Shown by hosted pages (Addon Payments) that display the merchant reply to the customer. */
function returnPage(order: string, cloud: boolean) {
  const target = cloud
    ? "https://nileo.app/?cuenta=citas"
    : `/payments/${encodeURIComponent(order)}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Volver a Nileo</title></head><body style="font-family:system-ui,sans-serif;margin:2rem"><p>Estamos comprobando tu pago.</p><p><a href="${target}" target="_top">Volver a Nileo</a></p></body></html>`;
}
