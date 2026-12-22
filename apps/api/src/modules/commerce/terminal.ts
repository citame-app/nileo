import {
  COUNTER_KIND_METHOD,
  type StartTerminalCharge,
  type StartVisitTerminalCharge,
  type TerminalCharge,
  type TerminalConnection,
  type TerminalOutcome,
  terminalOutcomeSchema,
  type UpdateTerminalConnection,
  type VisitPaymentInput,
} from "@sob/contracts";
import { checkout, checkoutPayment, counterPaymentMethod, terminalCharge } from "@sob/db";
import { and, asc, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import { loadPrincipal, type Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import { rootLogger } from "../../observability/logger";
import type { Tx } from "../../tx";
import {
  type HookDeps,
  newHookSecret,
  openHookSecret,
  requireHookUrl,
  sealHookSecret,
  sendHook,
  testResult,
  verifyHook,
} from "./hook-request";
import {
  assertNoTerminalCharge,
  chargesReceipt,
  idemHash,
  lockReceipt,
  requireOperator,
  saleRow,
  startPaymentInTransaction,
} from "./service";
import { collectVisitPaymentInTransaction, reviewedVisitBalance } from "./visit-checkouts";

type Row = typeof terminalCharge.$inferSelect;
/** How long the client has to pay; the same as the longest a device may keep the request open. */
const WAIT_MS = 5 * 60_000;
const REPLY_TIMEOUT_MS = 120_000;
/** A finished attempt stops being shown on the receipt after this. */
const RECENT_MS = 30 * 60_000;
const AMOUNT_MISMATCH = "amount_mismatch";

const nowOf = (deps: HookDeps) => deps.now?.() ?? new Date();
const view = (row: Row): TerminalCharge => ({
  id: row.id,
  checkoutId: row.checkoutId,
  counterMethodId: row.counterMethodId,
  amountCents: row.amountCents,
  status: row.status,
  reference: row.reference,
  message: row.message,
  paymentId: row.paymentId,
  visitAppointmentId: row.visitAppointmentId,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
});
const receiptNumber = (id: string) => id.replaceAll("-", "").slice(-6).toUpperCase();

async function methodRow(db: HookDeps["db"] | Tx, id: string) {
  const [row] = await db.select().from(counterPaymentMethod).where(eq(counterPaymentMethod.id, id));
  if (!row) throw new DomainError("not_found", "Payment method not found");
  return row;
}

export async function getTerminal(
  deps: HookDeps,
  methodId: string,
  principal: Principal,
): Promise<TerminalConnection> {
  requirePermission(principal, "manageSettings");
  return { url: (await methodRow(deps.db, methodId)).terminalUrl };
}

export async function connectTerminal(
  deps: HookDeps,
  methodId: string,
  input: UpdateTerminalConnection,
  principal: Principal,
): Promise<TerminalConnection> {
  requirePermission(principal, "manageSettings");
  const url = requireHookUrl(deps, input.url);
  return deps.db.transaction(async (tx) => {
    await tx
      .select({ id: counterPaymentMethod.id })
      .from(counterPaymentMethod)
      .where(eq(counterPaymentMethod.id, methodId))
      .for("update");
    const current = await methodRow(tx, methodId);
    const secret = !current.terminalSecret || input.rotateSecret ? newHookSecret() : undefined;
    await tx
      .update(counterPaymentMethod)
      .set({
        terminalUrl: url,
        ...(secret ? { terminalSecret: sealHookSecret(deps, secret) } : {}),
      })
      .where(eq(counterPaymentMethod.id, methodId));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.terminal_connected",
      entity: "counter_payment_method",
      entityId: methodId,
      metadata: { host: new URL(url).host, secretChanged: Boolean(secret) },
    });
    return { url, ...(secret ? { secret } : {}) };
  });
}

export async function disconnectTerminal(
  deps: HookDeps,
  methodId: string,
  principal: Principal,
): Promise<TerminalConnection> {
  requirePermission(principal, "manageSettings");
  return deps.db.transaction(async (tx) => {
    await methodRow(tx, methodId);
    await tx
      .update(counterPaymentMethod)
      .set({ terminalUrl: null, terminalSecret: null })
      .where(eq(counterPaymentMethod.id, methodId));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.terminal_disconnected",
      entity: "counter_payment_method",
      entityId: methodId,
    });
    return { url: null };
  });
}

export async function testTerminal(deps: HookDeps, methodId: string, principal: Principal) {
  requirePermission(principal, "manageSettings");
  const method = await methodRow(deps.db, methodId);
  if (!method.terminalUrl || !method.terminalSecret)
    throw new DomainError("invalid_state", "This payment method has no terminal");
  return testResult(
    await sendHook(
      deps,
      { url: method.terminalUrl, sealedSecret: method.terminalSecret },
      { id: Bun.randomUUIDv7(), type: "ping", createdAt: new Date(), data: {} },
      10_000,
    ),
  );
}

const expireStale = (tx: HookDeps["db"] | Tx, checkoutId: string) =>
  tx
    .update(terminalCharge)
    .set({ status: "expired" })
    .where(
      and(
        chargesReceipt(checkoutId),
        eq(terminalCharge.status, "waiting"),
        lte(terminalCharge.expiresAt, sql`now()`),
      ),
    );

class DryRun extends Error {}
/** Tries a payment and undoes it, so nobody pays for something the receipt would then refuse. */
async function dryRun(tx: Tx, attempt: (trial: Tx) => Promise<unknown>) {
  await tx
    .transaction(async (trial) => {
      await attempt(trial);
      throw new DryRun();
    })
    .catch((error: unknown) => {
      if (!(error instanceof DryRun)) throw error;
    });
}
async function connectedMethod(tx: Tx, id: string) {
  const method = await methodRow(tx, id);
  if (!method.terminalUrl || !method.terminalSecret)
    throw new DomainError("invalid_state", "This payment method has no terminal");
  return method;
}
/** The attempt a repeated request already started. */
async function sameRequest(tx: Tx, checkoutId: string, idempotencyKey: string, hash: string) {
  const [previous] = await tx
    .select()
    .from(terminalCharge)
    .where(
      and(
        eq(terminalCharge.checkoutId, checkoutId),
        eq(terminalCharge.idempotencyKey, idempotencyKey),
      ),
    );
  if (previous && previous.requestHash !== hash)
    throw new DomainError(
      "invalid_state",
      "Idempotency key already belongs to a different request",
    );
  return previous;
}
async function insertCharge(
  tx: Tx,
  values: Omit<typeof terminalCharge.$inferInsert, "expiresAt" | "createdBy">,
  principal: Principal,
) {
  const [charge] = await tx
    .insert(terminalCharge)
    .values({
      ...values,
      createdBy: principal.userId,
      // Wall clock: the wait is real even when a test freezes the business clock.
      expiresAt: new Date(Date.now() + WAIT_MS),
    })
    .returning();
  if (!charge) throw new Error("Terminal charge insert failed");
  await recordAudit(tx, {
    actorUserId: principal.userId,
    action: "commerce.terminal_charge_started",
    entity: "terminal_charge",
    entityId: charge.id,
    metadata: {
      checkoutId: charge.checkoutId,
      amountCents: charge.amountCents,
      methodId: charge.counterMethodId,
      ...(charge.visitCheckoutIds && { checkoutIds: charge.visitCheckoutIds }),
    },
  });
  return charge;
}
type Started = { charge: Row; method: typeof counterPaymentMethod.$inferSelect | null };
function sendCharge(deps: HookDeps, { charge, method }: Started) {
  // The device may keep the request open while the client pays, so nobody waits for it here.
  if (method)
    void deliver(deps, charge, method).catch((error) =>
      rootLogger.error("terminal request failed", { err: error }),
    );
  return view(charge);
}

/** Sends an amount to the terminal of a counter method. */
export async function startTerminalCharge(
  deps: HookDeps,
  checkoutId: string,
  input: StartTerminalCharge,
  principal: Principal,
): Promise<TerminalCharge> {
  requireOperator(principal);
  const now = nowOf(deps);
  const requestHash = idemHash(input);
  const started = await deps.db.transaction(async (tx): Promise<Started> => {
    const sale = await saleRow(tx, checkoutId, principal, true);
    const previous = await sameRequest(tx, checkoutId, input.idempotencyKey, requestHash);
    if (previous) return { charge: previous, method: null };
    await expireStale(tx, checkoutId);
    const method = await connectedMethod(tx, input.counterMethodId);
    await dryRun(tx, (trial) =>
      startPaymentInTransaction(
        trial,
        sale,
        {
          method: COUNTER_KIND_METHOD[method.kind],
          counterMethodId: method.id,
          amountCents: input.amountCents,
          idempotencyKey: `terminal-trial-${crypto.randomUUID()}`,
        },
        principal,
        { now },
      ),
    );
    const charge = await insertCharge(
      tx,
      {
        checkoutId,
        counterMethodId: method.id,
        amountCents: input.amountCents,
        idempotencyKey: input.idempotencyKey,
        requestHash,
      },
      principal,
    );
    return { charge, method };
  });
  return sendCharge(deps, started);
}

/** Sends the whole balance of a visit to the terminal; its approval pays every receipt. */
export async function startVisitTerminalCharge(
  deps: HookDeps,
  appointmentId: string,
  input: StartVisitTerminalCharge,
  principal: Principal,
): Promise<TerminalCharge> {
  requireOperator(principal);
  const now = nowOf(deps);
  const context = { now: () => now, generation: deps.config.syncReplicaGeneration };
  const requestHash = idemHash({ ...input, appointmentId });
  const started = await deps.db.transaction(async (tx): Promise<Started> => {
    const { totalCents, allocations } = await reviewedVisitBalance(
      tx,
      appointmentId,
      input.reviewToken,
      principal,
      context,
    );
    const checkoutIds = allocations.map(({ receiptId }) => receiptId);
    const [checkoutId] = checkoutIds;
    if (!checkoutId) throw new DomainError("invalid_state", "This visit has nothing to collect");
    const previous = await sameRequest(tx, checkoutId, input.idempotencyKey, requestHash);
    if (previous) return { charge: previous, method: null };
    for (const id of checkoutIds) {
      await expireStale(tx, id);
      await assertNoTerminalCharge(tx, id);
    }
    const method = await connectedMethod(tx, input.counterMethodId);
    await dryRun(tx, (trial) =>
      collectVisitPaymentInTransaction(
        trial,
        appointmentId,
        {
          method: COUNTER_KIND_METHOD[method.kind] as VisitPaymentInput["method"],
          counterMethodId: method.id,
          collectedCents: totalCents,
          idempotencyKey: `terminal-trial-${crypto.randomUUID()}`,
        },
        principal,
        context,
      ),
    );
    const charge = await insertCharge(
      tx,
      {
        checkoutId,
        counterMethodId: method.id,
        amountCents: totalCents,
        visitAppointmentId: appointmentId,
        visitCheckoutIds: checkoutIds,
        idempotencyKey: input.idempotencyKey,
        requestHash,
      },
      principal,
    );
    return { charge, method };
  });
  return sendCharge(deps, started);
}

const target = (method: typeof counterPaymentMethod.$inferSelect) =>
  method.terminalUrl && method.terminalSecret
    ? { url: method.terminalUrl, sealedSecret: method.terminalSecret }
    : null;

async function deliver(
  deps: HookDeps,
  charge: Row,
  method: typeof counterPaymentMethod.$inferSelect,
) {
  const to = target(method);
  if (!to) return;
  const reply = await sendHook(
    deps,
    to,
    {
      id: charge.id,
      type: "payment.requested",
      createdAt: charge.createdAt,
      data: {
        chargeId: charge.id,
        amountCents: charge.amountCents,
        amount: (charge.amountCents / 100).toFixed(2),
        currency: "EUR",
        checkoutId: charge.checkoutId,
        receiptNumber: receiptNumber(charge.checkoutId),
        ...(charge.visitCheckoutIds && { checkoutIds: charge.visitCheckoutIds }),
        method: { id: method.id, name: method.name, kind: method.kind },
        expiresAt: charge.expiresAt.toISOString(),
        callbackUrl: `${deps.config.auth.baseURL.replace(/\/$/, "")}/api/payments/terminal/${charge.id}`,
      },
    },
    REPLY_TIMEOUT_MS,
  );
  // It may still be charging: wait for its callback until the charge expires.
  if (reply.error === "timeout") return;
  if (!reply.ok) {
    await deps.db
      .update(terminalCharge)
      .set({
        status: "failed",
        message: reply.error === "http" ? `HTTP ${reply.status}` : reply.error,
      })
      .where(and(eq(terminalCharge.id, charge.id), eq(terminalCharge.status, "waiting")));
    return;
  }
  let outcome: TerminalOutcome | null = null;
  try {
    outcome = terminalOutcomeSchema.parse(JSON.parse(reply.body ?? ""));
  } catch {
    // Any other 2xx only means the device has the amount: the result comes to the callback.
  }
  if (!outcome || outcome.status === "pending") return;
  await settle(deps, charge.id, outcome);
}

/** Locks what a charge pays: receipts first, in the order every visit payment uses. */
async function lockCharged(tx: Tx, charge: Row) {
  if (charge.visitCheckoutIds)
    await tx
      .select({ id: checkout.id })
      .from(checkout)
      .where(inArray(checkout.id, charge.visitCheckoutIds))
      .orderBy(asc(checkout.id))
      .for("update");
  return lockReceipt(tx, charge.checkoutId);
}

/** Applies the device's answer once. A late approval is honoured: the money was collected. */
async function settle(deps: HookDeps, id: string, outcome: TerminalOutcome) {
  return deps.db.transaction(async (tx) => {
    const [found] = await tx.select().from(terminalCharge).where(eq(terminalCharge.id, id));
    if (!found) throw new DomainError("not_found", "Terminal charge not found");
    const sale = await lockCharged(tx, found);
    const [charge] = await tx
      .select()
      .from(terminalCharge)
      .where(eq(terminalCharge.id, id))
      .for("update");
    if (!charge || !sale) throw new DomainError("not_found", "Terminal charge not found");
    const details = {
      reference: outcome.reference || charge.reference,
      message: outcome.message || null,
    };
    if (outcome.status === "declined") {
      if (["waiting", "expired", "failed"].includes(charge.status))
        await tx
          .update(terminalCharge)
          .set({ ...details, status: "declined" })
          .where(eq(terminalCharge.id, id));
      return;
    }
    if (["approved", "unrecorded", "resolved"].includes(charge.status)) return;
    if (outcome.amountCents !== undefined && outcome.amountCents !== charge.amountCents) {
      // Money moved, but not what the receipt says: someone has to look at the device.
      await tx
        .update(terminalCharge)
        .set({ ...details, status: "unrecorded", message: AMOUNT_MISMATCH })
        .where(eq(terminalCharge.id, id));
      return;
    }
    await record(tx, { ...charge, ...details }, sale, nowOf(deps));
  });
}

async function record(
  tx: Tx,
  charge: Row,
  sale: NonNullable<Awaited<ReturnType<typeof lockReceipt>>>,
  now: Date,
) {
  const details = { reference: charge.reference, message: charge.message };
  // Out of "waiting" first: a waiting charge blocks every payment of the receipt.
  await tx
    .update(terminalCharge)
    .set({ ...details, status: "approved" })
    .where(eq(terminalCharge.id, charge.id));
  try {
    const paymentId = await tx.transaction(async (attempt) => {
      const principal = charge.createdBy ? await loadPrincipal(attempt, charge.createdBy) : null;
      if (!principal) throw new DomainError("forbidden", "Account unavailable");
      const method = await methodRow(attempt, charge.counterMethodId);
      if (charge.visitAppointmentId) {
        const { id: visitPaymentId } = await collectVisitPaymentInTransaction(
          attempt,
          charge.visitAppointmentId,
          {
            method: COUNTER_KIND_METHOD[method.kind] as VisitPaymentInput["method"],
            counterMethodId: method.id,
            collectedCents: charge.amountCents,
            idempotencyKey: `terminal-${charge.id}`,
          },
          principal,
          { now: () => now, generation: "" },
        );
        const [paid] = await attempt
          .select({ id: checkoutPayment.id })
          .from(checkoutPayment)
          .where(
            and(
              eq(checkoutPayment.visitPaymentId, visitPaymentId),
              eq(checkoutPayment.checkoutId, charge.checkoutId),
            ),
          );
        return paid?.id ?? null;
      }
      const { payment } = await startPaymentInTransaction(
        attempt,
        sale,
        {
          method: COUNTER_KIND_METHOD[method.kind],
          counterMethodId: method.id,
          amountCents: charge.amountCents,
          idempotencyKey: `terminal-${charge.id}`,
        },
        principal,
        { now },
      );
      return payment.id;
    });
    await tx.update(terminalCharge).set({ paymentId }).where(eq(terminalCharge.id, charge.id));
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await tx
      .update(terminalCharge)
      .set({ status: "unrecorded", message: error.message.slice(0, 300) })
      .where(eq(terminalCharge.id, charge.id));
  }
}

/** Public callback of the device, authenticated by the method's secret. */
export async function receiveTerminalOutcome(
  deps: HookDeps,
  id: string,
  body: string,
  signature: string | undefined,
) {
  const [row] = await deps.db
    .select({ secret: counterPaymentMethod.terminalSecret })
    .from(terminalCharge)
    .innerJoin(counterPaymentMethod, eq(counterPaymentMethod.id, terminalCharge.counterMethodId))
    .where(eq(terminalCharge.id, id));
  // The same answer for an unknown charge and a wrong signature.
  if (!row?.secret || !verifyHook(openHookSecret(deps, row.secret), body, signature))
    throw new DomainError("unauthorized", "Invalid signature");
  let json: unknown = null;
  try {
    json = JSON.parse(body);
  } catch {
    // Rejected below like any other invalid result.
  }
  const outcome = terminalOutcomeSchema.safeParse(json);
  if (!outcome.success) throw new DomainError("validation_error", "Invalid terminal result");
  if (outcome.data.status !== "pending") await settle(deps, id, outcome.data);
}

/** The charge in course, one that needs review, or the last recent attempt. */
export async function currentTerminalCharge(
  deps: HookDeps,
  checkoutId: string,
  principal: Principal,
): Promise<TerminalCharge | null> {
  requireOperator(principal);
  return deps.db.transaction(async (tx) => {
    await saleRow(tx, checkoutId, principal);
    await expireStale(tx, checkoutId);
    const [row] = await tx
      .select()
      .from(terminalCharge)
      .where(
        and(
          chargesReceipt(checkoutId),
          or(
            inArray(terminalCharge.status, ["waiting", "unrecorded"]),
            gt(terminalCharge.createdAt, new Date(Date.now() - RECENT_MS)),
          ),
        ),
      )
      .orderBy(
        desc(sql`${terminalCharge.status} = 'waiting'`),
        desc(sql`${terminalCharge.status} = 'unrecorded'`),
        desc(terminalCharge.createdAt),
      )
      .limit(1);
    return row ? view(row) : null;
  });
}

async function lockedCharge(tx: Tx, id: string, principal: Principal) {
  const [found] = await tx.select().from(terminalCharge).where(eq(terminalCharge.id, id));
  if (!found) throw new DomainError("not_found", "Terminal charge not found");
  await saleRow(tx, found.checkoutId, principal);
  const sale = await lockCharged(tx, found);
  const [charge] = await tx
    .select()
    .from(terminalCharge)
    .where(eq(terminalCharge.id, id))
    .for("update");
  if (!charge || !sale) throw new DomainError("not_found", "Terminal charge not found");
  return { charge, sale };
}
async function reload(tx: Tx, id: string) {
  const [row] = await tx.select().from(terminalCharge).where(eq(terminalCharge.id, id));
  if (!row) throw new DomainError("not_found", "Terminal charge not found");
  return view(row);
}

export async function cancelTerminalCharge(deps: HookDeps, id: string, principal: Principal) {
  requireOperator(principal);
  const result = await deps.db.transaction(async (tx) => {
    const { charge } = await lockedCharge(tx, id, principal);
    // The device answered first: show that answer instead of an error.
    if (charge.status !== "waiting") return { charge: view(charge), method: null };
    await tx.update(terminalCharge).set({ status: "cancelled" }).where(eq(terminalCharge.id, id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.terminal_charge_cancelled",
      entity: "terminal_charge",
      entityId: id,
    });
    return { charge: await reload(tx, id), method: await methodRow(tx, charge.counterMethodId) };
  });
  const to = result.method && target(result.method);
  if (to)
    void sendHook(
      deps,
      to,
      {
        id: Bun.randomUUIDv7(),
        type: "payment.cancelled",
        createdAt: new Date(),
        data: { chargeId: id, amountCents: result.charge.amountCents, currency: "EUR" },
      },
      10_000,
    ).catch((error) => rootLogger.error("terminal cancellation failed", { err: error }));
  return result.charge;
}

export async function settleUnrecorded(
  deps: HookDeps,
  id: string,
  action: "record" | "resolve",
  principal: Principal,
) {
  requireOperator(principal);
  return deps.db.transaction(async (tx) => {
    const { charge, sale } = await lockedCharge(tx, id, principal);
    if (charge.status !== "unrecorded") return view(charge);
    if (action === "record" && charge.message === AMOUNT_MISMATCH)
      throw new DomainError("invalid_state", "The terminal collected a different amount");
    if (action === "record") await record(tx, charge, sale, nowOf(deps));
    else
      await tx.update(terminalCharge).set({ status: "resolved" }).where(eq(terminalCharge.id, id));
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: `commerce.terminal_charge_${action === "record" ? "recorded" : "resolved"}`,
      entity: "terminal_charge",
      entityId: id,
      metadata: { amountCents: charge.amountCents },
    });
    return reload(tx, id);
  });
}
