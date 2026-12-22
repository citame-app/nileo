import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  type Checkout,
  type CheckoutList,
  type CheckoutListQuery,
  type CreateCheckoutInput,
  checkoutListQuerySchema,
  needsFinalPrice,
  permissionsFor,
  type RefundRequest,
  type ReviseCheckout,
  type VisitPaymentInput,
  type StartPaymentInput,
} from "@sob/contracts";
import {
  activeAppointmentCheckout,
  appointment,
  appointmentService,
  bookingProtection,
  cashMovement,
  cashSession,
  checkout,
  checkoutLine,
  checkoutPayment,
  checkoutRefund,
  clientProfile,
  type Database,
  salonSettings,
  staffProfile,
  terminalCharge,
  user,
} from "@sob/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import { ownsClient, type Principal } from "../../auth/principal";
import { clientIdentityIds, lockClientRoot } from "../../client-identity";
import { DomainError } from "../../errors";
import type { PaymentGateway, RecurringPaymentSettings } from "../../payments/types";
import { type BankNotification, isPaymentProvider } from "../../payments/types";
import { lockScheduling, type Tx } from "../../tx";
import { accrueCommissions } from "../accounting/service";
import {
  assertProtectedPayment,
  canFulfillProtected,
  closeExpiredProtection,
  protectedPayable,
  protectionView,
  syncProtectionPayment,
} from "../booking-protection/value";
import { queueChainReversal } from "../chain/reversal-queue";
import { assertGiftServiceCoverage } from "../gift-cards/eligibility";
import {
  activateCheckoutGifts,
  pendingGiftForCheckout,
  redeemGift,
  syncCheckoutGiftRefunds,
  voidCheckoutGifts,
} from "../gift-cards/value";
import { travelFeeLine } from "../home-visits/service";
import {
  consumeReservedInventory,
  loadCheckoutProducts,
  lockVisitCheckoutProducts,
  releaseCheckoutInventory,
  reserveCheckoutProducts,
} from "../inventory/reservations";
import { needsCardMandate, storeCardMandate } from "../passes/mandates";
import {
  activateCheckoutPasses,
  membershipDiscounts,
  preparePassRefund,
  redeemPass,
  syncCheckoutPassRefunds,
  voidCheckoutPasses,
} from "../passes/value";
import { assertRewardPayment, checkoutRewardView } from "../rewards/discounts";
import {
  canReturnCheckoutPoints,
  releaseCheckoutReward,
  syncCheckoutRewards,
  syncStampsAfterSpecialRefund,
} from "../rewards/value";
import { serviceTaxRates } from "../services/tax";
import { getSalonSettings } from "../settings/service";
import {
  assertAppointmentBillable,
  historicalImportedBalance,
  importedPartialPayments,
} from "./appointment-billing";
import { checkoutServices, reviewedCatalogPrice } from "./catalog";
import { resolveCounterTender } from "./counter-methods";
import { checkoutGroupTotals } from "./history-totals";
import { allocateDiscount, completedRefundStatus, recordedPaymentStatuses } from "./money";

type Connection = Database | Tx;
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const idemHash = ({ idempotencyKey: _, ...body }: Record<string, unknown>) => hash(body);
export function requireOperator(principal: Principal, refundAccess = false) {
  requirePermission(principal, refundAccess ? "refunds" : "commerce");
}

function checkReplay(row: { requestHash: string }, requestHash: string) {
  if (row.requestHash !== requestHash)
    throw new DomainError(
      "invalid_state",
      "Idempotency key already belongs to a different request",
    );
}
export function ownsSale(
  principal: Principal,
  sale: Pick<typeof checkout.$inferSelect, "staffId" | "createdBy">,
) {
  return sale.staffId === null
    ? sale.createdBy === principal.userId
    : sale.staffId === principal.staffId;
}

function assertSaleAccess(principal: Principal, sale: typeof checkout.$inferSelect) {
  const restricted =
    principal.role === "staff" && !permissionsFor(principal.role, principal.accessPreset).allSales;
  if (
    (principal.role === "client" && (!sale.clientId || !ownsClient(principal, sale.clientId))) ||
    (restricted && !ownsSale(principal, sale))
  )
    throw new DomainError("not_found", "Checkout not found");
}

export function saleRow(
  db: Tx,
  id: string,
  principal: Principal,
  lock: true,
): Promise<typeof checkout.$inferSelect>;
export function saleRow(
  db: Connection,
  id: string,
  principal: Principal,
  lock?: false,
): Promise<typeof checkout.$inferSelect>;
export async function saleRow(db: Connection, id: string, principal: Principal, lock = false) {
  if (principal.role !== "client") requireOperator(principal);
  const query = db.select().from(checkout).where(eq(checkout.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new DomainError("not_found", "Checkout not found");
  assertSaleAccess(principal, row);
  // Receipt first, scheduling next, then client/value/inventory and appointment rows.
  if (lock && row.appointmentId) await lockScheduling(db as Tx);
  return row;
}

/** Card or Bizum taken by an online provider (Redsys, Stripe, Addon Payments...). */
export const isOnlineMethod = (method: string): method is "online_card" | "online_bizum" =>
  method === "online_card" || method === "online_bizum";

function bankPaymentReconcileAfter(payment: typeof checkoutPayment.$inferSelect) {
  if (payment.status === "pending" && payment.bankOrder && isOnlineMethod(payment.method))
    return new Date(payment.updatedAt.getTime() + 60_000);
}

function bankRefundReconcileAfter(refund: typeof checkoutRefund.$inferSelect) {
  if (refund.status === "reconciliation") return refund.updatedAt;
  if (refund.status === "dispatched") return new Date(refund.updatedAt.getTime() + 60_000);
}

function refundView(
  refund: typeof checkoutRefund.$inferSelect,
  chain = false,
): Checkout["refunds"][number] {
  return {
    id: refund.id,
    paymentId: refund.paymentId,
    amountCents: refund.amountCents,
    status: refund.status,
    ...(refund.cancelledAt ? { cancelledAt: refund.cancelledAt.toISOString() } : {}),
    reason: refund.reason,
    createdAt: refund.createdAt.toISOString(),
    updatedAt: refund.updatedAt.toISOString(),
    reconcileAfter: chain ? undefined : bankRefundReconcileAfter(refund)?.toISOString(),
  };
}
export async function lockReceipt(tx: Tx, id: string) {
  const [row] = await tx.select().from(checkout).where(eq(checkout.id, id)).for("update");
  if (row?.appointmentId) await lockScheduling(tx);
  return row;
}
async function snapshot(
  db: Connection,
  row: typeof checkout.$inferSelect,
  now = new Date(),
): Promise<Checkout> {
  const lines = await db
    .select()
    .from(checkoutLine)
    .where(eq(checkoutLine.checkoutId, row.id))
    .orderBy(checkoutLine.createdAt, checkoutLine.id);
  const payments = await db
    .select()
    .from(checkoutPayment)
    .where(eq(checkoutPayment.checkoutId, row.id))
    .orderBy(checkoutPayment.createdAt, checkoutPayment.id);
  const refunds = payments.length
    ? await db
        .select()
        .from(checkoutRefund)
        .where(
          and(
            inArray(
              checkoutRefund.paymentId,
              payments.map((p) => p.id),
            ),
          ),
        )
    : [];
  const paidCents = payments
    .filter((p) => recordedPaymentStatuses.includes(p.status))
    .reduce((a, b) => a + b.amountCents, 0);
  const refundedCents = refunds
    .filter((refund) => refund.status === completedRefundStatus)
    .reduce((a, b) => a + b.amountCents, 0);
  const balanceCents = row.status === "void" ? 0 : Math.max(0, row.totalCents - paidCents);
  const protection = row.appointmentId ? await protectionView(db, row.appointmentId) : null;
  const balanceLine = lines.find((line) => line.kind === "external_balance");
  const externalBalance =
    row.appointmentId && balanceLine
      ? await historicalImportedBalance(db, row.appointmentId, balanceLine.unitAmountCents)
      : undefined;
  const reward = await checkoutRewardView(db, row.id);
  return {
    ...(externalBalance ? { externalBalance } : {}),
    id: row.id,
    appointmentId: row.appointmentId,
    clientId: row.clientId,
    staffId: row.staffId,
    currency: "EUR",
    status: row.status,
    pricingVersion: row.pricingVersion,
    subtotalCents: row.subtotalCents,
    discountCents: row.discountCents,
    manualDiscountCents: row.manualDiscountCents,
    tipCents: row.tipCents,
    taxCents: row.taxCents,
    totalCents: row.totalCents,
    fulfilledAt: row.fulfilledAt?.toISOString() ?? null,
    paidCents,
    refundedCents,
    overpaidCents: Math.max(0, paidCents - refundedCents - row.totalCents),
    balanceCents,
    reward,
    ...(reward?.kind === "points"
      ? {
          canReturnPoints: await canReturnCheckoutPoints(db, row, reward, {
            lines,
            payments,
            refunds,
          }),
        }
      : {}),
    ...(protection
      ? { protection, payableCents: await protectedPayable(db, row, balanceCents, now) }
      : {}),
    lines: lines.map((line) => ({
      id: line.id,
      kind: line.kind,
      serviceId: line.serviceId,
      productId: line.productId,
      description: line.description,
      quantity: line.quantity,
      unitAmountCents: line.unitAmountCents,
      pricePending: line.pricePending,
      minimumUnitAmountCents: line.minimumUnitAmountCents,
      adjustedFromCents: line.adjustedFromCents,
      taxBasisPoints: line.taxBasisPoints,
      passPeriodId: line.passPeriodId,
      discountCents: line.discountCents,
      extra: line.extra,
      staffId: line.staffId ?? row.staffId,
    })),
    payments: payments.map((payment) => ({
      id: payment.id,
      method: payment.method,
      counterMethodId: payment.counterMethodId,
      methodLabel: payment.methodLabel,
      merchantInitiated: payment.merchantInitiated,
      status: payment.status,
      amountCents: payment.amountCents,
      order: payment.bankOrder,
      provider: isPaymentProvider(payment.provider) ? payment.provider : null,
      createdAt: payment.createdAt.toISOString(),
      updatedAt: payment.updatedAt.toISOString(),
      reconcileAfter: bankPaymentReconcileAfter(payment)?.toISOString(),
    })),
    refunds: refunds.map((refund) =>
      refundView(
        refund,
        payments.some((payment) => payment.id === refund.paymentId && payment.method === "chain"),
      ),
    ),
    createdAt: row.createdAt.toISOString(),
  };
}
export async function getCheckout(
  db: Database,
  id: string,
  principal: Principal,
  now = new Date(),
) {
  return db.transaction(async (tx) => snapshot(tx, await saleRow(tx, id, principal), now), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}
export async function listCheckouts(
  db: Database,
  principal: Principal,
  query: CheckoutListQuery = checkoutListQuerySchema.parse({}),
): Promise<CheckoutList> {
  requireOperator(principal);
  const permissions = permissionsFor(principal.role, principal.accessPreset);
  if (query.clientId && !permissions.clients)
    throw new DomainError("forbidden", "Client access is required");
  return db.transaction(
    async (tx) => {
      const clientIds = query.clientId ? await clientIdentityIds(tx, query.clientId) : null;
      const where = and(
        permissions.allSales
          ? undefined
          : sql`(${checkout.staffId} = ${principal.staffId} or (${checkout.staffId} is null and ${checkout.createdBy} = ${principal.userId}))`,
        query.status ? eq(checkout.status, query.status) : undefined,
        clientIds ? inArray(checkout.clientId, clientIds) : undefined,
        query.from ? sql`${checkout.createdAt} >= ${query.from}::timestamptz` : undefined,
        query.to ? sql`${checkout.createdAt} < ${query.to}::timestamptz` : undefined,
        query.method
          ? sql`exists(select 1 from ${checkoutPayment} where ${checkoutPayment.checkoutId} = ${checkout.id} and ${checkoutPayment.method} = ${query.method})`
          : undefined,
        query.search
          ? sql`(${checkout.id}::text ilike ${`%${query.search.replace(/[\\%_]/g, "\\$&")}%`} or exists(select 1 from ${checkoutLine} where ${checkoutLine.checkoutId}=${checkout.id} and ${checkoutLine.description} ilike ${`%${query.search.replace(/[\\%_]/g, "\\$&")}%`}))`
          : undefined,
      );
      const rows = await tx
        .select()
        .from(checkout)
        .where(where)
        .orderBy(desc(checkout.createdAt), desc(checkout.id))
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);
      const [count] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(checkout)
        .where(where);
      const results: Checkout[] = [];
      for (const row of rows) results.push(await snapshot(tx, row));
      const timezone = query.groupBy ? (await getSalonSettings(tx)).timezone : undefined;
      return {
        checkouts: results,
        total: count?.total ?? 0,
        page: query.page,
        pageSize: query.pageSize,
        ...(query.groupBy && timezone
          ? {
              groupTotals: {
                timezone,
                rows: await checkoutGroupTotals(tx, where, query.groupBy, timezone, rows),
              },
            }
          : {}),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function refreshStatus(tx: Tx, id: string, now = new Date()) {
  await syncProtectionPayment(tx, id, now);
  const [row] = await tx.select().from(checkout).where(eq(checkout.id, id));
  if (!row) return;
  if (
    row.status === "void" ||
    (await syncCheckoutPassRefunds(tx, id)) ||
    (await syncCheckoutGiftRefunds(tx, id))
  ) {
    await syncStampsAfterSpecialRefund(tx, row, now);
    return;
  }
  const view = await snapshot(tx, row);
  if (view.lines.some((line) => line.pricePending)) {
    await tx.update(checkout).set({ status: "open" }).where(eq(checkout.id, id));
    return;
  }
  const status =
    view.refundedCents > 0
      ? view.paidCents - view.refundedCents >= view.totalCents
        ? "paid"
        : view.refundedCents >= view.paidCents
          ? "refunded"
          : "partially_refunded"
      : view.paidCents >= view.totalCents
        ? "paid"
        : "open";
  if (
    status === "refunded" &&
    !row.fulfilledAt &&
    (view.reward?.state === "held" || view.lines.some((line) => line.kind === "product")) &&
    !view.payments.some(
      (payment) => payment.status === "pending" || payment.status === "reconciliation",
    )
  ) {
    await releaseCheckoutInventory(tx, id);
    await releaseCheckoutReward(tx, id, now);
    await tx.update(checkout).set({ status: "void" }).where(eq(checkout.id, id));
    return;
  }
  if (status === "paid" && !row.fulfilledAt && (await canFulfillProtected(tx, row)))
    await fulfillCheckout(tx, id);
  await tx.update(checkout).set({ status }).where(eq(checkout.id, id));
  await syncCheckoutRewards(tx, id);
}
async function fulfillCheckout(tx: Tx, id: string) {
  await consumeReservedInventory(tx, id);
  await accrueCommissions(tx, id);
  const fulfilledAt = new Date();
  await activateCheckoutGifts(tx, id, fulfilledAt);
  await activateCheckoutPasses(tx, id);
  await tx.update(checkout).set({ fulfilledAt }).where(eq(checkout.id, id));
  await syncCheckoutRewards(tx, id, true);
  return fulfilledAt;
}
export async function refreshAppointmentCheckout(tx: Tx, appointmentId: string, now: Date) {
  const rows = await tx
    .select()
    .from(checkout)
    .where(and(eq(checkout.appointmentId, appointmentId), activeAppointmentCheckout));
  for (const row of rows) await refreshStatus(tx, row.id, now);
}
export async function voidCheckout(db: Database, id: string, principal: Principal) {
  return db.transaction((tx) => voidCheckoutInTransaction(tx, id, principal));
}
async function voidCheckoutInTransaction(tx: Tx, id: string, principal: Principal) {
  const row = await saleRow(tx, id, principal, true);
  if (row.status === "void") return snapshot(tx, row);
  await assertNoTerminalCharge(tx, id);
  if (row.appointmentId && (await protectionView(tx, row.appointmentId)))
    throw new DomainError("invalid_state", "Cancel the appointment to release its deposit hold");
  const payments = await tx
    .select()
    .from(checkoutPayment)
    .where(eq(checkoutPayment.checkoutId, id));
  if (row.status !== "open" || row.fulfilledAt || payments.some((p) => p.status !== "failed"))
    throw new DomainError(
      "invalid_state",
      "Only unpaid checkouts without unresolved payment attempts can be voided",
    );
  await releaseCheckoutInventory(tx, id);
  await voidCheckoutGifts(tx, id);
  await voidCheckoutPasses(tx, id, principal.userId);
  await releaseCheckoutReward(tx, id);
  const [updated] = await tx
    .update(checkout)
    .set({ status: "void" })
    .where(eq(checkout.id, id))
    .returning();
  if (!updated) throw new Error("Checkout void failed");
  await recordAudit(tx, {
    actorUserId: principal.userId,
    action: "commerce.checkout_voided",
    entity: "checkout",
    entityId: id,
  });
  return snapshot(tx, updated);
}
/**
 * Changes what an unpaid appointment receipt charges: prices of the booked services, extra lines,
 * discount and tip. The receipt is replaced in one transaction, so stock reservations and taxes
 * come from the same code as a new one. Prices already agreed and who did each service are kept.
 */
export async function reviseCheckout(
  db: Database,
  id: string,
  input: ReviseCheckout,
  principal: Principal,
) {
  requireOperator(principal);
  return db.transaction(async (tx) => {
    const row = await saleRow(tx, id, principal, true);
    if (!row.appointmentId)
      throw new DomainError("invalid_state", "Only appointment receipts can be revised");
    const view = await snapshot(tx, row);
    if (row.status !== "void" && (view.externalBalance || view.reward))
      throw new DomainError("invalid_state", "This receipt cannot be revised");
    if (row.status !== "void") await voidCheckoutInTransaction(tx, id, principal);
    const booked = view.lines.filter((line) => line.kind === "service" && !line.extra);
    const changes = new Map(input.booked?.map((line) => [line.id, line.unitAmountCents]));
    for (const id of changes.keys())
      if (!booked.some((line) => line.id === id))
        throw new DomainError("validation_error", "Only booked services can change their price");
    const revised = await createCheckoutInTransaction(
      tx,
      { ...input, appointmentId: row.appointmentId, currency: "EUR" },
      principal,
      {
        // A repeated request finds its receipt by key; a stale one must not replace a newer one.
        replayOnly: row.status === "void",
        agreedLines: booked.map((line) => ({
          serviceId: line.serviceId ?? null,
          staffId: line.staffId ?? null,
          changedCents: changes.get(line.id),
          agreedCents: line.pricePending ? undefined : line.unitAmountCents,
          adjusted: typeof line.adjustedFromCents === "number",
        })),
      },
    );
    if (row.status !== "void" && changes.size)
      await recordAudit(tx, {
        actorUserId: principal.userId,
        action: "commerce.booked_prices_changed",
        entity: "checkout",
        entityId: revised.id,
        metadata: {
          replaces: id,
          lines: booked.flatMap((line) =>
            changes.has(line.id)
              ? [
                  {
                    description: line.description,
                    fromCents: line.unitAmountCents,
                    toCents: changes.get(line.id),
                  },
                ]
              : [],
          ),
        },
      });
    if (input.discountCents > 0 && revised.lines.some((line) => line.pricePending))
      throw new DomainError(
        "validation_error",
        "Set the final service amounts before applying a manual discount",
      );
    return revised;
  });
}
export async function createCheckout(
  db: Database,
  input: CreateCheckoutInput,
  principal: Principal,
) {
  return db.transaction((tx) => createCheckoutInTransaction(tx, input, principal));
}
export async function getCheckoutInTransaction(tx: Tx, id: string, principal: Principal) {
  return snapshot(tx, await saleRow(tx, id, principal));
}

async function linkedAppointmentCheckout(db: Connection, appointmentId: string) {
  // A protected booking retains its original receipt after settlement or void.
  const [linked] = await db
    .select({ receipt: checkout })
    .from(checkout)
    .leftJoin(bookingProtection, eq(bookingProtection.checkoutId, checkout.id))
    .where(
      and(
        eq(checkout.appointmentId, appointmentId),
        or(activeAppointmentCheckout, isNotNull(bookingProtection.checkoutId)),
      ),
    )
    .orderBy(desc(sql`${bookingProtection.checkoutId} IS NOT NULL`))
    .limit(1);
  return linked?.receipt;
}

export async function readAppointmentCheckout(
  tx: Tx,
  id: string,
  principal: Principal,
  now?: Date,
) {
  requireOperator(principal);
  const receipt = await linkedAppointmentCheckout(tx, id);
  if (!receipt) return null;
  assertSaleAccess(principal, receipt);
  return snapshot(tx, receipt, now);
}

/** Line professionals must be active; staff without all-sales access can only credit themselves. */
async function assertLineStaff(tx: Tx, input: CreateCheckoutInput, principal: Principal) {
  const ids = [...new Set(input.lines.flatMap((line) => (line.staffId ? [line.staffId] : [])))];
  if (!ids.length) return;
  if (principal.role === "client")
    throw new DomainError("forbidden", "Clients cannot attribute sales");
  if (
    !permissionsFor(principal.role, principal.accessPreset).allSales &&
    ids.some((id) => id !== principal.staffId)
  )
    throw new DomainError("forbidden", "Staff can only attribute sales to themselves");
  await assertActiveStaff(tx, ids);
}

export async function assertActiveStaff(tx: Connection, ids: string[]) {
  const found = await tx
    .select({ id: staffProfile.id })
    .from(staffProfile)
    .where(
      and(
        inArray(staffProfile.id, ids),
        eq(staffProfile.active, true),
        isNull(staffProfile.deletedAt),
      ),
    );
  if (found.length !== ids.length)
    throw new DomainError("not_found", "Active staff member not found");
}

export async function createCheckoutInTransaction(
  tx: Tx,
  input: CreateCheckoutInput,
  principal: Principal,
  options: {
    giftPurchase?: { priceCents: number };
    now?: Date;
    replayOnly?: boolean;
    /** What the receipt being replaced already says about each booked service. */
    agreedLines?: {
      serviceId: string | null;
      staffId: string | null;
      changedCents?: number;
      agreedCents?: number;
      adjusted: boolean;
    }[];
  } = {},
) {
  const giftPurchase =
    options.giftPurchase !== undefined &&
    input.lines.length === 1 &&
    input.lines[0]?.kind === "gift_card" &&
    input.lines[0].quantity === 1 &&
    !input.appointmentId &&
    !input.staffId &&
    !input.discountCents &&
    !input.tipCents;
  if (input.lines.some((line) => line.kind === "gift_card") && !giftPurchase)
    throw new DomainError("forbidden", "Gift purchases must use the gift card purchase workflow");
  if (giftPurchase && principal.role === "client" && input.clientId !== principal.clientId)
    throw new DomainError("forbidden", "Gift buyer must match the authenticated client");
  if (
    principal.role === "client" &&
    !giftPurchase &&
    (!input.appointmentId ||
      input.lines.length ||
      input.discountCents ||
      input.staffId ||
      input.useClientDiscount)
  )
    throw new DomainError("forbidden", "Clients can check out only their own appointment");
  if (principal.role !== "client") requireOperator(principal);
  const hasPriceReviews = input.lines.some((line) => line.catalogPriceReview);
  if (hasPriceReviews && input.appointmentId)
    throw new DomainError("validation_error", "Use a separate sale to adjust catalog prices");
  // New receipts have no existing receipt lock. Coordinate before the appointment-specific
  // create lock, which booking creation may already hold under the scheduling lock.
  if (input.appointmentId) await lockScheduling(tx);
  // Serialize repeated creates before looking up idempotency or the unique appointment.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`checkout:${input.appointmentId ?? `${principal.userId}:${input.idempotencyKey}`}`}, 0))`,
  );
  const requestHash = idemHash(input);
  const [existing] = await tx
    .select()
    .from(checkout)
    .where(
      and(
        eq(checkout.createdBy, principal.userId),
        eq(checkout.idempotencyKey, input.idempotencyKey),
      ),
    );
  if (existing) {
    assertSaleAccess(principal, existing);
    checkReplay(existing, requestHash);
    return snapshot(tx, existing, options.now);
  }
  if (options.replayOnly)
    throw new DomainError("invalid_state", "The receipt was already replaced; reload it");
  let clientId = input.clientId ?? null;
  let staffId = input.staffId ?? (principal.role === "staff" ? principal.staffId : null);
  if (
    principal.role === "staff" &&
    !permissionsFor(principal.role, principal.accessPreset).allSales &&
    input.staffId &&
    input.staffId !== principal.staffId
  )
    throw new DomainError("forbidden", "Staff can only attribute sales to themselves");
  if (input.tipCents > 0 && !(await getSalonSettings(tx)).tipsEnabled)
    throw new DomainError("validation_error", "Tips are turned off for this salon");
  await assertLineStaff(tx, input, principal);
  if (staffId && !input.appointmentId) {
    const [seller] = await tx
      .select()
      .from(staffProfile)
      .where(
        and(
          eq(staffProfile.id, staffId),
          eq(staffProfile.active, true),
          isNull(staffProfile.deletedAt),
        ),
      );
    if (!seller) throw new DomainError("not_found", "Active staff member not found");
  }
  const lines: {
    id?: string;
    kind: string;
    staffId?: string | null;
    productId?: string;
    giftCardId?: string;
    unitCostCents?: number | null;
    serviceId?: string | null;
    membershipPeriodId?: string | null;
    description: string;
    quantity: number;
    unitAmountCents: number;
    pricePending?: boolean;
    minimumUnitAmountCents?: number;
    taxBasisPoints: number;
    extra?: boolean;
    adjustedFromCents?: number | null;
    discountCents?: number;
    taxCents?: number;
  }[] = [];
  if (input.appointmentId) {
    const [booking] = await tx
      .select()
      .from(appointment)
      .where(eq(appointment.id, input.appointmentId))
      .for("update");
    if (
      !booking ||
      booking.deletedAt ||
      (principal.role === "client" && !ownsClient(principal, booking.clientId)) ||
      (principal.role === "staff" &&
        !permissionsFor(principal.role, principal.accessPreset).allSales &&
        booking.staffId !== principal.staffId)
    )
      throw new DomainError("not_found", "Appointment not found");
    if (booking.status === "cancelled")
      throw new DomainError("invalid_state", "Cancelled appointments cannot be checked out");
    if (clientId && clientId !== booking.clientId)
      throw new DomainError("validation_error", "Checkout client must match appointment");
    clientId = booking.clientId;
    if (input.staffId && input.staffId !== booking.staffId)
      throw new DomainError(
        "validation_error",
        "Appointment seller must match the booked professional",
      );
    staffId = booking.staffId;
    const previous = await linkedAppointmentCheckout(tx, booking.id);
    if (previous) {
      assertSaleAccess(principal, previous);
      if (input.lines.length || input.discountCents || input.tipCents || input.clientId)
        checkReplay(previous, requestHash);
      return snapshot(tx, previous, options.now);
    }
    await assertAppointmentBillable(tx, booking.id);
    const booked = await tx
      .select()
      .from(appointmentService)
      .where(eq(appointmentService.appointmentId, booking.id))
      .orderBy(asc(appointmentService.position));
    if (!booked.length || booked.some((s) => s.currency !== input.currency))
      throw new DomainError(
        "validation_error",
        "Appointment currency must match the EUR merchant currency",
      );
    const partial = (await importedPartialPayments(tx, [booking.id])).get(booking.id);
    if (partial) {
      if (input.lines.length || input.discountCents || input.tipCents || input.useClientDiscount)
        throw new DomainError(
          "validation_error",
          "A Booksy balance cannot include extra lines, tips or discounts",
        );
      if (
        (await protectionView(tx, booking.id)) ||
        booked.reduce((sum, line) => sum + (line.reviewedPriceCents ?? line.priceCents), 0) !==
          partial.paidInBooksyCents + partial.dueInCitameCents
      )
        throw new DomainError("invalid_state", "The original Booksy balance needs review");
      lines.push({
        kind: "external_balance",
        description: "Saldo de Booksy",
        quantity: 1,
        unitAmountCents: partial.dueInCitameCents,
        taxBasisPoints: 0,
      });
    } else {
      const rates = await serviceTaxRates(
        tx,
        booked.map((s) => s.serviceId),
      );
      const agreed = [...(options.agreedLines ?? [])];
      const agreedLine = (serviceId: string | null) => {
        const index = agreed.findIndex((line) => line.serviceId === serviceId);
        return index < 0 ? undefined : agreed.splice(index, 1)[0];
      };
      lines.push(
        ...booked.map((s) => {
          const open = s.reviewedPriceCents === null && needsFinalPrice(s.priceType);
          const line = agreedLine(s.serviceId);
          const price = s.reviewedPriceCents ?? s.priceCents;
          const final =
            line?.changedCents ?? (open || line?.adjusted ? line?.agreedCents : undefined);
          if (final !== undefined && s.priceType === "from" && final < s.priceCents)
            throw new DomainError(
              "validation_error",
              "The final price cannot be below the advertised minimum",
            );
          return {
            kind: "service",
            staffId: line?.staffId ?? booking.staffId,
            serviceId: s.serviceId,
            description: s.name,
            quantity: 1,
            unitAmountCents: final ?? price,
            adjustedFromCents: !open && final !== undefined && final !== price ? price : null,
            pricePending: open && final === undefined,
            minimumUnitAmountCents: s.priceType === "from" ? s.priceCents : 0,
            taxBasisPoints: rates.of(s.serviceId),
          };
        }),
      );
      const travel = travelFeeLine(booking, rates.fallback);
      if (travel) lines.push({ ...travel, staffId: booking.staffId });
    }
  }
  const bookedLines = lines.length;
  const products = await loadCheckoutProducts(tx, input.lines);
  const services = await checkoutServices(
    tx,
    input,
    lines.flatMap((line) => (line.kind === "service" && line.serviceId ? [line.serviceId] : [])),
  );
  const serviceRates = await serviceTaxRates(tx, [...services.keys()]);
  if (clientId && !input.appointmentId) {
    const root = await lockClientRoot(tx, clientId);
    if (root.id !== clientId)
      throw new DomainError("client_merged", "Review the surviving client before creating a sale");
  }
  const catalogPriceReviews = [];
  for (const line of input.lines) {
    const review = line.catalogPriceReview;
    const id = review && Bun.randomUUIDv7();
    if (review && id) catalogPriceReviews.push({ checkoutLineId: id, ...review });
    if (line.kind === "service") {
      const item = services.get(line.serviceId ?? "");
      if (!item) throw new DomainError("not_found", "Service not found");
      if (line.catalogPriceReview && item.priceType !== "fixed")
        throw new DomainError("validation_error", "Only fixed service prices can be adjusted here");
      lines.push({
        id,
        kind: "service",
        staffId: line.staffId ?? staffId,
        serviceId: item.id,
        description: item.name,
        quantity: line.quantity,
        unitAmountCents: reviewedCatalogPrice(item.priceCents, line.catalogPriceReview),
        pricePending: needsFinalPrice(item.priceType),
        minimumUnitAmountCents: item.priceType === "from" ? item.priceCents : 0,
        taxBasisPoints: serviceRates.of(item.id),
      });
      continue;
    }
    if (line.kind === "gift_card") {
      const card = await pendingGiftForCheckout(tx, line.giftCardId ?? "", principal);
      lines.push({
        kind: "gift_card",
        giftCardId: card.id,
        description: card.label || "Gift card",
        quantity: 1,
        unitAmountCents: options.giftPurchase?.priceCents ?? card.amountCents,
        taxBasisPoints: 0,
      });
      continue;
    }
    if (line.kind === "product") {
      const product = line.productId ? products.get(line.productId) : undefined;
      if (!product) throw new DomainError("not_found", "Product not found");
      lines.push({
        id,
        kind: "product",
        staffId: line.staffId ?? staffId,
        productId: product.id,
        description: product.name,
        quantity: line.quantity,
        unitAmountCents: reviewedCatalogPrice(product.priceCents, line.catalogPriceReview),
        unitCostCents: product.costCents,
        taxBasisPoints: product.taxBasisPoints,
      });
      continue;
    }
    if (line.unitAmountCents === undefined || !line.description)
      throw new DomainError("validation_error", "Custom items need a description and amount");
    lines.push({
      kind: "custom",
      staffId: line.staffId ?? staffId,
      description: line.description,
      quantity: line.quantity,
      unitAmountCents: line.unitAmountCents,
      taxBasisPoints: line.taxBasisPoints,
    });
  }
  if (
    !input.appointmentId &&
    lines.some((line) => line.pricePending) &&
    (input.discountCents > 0 || input.useClientDiscount)
  )
    throw new DomainError(
      "validation_error",
      "Set the final service amounts before applying a manual discount",
    );
  const subtotalCents = lines.reduce((a, b) => a + b.quantity * b.unitAmountCents, 0);
  const [discountClient] =
    input.useClientDiscount && clientId
      ? await tx
          .select({ details: clientProfile.contactDetails })
          .from(clientProfile)
          .where(eq(clientProfile.id, clientId))
      : [];
  const personalDiscount = discountClient?.details.discountBasisPoints ?? 0;
  const reviewedDiscount = input.useClientDiscount
    ? Math.round((subtotalCents * personalDiscount) / 10000)
    : input.discountCents;
  const manualDiscounts = allocateDiscount(
    lines.map((line) => line.quantity * line.unitAmountCents),
    Math.min(reviewedDiscount, subtotalCents),
  );
  const memberDiscounts = await membershipDiscounts(tx, clientId, input.appointmentId, lines);
  const effectiveDiscounts = lines.map((_, index) =>
    Math.max(manualDiscounts[index] ?? 0, memberDiscounts[index]?.amountCents ?? 0),
  );
  const discountCents = effectiveDiscounts.reduce((sum, n) => sum + n, 0);
  const totalCents = subtotalCents - discountCents + input.tipCents;
  if (
    !lines.length ||
    subtotalCents > 2147483647 ||
    input.discountCents > subtotalCents ||
    !Number.isSafeInteger(totalCents) ||
    totalCents < 0 ||
    totalCents > 999999999
  )
    throw new DomainError("validation_error", "Invalid checkout total or discount");
  // Prices include tax. Discounts are allocated proportionally in integer cents.
  const discounts = effectiveDiscounts;
  let taxCents = 0;
  for (const [index, line] of lines.entries()) {
    const gross = line.quantity * line.unitAmountCents;
    const discount = discounts[index] ?? 0;
    line.discountCents = discount;
    if (
      (memberDiscounts[index]?.amountCents ?? 0) > 0 &&
      discount === memberDiscounts[index]?.amountCents
    )
      line.membershipPeriodId = memberDiscounts[index]?.periodId ?? null;
    line.taxCents = Math.round(
      ((gross - discount) * line.taxBasisPoints) / (10000 + line.taxBasisPoints),
    );
    taxCents += line.taxCents;
  }
  const [row] = await tx
    .insert(checkout)
    .values({
      appointmentId: input.appointmentId,
      clientId,
      staffId,
      subtotalCents,
      discountCents,
      manualDiscountCents: Math.min(reviewedDiscount, subtotalCents),
      tipCents: input.tipCents,
      taxCents,
      totalCents,
      status: totalCents === 0 && !lines.some((l) => l.pricePending) ? "paid" : "open",
      createdBy: principal.userId,
      idempotencyKey: input.idempotencyKey,
      requestHash,
    })
    .returning();
  if (!row) throw new Error("Checkout insert failed");
  const insertedLines = await tx
    .insert(checkoutLine)
    .values(
      lines.map((line, index) => ({
        ...line,
        extra: Boolean(input.appointmentId) && index >= bookedLines,
        checkoutId: row.id,
      })),
    )
    .returning();
  await reserveCheckoutProducts(tx, row.id, insertedLines);
  if (totalCents === 0 && !lines.some((l) => l.pricePending))
    row.fulfilledAt = await fulfillCheckout(tx, row.id);
  await recordAudit(tx, {
    actorUserId: principal.userId,
    action: "commerce.checkout_created",
    entity: "checkout",
    entityId: row.id,
    metadata: {
      totalCents,
      currency: row.currency,
      ...(catalogPriceReviews.length > 0 && { catalogPriceReviews }),
    },
  });
  return snapshot(tx, row, options.now);
}
/** Terminal charges of a receipt, alone or as part of a visit. */
export const chargesReceipt = (checkoutId: string) =>
  or(
    eq(terminalCharge.checkoutId, checkoutId),
    sql`${checkoutId}::uuid = any(${terminalCharge.visitCheckoutIds})`,
  );
/** The amount is already on a terminal: nothing else may touch the receipt until it answers. */
export async function assertNoTerminalCharge(tx: Tx, checkoutId: string) {
  const [waiting] = await tx
    .select({ id: terminalCharge.id })
    .from(terminalCharge)
    .where(
      and(
        chargesReceipt(checkoutId),
        eq(terminalCharge.status, "waiting"),
        sql`${terminalCharge.expiresAt} > now()`,
      ),
    );
  if (waiting)
    throw new DomainError("invalid_state", "Wait for the terminal or cancel its charge first");
}
async function lockCashRegister(tx: Tx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('sob.cash-session', 0))`);
}
type CashSessionRow = typeof cashSession.$inferSelect;
/**
 * The drawer a payment or movement uses when several are open: the caller's own drawer as a
 * professional, then one they opened, then a shared one, then the most recent.
 */
export function pickCashDrawer<T extends Pick<CashSessionRow, "staffId" | "openedBy">>(
  open: readonly T[],
  principal?: Pick<Principal, "userId" | "staffId">,
): T | undefined {
  if (!principal) return open[0];
  return (
    (principal.staffId ? open.find((s) => s.staffId === principal.staffId) : undefined) ??
    open.find((s) => !s.staffId && s.openedBy === principal.userId) ??
    open.find((s) => !s.staffId) ??
    open[0]
  );
}
async function openSession(tx: Tx, principal?: Pick<Principal, "userId" | "staffId">) {
  await lockCashRegister(tx);
  const open = await tx
    .select()
    .from(cashSession)
    .where(isNull(cashSession.closedAt))
    .orderBy(desc(cashSession.openedAt), desc(cashSession.id))
    .for("update");
  const session = pickCashDrawer(open, principal);
  if (!session)
    throw new DomainError(
      "invalid_state",
      "Open the cash register before recording cash movements",
    );
  return session;
}
async function cashSessionForMovement(
  tx: Tx,
  id: string | undefined,
  principal?: Pick<Principal, "userId" | "staffId">,
) {
  if (!id) return openSession(tx, principal);
  await lockCashRegister(tx);
  const [session] = await tx.select().from(cashSession).where(eq(cashSession.id, id)).for("update");
  if (!session) throw new DomainError("not_found", "Cash session not found");
  return session;
}
export async function startPayment(
  db: Database,
  id: string,
  input: StartPaymentInput,
  principal: Principal,
  gateway: PaymentGateway | null,
  bizumEnabled = false,
  recurring: RecurringPaymentSettings | null = null,
  now = new Date(),
) {
  if (
    principal.role === "client" &&
    !["online_card", "online_bizum", "gift_card", "package", "membership"].includes(input.method)
  )
    throw new DomainError("forbidden", "Clients cannot record manual payments");
  const bank = isOnlineMethod(input.method);
  if (bank && (!gateway || (input.method === "online_bizum" && !bizumEnabled)))
    throw new DomainError("payment_unavailable", "This online payment method is not configured");
  const started = await db.transaction(async (tx) =>
    startPaymentInTransaction(tx, await saleRow(tx, id, principal, true), input, principal, {
      now,
      gateway,
      bizumEnabled,
      recurring,
    }),
  );
  // Providers such as Stripe create the hosted page over the network: never inside a lock.
  return { payment: started.payment, form: await hostedForm(started.hosted, gateway) };
}

export async function lockVisitPaymentPrerequisites(
  tx: Tx,
  method: VisitPaymentInput["method"],
  receiptIds: string[],
) {
  // Match a single cash payment: register before fulfillment. Lock the grouped stock
  // before the first receipt can take any CRM or loyalty locks.
  if (method === "cash") await openSession(tx);
  await lockVisitCheckoutProducts(tx, receiptIds);
}

/** The caller has authorized and locked the receipt before taking the scheduling lock. */
export async function startPaymentInTransaction(
  tx: Tx,
  sale: typeof checkout.$inferSelect,
  input: StartPaymentInput,
  principal: Principal,
  {
    now,
    gateway = null,
    bizumEnabled = false,
    recurring = null,
    visitPaymentId,
  }: {
    now: Date;
    gateway?: PaymentGateway | null;
    bizumEnabled?: boolean;
    recurring?: RecurringPaymentSettings | null;
    visitPaymentId?: string;
  },
) {
  const id = sale.id;
  const bank = isOnlineMethod(input.method);
  const requestHash = idemHash(input);
  const [previous] = await tx
    .select()
    .from(checkoutPayment)
    .where(
      and(
        eq(checkoutPayment.checkoutId, id),
        eq(checkoutPayment.idempotencyKey, input.idempotencyKey),
      ),
    );
  if (sale.appointmentId && !previous) await assertAppointmentBillable(tx, sale.appointmentId);
  let payment = previous;
  if (previous) checkReplay(previous, requestHash);
  else {
    await assertNoTerminalCharge(tx, id);
    const view = await snapshot(tx, sale);
    if (
      view.externalBalance &&
      (!["cash", "external_card", "external_other", "online_card", "online_bizum"].includes(
        input.method,
      ) ||
        view.totalCents !== view.externalBalance.dueInCitameCents)
    )
      throw new DomainError("invalid_state", "Collect only the verified Booksy balance in money");
    if (view.lines.some((line) => line.pricePending) && view.protection?.state !== "pending")
      throw new DomainError(
        "invalid_state",
        "The salon must set the final service price before payment",
      );
    await assertRewardPayment(tx, sale, input.method);
    await assertProtectedPayment(tx, sale, input.amountCents, input.method, view.balanceCents, now);
    if (
      sale.status !== "open" ||
      input.amountCents > view.balanceCents ||
      view.payments.some((p) => p.status === "pending" || p.status === "reconciliation")
    )
      throw new DomainError(
        "invalid_state",
        "Payment exceeds the balance or another payment is unresolved",
      );
    const tender = await resolveCounterTender(tx, input.method, input.counterMethodId);
    const session = input.method === "cash" ? await openSession(tx, principal) : null;
    if (session && (await cashView(tx, session)).expectedCents + input.amountCents > 999999999)
      throw new DomainError(
        "invalid_state",
        "The register balance exceeds its supported cash limit",
      );
    const mandateRequested = Boolean(
      recurring &&
      input.method === "online_card" &&
      (await needsCardMandate(tx, sale, input.amountCents, principal)),
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      const order = bank ? `${randomInt(1000, 10000)}${randomBytes(4).toString("hex")}` : null;
      [payment] = await tx
        .insert(checkoutPayment)
        .values({
          checkoutId: id,
          visitPaymentId,
          method: input.method,
          ...tender,
          mandateRequested,
          amountCents: input.amountCents,
          status: bank ? "pending" : "succeeded",
          bankOrder: order,
          provider: bank ? (gateway?.provider ?? null) : null,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          createdBy: principal.userId,
          cashSessionId: session?.id,
        })
        .onConflictDoNothing()
        .returning();
      if (payment) break;
    }
    if (!payment)
      throw new DomainError("invalid_state", "Could not allocate a unique payment order");
    if (input.method === "package" || input.method === "membership") {
      await redeemPass(tx, input, payment.id, id, principal);
      await assertGiftServiceCoverage(tx, id);
    }
    if (input.method === "gift_card")
      await redeemGift(tx, input.giftCardCode ?? "", input.amountCents, payment.id, id, principal);
    if (session)
      await tx.insert(cashMovement).values({
        sessionId: session.id,
        paymentId: payment.id,
        amountCents: payment.amountCents,
        kind: "sale",
        reason: "Checkout payment",
        idempotencyKey: `payment-${payment.id}`,
        requestHash,
        createdBy: principal.userId,
      });
    await refreshStatus(tx, id, now);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.payment_started",
      entity: "checkout_payment",
      entityId: payment.id,
      metadata: {
        amountCents: payment.amountCents,
        method: payment.method,
        status: payment.status,
      },
    });
  }
  if (!payment) throw new Error("Missing payment after transaction");
  const hosted = hostedRequest(payment, gateway, bizumEnabled);
  if (previous && hosted) await assertHostedBalance(tx, sale, payment, now);
  return {
    payment: {
      id: payment.id,
      order: payment.bankOrder,
      amountCents: payment.amountCents,
      method: payment.method,
      status: payment.status,
    },
    hosted,
  };
}
type HostedRequest = Parameters<PaymentGateway["checkout"]>[0];
/** Card/Bizum page the customer can still open: same provider that holds the order. */
function hostedRequest(
  payment: typeof checkoutPayment.$inferSelect,
  gateway: PaymentGateway | null,
  bizumEnabled: boolean,
): HostedRequest | null {
  if (
    !gateway ||
    payment.merchantInitiated ||
    !payment.bankOrder ||
    payment.status !== "pending" ||
    (payment.provider ?? "redsys") !== gateway.provider ||
    (payment.method !== "online_card" && !(payment.method === "online_bizum" && bizumEnabled))
  )
    return null;
  return {
    order: payment.bankOrder,
    amountCents: payment.amountCents,
    currency: payment.currency,
    method: payment.method === "online_bizum" ? "bizum" : "card",
    createMandate: payment.mandateRequested,
  };
}
async function hostedForm(request: HostedRequest | null, gateway: PaymentGateway | null) {
  if (!request || !gateway) return null;
  try {
    return await gateway.checkout(request);
  } catch {
    throw new DomainError("payment_unavailable", "The payment provider could not open the payment");
  }
}

async function assertHostedBalance(
  tx: Tx,
  sale: typeof checkout.$inferSelect,
  payment: typeof checkoutPayment.$inferSelect,
  now: Date,
) {
  if (sale.appointmentId) await assertAppointmentBillable(tx, sale.appointmentId);
  const view = await snapshot(tx, sale, now);
  if (
    sale.status !== "open" ||
    payment.amountCents > view.balanceCents ||
    (view.lines.some((line) => line.pricePending) && view.protection?.state !== "pending")
  )
    throw new DomainError("invalid_state", "This payment can no longer be continued");
  await assertProtectedPayment(
    tx,
    sale,
    payment.amountCents,
    payment.method,
    view.balanceCents,
    now,
  );
}

export async function receiptHasHostedOrder(db: Database, receipt: string, paymentId: string) {
  const [payment] = await db
    .select({ id: checkoutPayment.id })
    .from(checkoutPayment)
    .where(
      and(
        eq(checkoutPayment.checkoutId, receipt),
        eq(checkoutPayment.id, paymentId),
        eq(checkoutPayment.merchantInitiated, false),
        inArray(checkoutPayment.method, ["online_card", "online_bizum"]),
      ),
    );
  return Boolean(payment);
}

export async function resumeHostedPayment(
  db: Database,
  checkoutId: string,
  paymentId: string,
  principal: Principal,
  gateway: PaymentGateway | null,
  bizumEnabled: boolean,
  now: Date,
) {
  const request = await db.transaction(
    async (tx) => {
      const sale = await saleRow(tx, checkoutId, principal);
      const [payment] = await tx
        .select()
        .from(checkoutPayment)
        .where(and(eq(checkoutPayment.checkoutId, checkoutId), eq(checkoutPayment.id, paymentId)));
      if (!payment) throw new DomainError("not_found", "Payment not found");
      const hosted = hostedRequest(payment, gateway, bizumEnabled);
      if (!hosted)
        throw new DomainError("invalid_state", "This payment can no longer be continued");
      await assertHostedBalance(tx, sale, payment, now);
      return hosted;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  return hostedForm(request, gateway);
}

/** `bank` comes from `gateway.receive`, which has already checked the provider signature. */
export async function receiveBankNotification(
  db: Database,
  provider: PaymentGateway["provider"],
  bank: BankNotification,
  recurring: RecurringPaymentSettings | null = null,
  now = new Date(),
) {
  return settleVerifiedBankPayment(db, bank, recurring, now, provider);
}
/** Trusted adapter boundary; bank authenticity is checked before this function is called. */
export async function settleVerifiedBankPayment(
  db: Database,
  bank: BankNotification,
  recurring: RecurringPaymentSettings | null = null,
  now = new Date(),
  provider: PaymentGateway["provider"] = "redsys",
) {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select()
      .from(checkoutPayment)
      .where(eq(checkoutPayment.bankOrder, bank.order));
    // One provider's signature never settles an order another provider holds.
    if (!found || (found.provider ?? "redsys") !== provider)
      throw new DomainError("validation_error", "Unknown bank order");
    const sale = await lockReceipt(tx, found.checkoutId);
    const [payment] = await tx
      .select()
      .from(checkoutPayment)
      .where(eq(checkoutPayment.id, found.id))
      .for("update");
    if (
      !sale ||
      !payment ||
      (bank.amountCents !== null && payment.amountCents !== bank.amountCents) ||
      payment.currency !== bank.currency
    )
      throw new DomainError("validation_error", "Bank amount or currency mismatch");
    if (payment.status === "succeeded" || payment.status === "reconciliation") {
      if (
        provider === "stripe" &&
        bank.success &&
        bank.providerReference &&
        !payment.providerReference
      )
        await tx
          .update(checkoutPayment)
          .set({ providerReference: bank.providerReference })
          .where(eq(checkoutPayment.id, payment.id));
      return;
    }
    if (payment.status === "failed" && !bank.success && payment.bankResponse === bank.responseCode)
      return;
    const closedProtection = await closeExpiredProtection(tx, sale, now);
    const view = await snapshot(tx, sale);
    const status = bank.success
      ? closedProtection || sale.status === "void" || payment.amountCents > view.balanceCents
        ? "reconciliation"
        : "succeeded"
      : "failed";
    await tx
      .update(checkoutPayment)
      .set({
        status,
        bankResponse: bank.responseCode,
        authorizationCode: bank.authorizationCode,
        ...(bank.providerReference ? { providerReference: bank.providerReference } : {}),
      })
      .where(eq(checkoutPayment.id, payment.id));
    await refreshStatus(tx, sale.id, now);
    if (status === "succeeded" && bank.mandate && recurring)
      await storeCardMandate(tx, sale.id, payment, bank.mandate, recurring);
    await recordAudit(tx, {
      actorUserId: null,
      action: "commerce.payment_settled",
      entity: "checkout_payment",
      entityId: payment.id,
      metadata: {
        status,
        provider,
        responseCode: bank.responseCode,
        amountCents: payment.amountCents,
      },
    });
  });
}
export async function manualRefund(
  db: Database,
  paymentId: string,
  input: RefundRequest,
  principal: Principal,
  currentGeneration: string,
) {
  requireOperator(principal, true);
  if (input.review) {
    if (input.review.actorUserId !== principal.userId)
      throw new DomainError(
        "forbidden",
        "Only the operator who reviewed this refund can submit it",
      );
    if (input.review.generation !== currentGeneration)
      throw new DomainError(
        "sync_generation_changed",
        "Review the refund against the restored receipt",
      );
  }
  if (input.passQuote && input.passQuote.generation !== currentGeneration)
    throw new DomainError("sync_generation_changed", "Quote the refund against the restored pass");
  return db.transaction(async (tx) => {
    const [initial] = await tx
      .select()
      .from(checkoutPayment)
      .where(eq(checkoutPayment.id, paymentId));
    if (!initial) throw new DomainError("not_found", "Payment not found");
    await saleRow(tx, initial.checkoutId, principal, true);
    const [payment] = await tx
      .select()
      .from(checkoutPayment)
      .where(eq(checkoutPayment.id, paymentId))
      .for("update");
    if (!payment) throw new DomainError("not_found", "Payment not found");
    const bank = isOnlineMethod(payment.method);
    if (input.review && (input.review.checkoutId !== payment.checkoutId || !bank))
      throw new DomainError(
        "invalid_state",
        "The reviewed bank payment does not match this receipt",
      );
    const requestHash = idemHash(input);
    const [previous] = await tx
      .select()
      .from(checkoutRefund)
      .where(
        and(
          eq(checkoutRefund.paymentId, payment.id),
          eq(checkoutRefund.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (previous) {
      if (input.review && previous.createdBy !== principal.userId)
        throw new DomainError(
          "forbidden",
          "Only the operator who reviewed this refund can submit it",
        );
      checkReplay(previous, requestHash);
      return input.review ? refundView(previous, payment.method === "chain") : previous;
    }
    if (!["succeeded", "reconciliation"].includes(payment.status))
      throw new DomainError("invalid_state", "Only captured payments can be refunded");
    const refunds = await tx
      .select()
      .from(checkoutRefund)
      .where(
        and(
          eq(checkoutRefund.paymentId, payment.id),
          inArray(checkoutRefund.status, [
            "requested",
            "dispatched",
            "succeeded",
            "reconciliation",
          ]),
        ),
      );
    if (refunds.reduce((a, b) => a + b.amountCents, 0) + input.amountCents > payment.amountCents)
      throw new DomainError("invalid_state", "Refund exceeds the captured amount");
    await queueChainReversal(tx, payment, input.amountCents);
    const session = payment.method === "cash" ? await openSession(tx, principal) : null;
    if (session && (await cashView(tx, session)).expectedCents < input.amountCents)
      throw new DomainError(
        "invalid_state",
        "The register does not contain enough cash for this refund",
      );
    const [refund] = await tx
      .insert(checkoutRefund)
      .values({
        paymentId,
        amountCents: input.amountCents,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        createdBy: principal.userId,
        status: bank ? "requested" : payment.method === "chain" ? "dispatched" : "succeeded",
      })
      .returning();
    if (!refund) throw new Error("Refund insert failed");
    await preparePassRefund(tx, refund, payment, input.passQuote);
    if (session)
      await tx.insert(cashMovement).values({
        sessionId: session.id,
        refundId: refund.id,
        amountCents: -input.amountCents,
        kind: "refund",
        reason: input.reason,
        idempotencyKey: `refund-${refund.id}`,
        requestHash,
        createdBy: principal.userId,
      });
    await refreshStatus(tx, payment.checkoutId);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.refund_requested",
      entity: "checkout_refund",
      entityId: refund.id,
      metadata: { status: refund.status, amountCents: refund.amountCents, paymentId },
    });
    return input.review ? refundView(refund, payment.method === "chain") : refund;
  });
}
async function cashView(tx: Connection, row: typeof cashSession.$inferSelect) {
  const [owner] = row.staffId
    ? await tx
        .select({ name: staffProfile.displayName })
        .from(staffProfile)
        .where(eq(staffProfile.id, row.staffId))
    : [];
  const movements = await tx
    .select()
    .from(cashMovement)
    .where(eq(cashMovement.sessionId, row.id))
    .orderBy(cashMovement.createdAt, cashMovement.id);
  const people = [row.openedBy, row.closedBy].filter((id): id is string => Boolean(id));
  const names = new Map(
    people.length
      ? (
          await tx
            .select({ id: user.id, name: user.name })
            .from(user)
            .where(inArray(user.id, people))
        ).map((person) => [person.id, person.name])
      : [],
  );
  const expectedCents =
    row.expectedCents ?? row.openingCents + movements.reduce((a, b) => a + b.amountCents, 0);
  return {
    ...row,
    staffName: owner?.name ?? null,
    openedByName: (row.openedBy && names.get(row.openedBy)) || null,
    closedByName: (row.closedBy && names.get(row.closedBy)) || null,
    expectedCents,
    differenceCents: row.countedCents === null ? null : row.countedCents - expectedCents,
    movements,
  };
}
export async function currentCashSession(db: Database, principal: Principal) {
  requirePermission(principal, "manageCash");
  return db.transaction(
    async (tx) => {
      const open = await tx
        .select()
        .from(cashSession)
        .where(isNull(cashSession.closedAt))
        .orderBy(desc(cashSession.openedAt), desc(cashSession.id));
      const [row] = open.length
        ? [pickCashDrawer(open, principal)]
        : await tx.select().from(cashSession).orderBy(desc(cashSession.openedAt)).limit(1);
      return row ? cashView(tx, row) : null;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function drawerRules(tx: Connection) {
  const [row] = await tx
    .select({
      maxOpen: salonSettings.maxOpenCashDrawers,
      perStaff: salonSettings.cashDrawerPerStaff,
    })
    .from(salonSettings)
    .limit(1);
  return { maxOpen: row?.maxOpen ?? 1, perStaff: row?.perStaff ?? false };
}

/** Whether another drawer (optionally a professional's) can be opened now. */
async function assertDrawerAvailable(tx: Tx, staffId: string | null) {
  const rules = await drawerRules(tx);
  const open = await tx
    .select({ id: cashSession.id, staffId: cashSession.staffId })
    .from(cashSession)
    .where(isNull(cashSession.closedAt));
  if (open.length >= rules.maxOpen)
    throw new DomainError(
      "invalid_state",
      rules.maxOpen === 1
        ? "The cash register is already open"
        : "The maximum number of open cash drawers has been reached",
    );
  if (staffId && open.some((s) => s.staffId === staffId))
    throw new DomainError("invalid_state", "This professional already has an open cash drawer");
  return rules;
}

/** Open drawers, recently closed ones that can be reopened, and the salon's drawer rules. */
export async function listCashDrawers(db: Database, principal: Principal) {
  requirePermission(principal, "manageCash");
  return db.transaction(
    async (tx) => {
      const rules = await drawerRules(tx);
      const open = await tx
        .select()
        .from(cashSession)
        .where(isNull(cashSession.closedAt))
        .orderBy(desc(cashSession.openedAt), desc(cashSession.id));
      const closed = await tx
        .select()
        .from(cashSession)
        .where(isNotNull(cashSession.closedAt))
        .orderBy(desc(cashSession.closedAt), desc(cashSession.id))
        .limit(10);
      return {
        sessions: await Promise.all(open.map((row) => cashView(tx, row))),
        closed: await Promise.all(closed.map((row) => cashView(tx, row))),
        ...rules,
        canReopen: permissionsFor(principal.role, principal.accessPreset ?? null).refunds,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Reopens a counted drawer so a missed movement can be recorded; it must be counted again.
 * Needs the refunds permission on top of cash, keeps the reason and audits the previous count.
 */
export async function reopenCashSession(
  db: Database,
  id: string,
  reason: string,
  principal: Principal,
) {
  requirePermission(principal, "manageCash");
  requirePermission(principal, "refunds");
  return db.transaction(async (tx) => {
    await lockCashRegister(tx);
    const [row] = await tx.select().from(cashSession).where(eq(cashSession.id, id)).for("update");
    if (!row) throw new DomainError("not_found", "Cash session not found");
    if (!row.closedAt) return cashView(tx, row);
    await assertDrawerAvailable(tx, row.staffId);
    const [reopened] = await tx
      .update(cashSession)
      .set({
        closedAt: null,
        closedBy: null,
        countedCents: null,
        expectedCents: null,
        reopenedAt: new Date(),
        reopenedBy: principal.userId,
        reopenCount: sql`${cashSession.reopenCount} + 1`,
      })
      .where(eq(cashSession.id, id))
      .returning();
    if (!reopened) throw new Error("Cash session update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cash_reopened",
      entity: "cash_session",
      entityId: id,
      metadata: {
        reason,
        closedAt: row.closedAt.toISOString(),
        countedCents: row.countedCents,
        expectedCents: row.expectedCents,
      },
    });
    return cashView(tx, reopened);
  });
}
export async function openCashSession(
  db: Database,
  openingCents: number,
  principal: Principal,
  id?: string,
  drawer: { name?: string | undefined; staffId?: string | undefined } = {},
) {
  requirePermission(principal, "manageCash");
  return db.transaction(async (tx) => {
    await lockCashRegister(tx);
    if (id) {
      const [previous] = await tx.select().from(cashSession).where(eq(cashSession.id, id));
      if (previous) {
        if (previous.openedBy !== principal.userId || previous.openingCents !== openingCents)
          throw new DomainError("invalid_state", "This opening request has already been used");
        return cashView(tx, previous);
      }
    }
    const { perStaff } = await drawerRules(tx);
    const staffId = perStaff ? (drawer.staffId ?? principal.staffId ?? null) : null;
    if (staffId) {
      const [owner] = await tx
        .select({ id: staffProfile.id })
        .from(staffProfile)
        .where(and(eq(staffProfile.id, staffId), eq(staffProfile.active, true)));
      if (!owner) throw new DomainError("not_found", "Professional not found");
    }
    await assertDrawerAvailable(tx, staffId);
    const [row] = await tx
      .insert(cashSession)
      .values({ id, openingCents, openedBy: principal.userId, name: drawer.name ?? null, staffId })
      .returning();
    if (!row) throw new Error("Cash session insert failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cash_opened",
      entity: "cash_session",
      entityId: row.id,
      metadata: { openingCents, name: row.name, staffId },
    });
    return cashView(tx, row);
  });
}
export async function closeCashSession(
  db: Database,
  id: string,
  countedCents: number,
  principal: Principal,
  reviewedExpectedCents?: number,
  reopenCount = 0,
) {
  requirePermission(principal, "manageCash");
  return db.transaction(async (tx) => {
    await lockCashRegister(tx);
    const [row] = await tx.select().from(cashSession).where(eq(cashSession.id, id)).for("update");
    if (!row) throw new DomainError("not_found", "Cash session not found");
    if (row.reopenCount !== reopenCount)
      throw new DomainError(
        "version_conflict",
        "Cash register reopened. Review the register again",
      );
    if (row.closedAt) {
      if (row.countedCents !== countedCents)
        throw new DomainError("invalid_state", "A closed cash count cannot be changed");
      return cashView(tx, row);
    }
    const view = await cashView(tx, row);
    if (reviewedExpectedCents !== undefined && view.expectedCents !== reviewedExpectedCents)
      throw new DomainError(
        "version_conflict",
        "Cash movements changed. Review the register again",
      );
    const [closed] = await tx
      .update(cashSession)
      .set({
        closedAt: new Date(),
        closedBy: principal.userId,
        countedCents,
        expectedCents: view.expectedCents,
      })
      .where(eq(cashSession.id, id))
      .returning();
    if (!closed) throw new Error("Cash session update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cash_closed",
      entity: "cash_session",
      entityId: id,
      metadata: { expectedCents: view.expectedCents, countedCents },
    });
    return cashView(tx, closed);
  });
}
export async function adjustCash(
  db: Database,
  input: {
    sessionId?: string;
    kind: "deposit" | "withdrawal";
    amountCents: number;
    reason: string;
    idempotencyKey: string;
  },
  principal: Principal,
) {
  requirePermission(principal, "manageCash");
  return db.transaction(async (tx) => {
    const session = await cashSessionForMovement(tx, input.sessionId, principal);
    const requestHash = idemHash(input);
    const [previous] = await tx
      .select()
      .from(cashMovement)
      .where(
        and(
          input.sessionId
            ? eq(cashMovement.sessionId, session.id)
            : inArray(cashMovement.kind, ["deposit", "withdrawal"]),
          eq(cashMovement.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (previous) {
      if (previous.sessionId !== session.id)
        throw new DomainError(
          "version_conflict",
          "Cash movement already recorded in another drawer",
        );
      checkReplay(previous, requestHash);
      return cashView(tx, session);
    }
    if (session.closedAt)
      throw new DomainError("invalid_state", "The reviewed cash register has already closed");
    const expected = (await cashView(tx, session)).expectedCents;
    const next = expected + (input.kind === "withdrawal" ? -input.amountCents : input.amountCents);
    if (next < 0 || next > 999999999)
      throw new DomainError(
        "invalid_state",
        "Cash movement exceeds the available register balance or limit",
      );
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.cash_adjusted",
      entity: "cash_session",
      entityId: session.id,
      metadata: { kind: input.kind, amountCents: input.amountCents },
    });
    await tx.insert(cashMovement).values({
      sessionId: session.id,
      amountCents: input.amountCents * (input.kind === "withdrawal" ? -1 : 1),
      kind: input.kind,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      createdBy: principal.userId,
    });
    return cashView(tx, session);
  });
}

async function lockAuthorizedRefund(tx: Tx, id: string, principal: Principal) {
  const [initial] = await tx
    .select({ paymentId: checkoutRefund.paymentId })
    .from(checkoutRefund)
    .where(eq(checkoutRefund.id, id));
  if (!initial) throw new DomainError("not_found", "Refund not found");
  const [payment] = await tx
    .select()
    .from(checkoutPayment)
    .where(eq(checkoutPayment.id, initial.paymentId));
  if (!payment) throw new DomainError("not_found", "Payment not found");
  await saleRow(tx, payment.checkoutId, principal, true);
  const [refund] = await tx
    .select()
    .from(checkoutRefund)
    .where(eq(checkoutRefund.id, id))
    .for("update");
  if (!refund) throw new DomainError("not_found", "Refund not found");
  return { payment, refund };
}

export async function cancelRefund(db: Database, id: string, principal: Principal) {
  requireOperator(principal, true);
  return db.transaction(async (tx) => {
    const { payment, refund } = await lockAuthorizedRefund(tx, id, principal);
    if (refund.cancelledAt) return refundView(refund);
    if (refund.status !== "requested")
      throw new DomainError("invalid_state", "Only an unsent refund reservation can be cancelled");
    // Keep the existing released-state wire value for deployed clients. The timestamp
    // distinguishes operator cancellation from a failed bank operation.
    const [cancelled] = await tx
      .update(checkoutRefund)
      .set({ status: "failed", cancelledAt: new Date() })
      .where(eq(checkoutRefund.id, id))
      .returning();
    if (!cancelled) throw new Error("Refund cancellation failed");
    await refreshStatus(tx, payment.checkoutId);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.refund_cancelled",
      entity: "checkout_refund",
      entityId: id,
      metadata: { amountCents: refund.amountCents, paymentId: payment.id },
    });
    return refundView(cancelled);
  });
}

/** Reserve before contacting the bank; a crashed or ambiguous dispatch is never retried blindly. */
export async function executeRefund(
  db: Database,
  id: string,
  principal: Principal,
  gatewayFor: (provider: string) => PaymentGateway | null,
) {
  requireOperator(principal, true);
  const work = await db.transaction(async (tx) => {
    const { payment, refund } = await lockAuthorizedRefund(tx, id, principal);
    if (refund.cancelledAt) throw new DomainError("invalid_state", "The refund was cancelled");
    if (refund.status !== "requested") return { refund, payment, dispatch: false };
    if (!payment.bankOrder || !["succeeded", "reconciliation"].includes(payment.status))
      throw new DomainError("invalid_state", "Only bank captures can be dispatched for refund");
    if (payment.provider === "stripe" && !payment.providerReference)
      throw new DomainError(
        "invalid_state",
        "Wait for Stripe to confirm the payment intent before refunding",
      );
    // The refund goes back through the provider that captured the money.
    if (!gatewayFor(payment.provider ?? "redsys"))
      throw new DomainError("payment_unavailable", "Online refunds are not configured");
    const [dispatched] = await tx
      .update(checkoutRefund)
      .set({ status: "dispatched" })
      .where(eq(checkoutRefund.id, id))
      .returning();
    if (!dispatched) throw new Error("Refund dispatch update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.refund_dispatched",
      entity: "checkout_refund",
      entityId: id,
      metadata: { amountCents: refund.amountCents },
    });
    return { refund: dispatched, payment, dispatch: true };
  });
  if (!work.dispatch) return work.refund;
  let status: "succeeded" | "failed" | "reconciliation" = "reconciliation";
  try {
    const gateway = gatewayFor(work.payment.provider ?? "redsys");
    if (!gateway) throw new Error("Provider removed after reservation");
    const result = await gateway.refund({
      order: work.payment.bankOrder ?? "",
      amountCents: work.refund.amountCents,
      currency: work.payment.currency,
      refundId: id,
      providerReference: work.payment.providerReference,
      authorizationCode: work.payment.authorizationCode,
    });
    status = result.success ? "succeeded" : "failed";
  } catch {
    /* A lost bank response must stay reserved until reconciled. */
  }
  return db.transaction(async (tx) => {
    await lockReceipt(tx, work.payment.checkoutId);
    const [row] = await tx
      .select()
      .from(checkoutRefund)
      .where(eq(checkoutRefund.id, id))
      .for("update");
    if (!row) throw new DomainError("not_found", "Refund not found");
    if (row.status !== "dispatched") return row;
    const [updated] = await tx
      .update(checkoutRefund)
      .set({ status })
      .where(eq(checkoutRefund.id, id))
      .returning();
    await refreshStatus(tx, work.payment.checkoutId);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.refund_result",
      entity: "checkout_refund",
      entityId: id,
      metadata: { status },
    });
    return updated;
  });
}
export async function reconcileRefund(
  db: Database,
  id: string,
  input: { outcome: "succeeded" | "failed"; reference: string },
  principal: Principal,
) {
  requireOperator(principal, true);
  return db.transaction(async (tx) => {
    const { payment, refund } = await lockAuthorizedRefund(tx, id, principal);
    const reconcileAfter = bankRefundReconcileAfter(refund);
    if (!reconcileAfter || payment.method === "chain")
      throw new DomainError("invalid_state", "Only ambiguous bank refunds can be reconciled");
    if (Date.now() < reconcileAfter.getTime())
      throw new DomainError("invalid_state", "The bank refund is still in flight");
    const [updated] = await tx
      .update(checkoutRefund)
      .set({ status: input.outcome })
      .where(eq(checkoutRefund.id, id))
      .returning();
    await refreshStatus(tx, payment.checkoutId);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.refund_reconciled",
      entity: "checkout_refund",
      entityId: id,
      metadata: { outcome: input.outcome, reference: input.reference },
    });
    return updated;
  });
}

/** Resolve a pending hosted attempt with a verified bank-portal reference. */
export async function reconcilePayment(
  db: Database,
  id: string,
  input: { outcome: "succeeded" | "failed"; reference: string },
  principal: Principal,
  now = new Date(),
) {
  requireOperator(principal, true);
  return db.transaction(async (tx) => {
    const [initial] = await tx.select().from(checkoutPayment).where(eq(checkoutPayment.id, id));
    if (!initial) throw new DomainError("not_found", "Payment not found");
    const sale = await saleRow(tx, initial.checkoutId, principal, true);
    const [payment] = await tx
      .select()
      .from(checkoutPayment)
      .where(eq(checkoutPayment.id, id))
      .for("update");
    if (!payment) throw new DomainError("not_found", "Payment not found");
    const reconcileAfter = bankPaymentReconcileAfter(payment);
    if (!reconcileAfter || Date.now() < reconcileAfter.getTime())
      throw new DomainError(
        "invalid_state",
        "Only a pending bank payment outside its initial processing window can be reconciled",
      );
    const closedProtection = await closeExpiredProtection(tx, sale, now);
    const view = await snapshot(tx, sale);
    const status =
      input.outcome === "failed"
        ? "failed"
        : closedProtection || sale.status === "void" || payment.amountCents > view.balanceCents
          ? "reconciliation"
          : "succeeded";
    const [updated] = await tx
      .update(checkoutPayment)
      .set({ status })
      .where(eq(checkoutPayment.id, id))
      .returning();
    await refreshStatus(tx, sale.id, now);
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commerce.payment_reconciled",
      entity: "checkout_payment",
      entityId: id,
      metadata: { outcome: input.outcome, reference: input.reference },
    });
    return updated;
  });
}
