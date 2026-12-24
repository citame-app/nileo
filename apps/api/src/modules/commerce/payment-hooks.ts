import type { CreatePaymentHook, PaymentHook, UpdatePaymentHook } from "@sob/contracts";
import {
  uuidv7,
  checkout,
  checkoutLine,
  checkoutPayment,
  checkoutRefund,
  paymentHook,
  paymentHookDelivery,
} from "@sob/db";
import { and, asc, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { rootLogger } from "../../observability/logger";
import type { Tx } from "../../tx";
import {
  type HookDeps,
  newHookSecret,
  requireHookUrl,
  sealHookSecret,
  sendHook,
  testResult,
} from "./hook-request";

const MAX_HOOKS = 20;
const SHOWN_DELIVERIES = 5;
const BATCH = 10;
const TIMEOUT_MS = 10_000;
const TICK_MS = 3000;
export const PAYMENT_HOOK_RETENTION_DAYS = 30;
/** Wait after each failed attempt; after the last one the delivery is given up. */
const RETRY_SECONDS = [30, 120, 600, 3600, 6 * 3600, 24 * 3600];

type Connection = HookDeps["db"] | Tx;

async function hookView(
  db: Connection,
  row: typeof paymentHook.$inferSelect,
  secret?: string,
): Promise<PaymentHook> {
  const deliveries = await db
    .select()
    .from(paymentHookDelivery)
    .where(eq(paymentHookDelivery.hookId, row.id))
    .orderBy(desc(paymentHookDelivery.createdAt), desc(paymentHookDelivery.id))
    .limit(SHOWN_DELIVERIES);
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: row.events,
    enabled: row.enabled,
    ...(secret ? { secret } : {}),
    deliveries: deliveries.map((delivery) => ({
      id: delivery.id,
      event: delivery.event,
      status: delivery.deliveredAt ? "delivered" : delivery.nextAttemptAt ? "pending" : "failed",
      attempts: delivery.attempts,
      responseStatus: delivery.responseStatus,
      error: delivery.error,
      createdAt: delivery.createdAt.toISOString(),
      nextAttemptAt: delivery.nextAttemptAt?.toISOString() ?? null,
    })),
  };
}

async function hookRow(db: Connection, id: string) {
  const [row] = await db.select().from(paymentHook).where(eq(paymentHook.id, id));
  if (!row) throw new DomainError("not_found", "Payment hook not found");
  return row;
}

export async function listPaymentHooks(deps: HookDeps, principal: Principal) {
  requirePermission(principal, "manageSettings");
  const rows = await deps.db.select().from(paymentHook).orderBy(asc(paymentHook.createdAt));
  return Promise.all(rows.map((row) => hookView(deps.db, row)));
}

export async function createPaymentHook(
  deps: HookDeps,
  input: CreatePaymentHook,
  principal: Principal,
) {
  requirePermission(principal, "manageSettings");
  const url = requireHookUrl(deps, input.url);
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('payment-hooks', 0))`);
    if ((await tx.$count(paymentHook)) >= MAX_HOOKS)
      throw new DomainError("invalid_state", `At most ${MAX_HOOKS} payment hooks are allowed`);
    const secret = newHookSecret();
    const [row] = await tx
      .insert(paymentHook)
      .values({
        name: input.name,
        url,
        events: input.events,
        secret: sealHookSecret(deps, secret),
        createdBy: principal.userId,
      })
      .returning();
    if (!row) throw new Error("Payment hook insert failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.payment_hook_created",
      entity: "payment_hook",
      entityId: row.id,
      metadata: { name: row.name, host: new URL(url).host, events: row.events },
    });
    return hookView(tx, row, secret);
  });
}

export async function updatePaymentHook(
  deps: HookDeps,
  id: string,
  { rotateSecret, url, ...input }: UpdatePaymentHook,
  principal: Principal,
) {
  requirePermission(principal, "manageSettings");
  const address = url === undefined ? undefined : requireHookUrl(deps, url);
  return deps.db.transaction(async (tx) => {
    await hookRow(tx, id);
    const secret = rotateSecret ? newHookSecret() : undefined;
    const [row] = await tx
      .update(paymentHook)
      .set({
        ...input,
        ...(address ? { url: address } : {}),
        ...(secret ? { secret: sealHookSecret(deps, secret) } : {}),
        updatedAt: new Date(),
      })
      .where(eq(paymentHook.id, id))
      .returning();
    if (!row) throw new Error("Payment hook update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.payment_hook_updated",
      entity: "payment_hook",
      entityId: id,
      metadata: {
        name: row.name,
        host: new URL(row.url).host,
        enabled: row.enabled,
        secretChanged: Boolean(secret),
      },
    });
    return hookView(tx, row, secret);
  });
}

export async function deletePaymentHook(deps: HookDeps, id: string, principal: Principal) {
  requirePermission(principal, "manageSettings");
  await deps.db.transaction(async (tx) => {
    const row = await hookRow(tx, id);
    await tx.delete(paymentHook).where(eq(paymentHook.id, id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.payment_hook_deleted",
      entity: "payment_hook",
      entityId: id,
      metadata: { name: row.name },
    });
  });
}

export async function testPaymentHook(deps: HookDeps, id: string, principal: Principal) {
  requirePermission(principal, "manageSettings");
  const row = await hookRow(deps.db, id);
  return testResult(
    await sendHook(
      deps,
      { url: row.url, sealedSecret: row.secret },
      { id: uuidv7(), type: "ping", createdAt: new Date(), data: {} },
      TIMEOUT_MS,
    ),
  );
}

export async function retryPaymentHook(
  deps: HookDeps,
  id: string,
  deliveryId: string,
  principal: Principal,
) {
  requirePermission(principal, "manageSettings");
  const row = await hookRow(deps.db, id);
  await deps.db
    .update(paymentHookDelivery)
    .set({ attempts: 0, nextAttemptAt: new Date() })
    .where(
      and(
        eq(paymentHookDelivery.id, deliveryId),
        eq(paymentHookDelivery.hookId, id),
        sql`${paymentHookDelivery.deliveredAt} is null`,
      ),
    );
  return hookView(deps.db, row);
}

/** What the event says. No client name or contact: only ids to look them up. */
async function eventData(deps: HookDeps, delivery: typeof paymentHookDelivery.$inferSelect) {
  const [row] = await deps.db
    .select({ payment: checkoutPayment, sale: checkout })
    .from(checkoutPayment)
    .innerJoin(checkout, eq(checkout.id, checkoutPayment.checkoutId))
    .where(eq(checkoutPayment.id, delivery.paymentId));
  if (!row) return null;
  const { payment, sale } = row;
  const lines = await deps.db
    .select()
    .from(checkoutLine)
    .where(eq(checkoutLine.checkoutId, sale.id))
    .orderBy(asc(checkoutLine.createdAt), asc(checkoutLine.id));
  const [refund] = delivery.refundId
    ? await deps.db.select().from(checkoutRefund).where(eq(checkoutRefund.id, delivery.refundId))
    : [];
  return {
    payment: {
      id: payment.id,
      method: payment.method,
      methodId: payment.counterMethodId,
      methodName: payment.methodLabel,
      amountCents: payment.amountCents,
      currency: payment.currency,
      createdAt: payment.createdAt.toISOString(),
    },
    ...(refund
      ? {
          refund: { id: refund.id, amountCents: refund.amountCents, reason: refund.reason },
        }
      : {}),
    receipt: {
      id: sale.id,
      number: sale.id.replaceAll("-", "").slice(-6).toUpperCase(),
      status: sale.status,
      totalCents: sale.totalCents,
      discountCents: sale.discountCents,
      tipCents: sale.tipCents,
      appointmentId: sale.appointmentId,
      clientId: sale.clientId,
      staffId: sale.staffId,
      lines: lines.map((line) => ({
        kind: line.kind,
        description: line.description,
        quantity: line.quantity,
        unitAmountCents: line.unitAmountCents,
        staffId: line.staffId ?? sale.staffId,
      })),
    },
  };
}

/** Sends what is due. Safe in several processes: each delivery is claimed before it is sent. */
export async function deliverPaymentHooks(deps: HookDeps) {
  const claimed = await deps.db.transaction(async (tx) => {
    const due = await tx
      .select({ delivery: paymentHookDelivery, hook: paymentHook })
      .from(paymentHookDelivery)
      .innerJoin(paymentHook, eq(paymentHook.id, paymentHookDelivery.hookId))
      .where(and(sql`${paymentHookDelivery.nextAttemptAt} <= now()`, eq(paymentHook.enabled, true)))
      .orderBy(asc(paymentHookDelivery.nextAttemptAt))
      .limit(BATCH)
      .for("update", { of: paymentHookDelivery, skipLocked: true });
    for (const { delivery } of due)
      await tx
        .update(paymentHookDelivery)
        // If this process dies while sending, another attempt starts after the claim.
        .set({
          attempts: delivery.attempts + 1,
          nextAttemptAt: sql`now() + interval '2 minutes'`,
        })
        .where(eq(paymentHookDelivery.id, delivery.id));
    return due;
  });
  await Promise.all(
    claimed.map(async ({ delivery, hook }) => {
      const data = await eventData(deps, delivery);
      if (!data) return;
      const reply = await sendHook(
        deps,
        { url: hook.url, sealedSecret: hook.secret },
        { id: delivery.id, type: delivery.event, createdAt: delivery.createdAt, data },
        TIMEOUT_MS,
      );
      const wait = RETRY_SECONDS[delivery.attempts];
      await deps.db
        .update(paymentHookDelivery)
        .set({
          responseStatus: reply.status,
          error: reply.error,
          ...(reply.ok
            ? { deliveredAt: new Date(), nextAttemptAt: null }
            : {
                nextAttemptAt:
                  wait === undefined ? null : sql`now() + ${wait} * interval '1 second'`,
              }),
        })
        .where(eq(paymentHookDelivery.id, delivery.id));
    }),
  );
  return claimed.length;
}

export async function cleanPaymentHooks(db: HookDeps["db"], now?: Date) {
  const cutoff = now
    ? new Date(now.getTime() - PAYMENT_HOOK_RETENTION_DAYS * 86_400_000)
    : sql`now() - ${PAYMENT_HOOK_RETENTION_DAYS} * interval '1 day'`;
  await db
    .delete(paymentHookDelivery)
    .where(
      and(isNull(paymentHookDelivery.nextAttemptAt), lt(paymentHookDelivery.createdAt, cutoff)),
    );
}

export function startPaymentHooks(deps: HookDeps) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let running: Promise<unknown> = Promise.resolve();
  let cleaned = 0;
  const run = async () => {
    while (!stopped && (await deliverPaymentHooks(deps)) === BATCH);
    if (Date.now() - cleaned < 3_600_000) return;
    cleaned = Date.now();
    await cleanPaymentHooks(deps.db);
  };
  const tick = () => {
    if (stopped) return;
    running = run()
      .catch((error) => rootLogger.error("payment hooks failed", { err: error }))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, TICK_MS);
      });
  };
  timer = setTimeout(tick, TICK_MS);
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
