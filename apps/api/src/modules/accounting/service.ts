import { createHash } from "node:crypto";
import type {
  CommissionDefaults,
  CommissionPayoutInput,
  CommissionPolicyInput,
  CommissionRates,
  SalesReportQuery,
} from "@sob/contracts";
import { permissionsFor } from "@sob/contracts";
import {
  cashSession,
  checkout,
  checkoutLine,
  commissionAccrual,
  commissionDefault,
  commissionPayout,
  commissionPolicy,
  type Database,
  passRedemption,
} from "@sob/db";
import { and, count, desc, eq, gte, lt, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { authorizeClientAccess, requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { clientRoot } from "../../client-identity";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { multiplyDivide, storedValuePaymentMethods } from "../commerce/money";
import { checkoutReportScope, recordedCheckoutMovements } from "../commerce/report-movements";
import { getSalonSettings } from "../settings/service";
import { requireStaff } from "../staff/admin";
import { reportPromotionCollections } from "./promotion-collections";
import { reportRevenueForecast } from "./revenue-forecast";
import { redeemedAtSettlement, settledSales } from "./settled-families";

type Connection = Database | Tx;
function ownStatement(principal: Principal, staffId: string) {
  requirePermission(principal, "commerce");
  if (
    !permissionsFor(principal.role, principal.accessPreset).financialReports &&
    principal.staffId !== staffId.toLowerCase()
  )
    throw new DomainError("forbidden", "Only your own commission statement is available");
}
const RATE_KEYS = [
  "serviceBasisPoints",
  "productBasisPoints",
  "giftCardBasisPoints",
  "packageBasisPoints",
  "membershipBasisPoints",
] as const;
type RateKey = (typeof RATE_KEYS)[number];
/** The rate column that pays each sale line kind; other kinds earn nothing. */
const LINE_RATE: Partial<Record<string, RateKey>> = {
  service: "serviceBasisPoints",
  product: "productBasisPoints",
  gift_card: "giftCardBasisPoints",
  package_purchase: "packageBasisPoints",
  membership_period: "membershipBasisPoints",
};
const ZERO_RATES: CommissionRates = {
  serviceBasisPoints: 0,
  productBasisPoints: 0,
  giftCardBasisPoints: 0,
  packageBasisPoints: 0,
  membershipBasisPoints: 0,
};
async function readDefaults(db: Connection, lock = false) {
  const query = db.select().from(commissionDefault).where(eq(commissionDefault.id, 1));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}
const ratesOf = (row: CommissionRates | null): CommissionRates =>
  row
    ? (Object.fromEntries(RATE_KEYS.map((key) => [key, row[key]])) as CommissionRates)
    : ZERO_RATES;
function effectiveRates(
  policy: Partial<Record<RateKey, number | null>> | null,
  defaults: CommissionRates,
): CommissionRates {
  return Object.fromEntries(
    RATE_KEYS.map((key) => [key, policy?.[key] ?? defaults[key]]),
  ) as CommissionRates;
}
export async function getCommissionDefaults(
  db: Database,
  principal: Principal,
): Promise<CommissionDefaults> {
  requirePermission(principal, "commerce");
  const row = await readDefaults(db);
  return { ...ratesOf(row), version: row?.version ?? null };
}
export async function setCommissionDefaults(
  db: Database,
  input: CommissionDefaults,
  principal: Principal,
): Promise<CommissionDefaults> {
  requirePermission(principal, "manageCommissions");
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('commission-defaults', 0))`);
    const row = await readDefaults(tx, true);
    if ((row?.version ?? null) !== input.version)
      throw new DomainError("version_conflict", "Team commissions changed; reload before editing");
    const values = { ...ratesOf(input), version: (row?.version ?? 0) + 1 };
    await tx
      .insert(commissionDefault)
      .values({ id: 1, ...values })
      .onConflictDoUpdate({ target: commissionDefault.id, set: values });
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commission.defaults_updated",
      entity: "commission_default",
      entityId: "1",
      metadata: values,
    });
    return values;
  });
}
function policyView(
  staffId: string,
  row: typeof commissionPolicy.$inferSelect | undefined,
  defaults: CommissionRates,
) {
  return {
    staffId,
    serviceBasisPoints: row?.serviceBasisPoints ?? null,
    productBasisPoints: row?.productBasisPoints ?? null,
    giftCardBasisPoints: row?.giftCardBasisPoints ?? null,
    packageBasisPoints: row?.packageBasisPoints ?? null,
    membershipBasisPoints: row?.membershipBasisPoints ?? null,
    effective: effectiveRates(row ?? null, defaults),
    version: row?.version ?? null,
  };
}
export async function getPolicy(db: Database, staffId: string, principal: Principal) {
  ownStatement(principal, staffId);
  await requireStaff(db, staffId);
  const [row] = await db
    .select()
    .from(commissionPolicy)
    .where(eq(commissionPolicy.staffId, staffId));
  return policyView(staffId, row, ratesOf(await readDefaults(db)));
}
export async function setPolicy(
  db: Database,
  staffId: string,
  input: CommissionPolicyInput,
  principal: Principal,
) {
  requirePermission(principal, "manageCommissions");
  await requireStaff(db, staffId);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`commission-policy:${staffId.toLowerCase()}`}, 0))`,
    );
    const [row] = await tx
      .select()
      .from(commissionPolicy)
      .where(eq(commissionPolicy.staffId, staffId))
      .for("update");
    if ((row?.version ?? null) !== input.version)
      throw new DomainError("version_conflict", "Commission policy changed; reload before editing");
    // Older clients send only service and product; the other kinds keep their saved override.
    const values = {
      serviceBasisPoints: input.serviceBasisPoints,
      productBasisPoints: input.productBasisPoints,
      giftCardBasisPoints:
        input.giftCardBasisPoints === undefined
          ? (row?.giftCardBasisPoints ?? null)
          : input.giftCardBasisPoints,
      packageBasisPoints:
        input.packageBasisPoints === undefined
          ? (row?.packageBasisPoints ?? null)
          : input.packageBasisPoints,
      membershipBasisPoints:
        input.membershipBasisPoints === undefined
          ? (row?.membershipBasisPoints ?? null)
          : input.membershipBasisPoints,
      version: (row?.version ?? 0) + 1,
    };
    const [saved] = row
      ? await tx
          .update(commissionPolicy)
          .set(values)
          .where(eq(commissionPolicy.staffId, staffId))
          .returning()
      : await tx
          .insert(commissionPolicy)
          .values({ ...values, staffId })
          .returning();
    if (!saved) throw new Error("Commission policy update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commission.policy_updated",
      entity: "staff_profile",
      entityId: staffId,
      metadata: values,
    });
    return policyView(staffId, saved, ratesOf(await readDefaults(tx)));
  });
}
/** Called once under the checkout row lock, in the settlement transaction. */
export async function accrueCommissions(tx: Tx, checkoutId: string) {
  const [sale] = await tx.select().from(checkout).where(eq(checkout.id, checkoutId));
  if (!sale || sale.fulfilledAt) return;
  const lines = await tx.select().from(checkoutLine).where(eq(checkoutLine.checkoutId, checkoutId));
  await accrueLines(tx, sale, lines);
}

/**
 * Each line earns for its own professional, or for the receipt's seller when it names none.
 * A professional's own rate wins; a missing one follows the team default. Without either a
 * policy or team defaults nobody earns, as before team defaults existed.
 */
export async function accrueLines(
  tx: Tx,
  sale: typeof checkout.$inferSelect,
  lines: (typeof checkoutLine.$inferSelect)[],
) {
  const policies = new Map<string, typeof commissionPolicy.$inferSelect | null>();
  let defaults: typeof commissionDefault.$inferSelect | null | undefined;
  for (const line of lines) {
    const rateKey = LINE_RATE[line.kind];
    if (!rateKey) continue;
    const staffId = line.staffId ?? sale.staffId;
    if (!staffId) continue;
    if (!policies.has(staffId)) {
      const [found] = await tx
        .select()
        .from(commissionPolicy)
        .where(eq(commissionPolicy.staffId, staffId))
        .for("share");
      policies.set(staffId, found ?? null);
    }
    if (defaults === undefined) {
      const [row] = await tx
        .select()
        .from(commissionDefault)
        .where(eq(commissionDefault.id, 1))
        .for("share");
      defaults = row ?? null;
    }
    const policy = policies.get(staffId) ?? null;
    if (!policy && !defaults) continue;
    const rateBasisPoints = effectiveRates(policy, ratesOf(defaults))[rateKey];
    const [redemption] = await tx
      .select()
      .from(passRedemption)
      .where(
        and(eq(passRedemption.checkoutLineId, line.id), sql`${passRedemption.refundedAt} is null`),
      );
    const basisCents = redemption
      ? redemption.allocatedCents - redemption.taxCents
      : line.quantity * line.unitAmountCents - line.discountCents - line.taxCents;
    const earnedCents = multiplyDivide(basisCents, rateBasisPoints, 10000);
    await tx.insert(commissionAccrual).values({
      staffId,
      checkoutId: sale.id,
      checkoutLineId: line.id,
      basisCents,
      rateBasisPoints,
      earnedCents,
    });
  }
}
const saleBasis = sql`(c.total_cents-(select coalesce(sum(pr.amount_cents),0) from pass_redemption pr where pr.checkout_id=c.id))`;
const retained = sql`((select coalesce(sum(p.amount_cents),0) from checkout_payment p where p.checkout_id=c.id and p.status in ('succeeded','reconciliation') and p.method not in ('package','membership')) -
 (select coalesce(sum(r.amount_cents),0) from checkout_refund r join checkout_payment p on p.id=r.payment_id where p.checkout_id=c.id and r.status='succeeded' and p.method not in ('package','membership')))`;
// Clamp before multiplication. Adding half the denominator rounds an exact
// half-cent up without converting the retained percentage to floating point.
const adjustedEarned = sql`case when exists(select 1 from pass_redemption pr where pr.checkout_line_id=a.checkout_line_id) then
 coalesce((select case when pr.refunded_at is null then a.earned_cents else 0 end from pass_redemption pr where pr.checkout_line_id=a.checkout_line_id order by pr.created_at desc, pr.id desc limit 1),0)::bigint
 else coalesce((a.earned_cents::bigint * least(${saleBasis}, greatest(0, ${retained})) + ${saleBasis} / 2)
 / nullif(${saleBasis},0),0)::bigint end`;
async function balances(db: Connection, staffId: string) {
  const [earned] = await db.execute<{ amount: string | number }>(
    sql`select coalesce(sum(${adjustedEarned}),0)::bigint as amount from commission_accrual a join checkout c on c.id = a.checkout_id where a.staff_id = ${staffId}::uuid`,
  );
  const [paid] = await db.execute<{ amount: string | number }>(
    sql`select coalesce(sum(amount_cents),0)::bigint as amount from commission_payout where staff_id = ${staffId}::uuid`,
  );
  const earnedCents = Number(earned?.amount ?? 0);
  const paidCents = Number(paid?.amount ?? 0);
  return { earnedCents, paidCents, outstandingCents: earnedCents - paidCents };
}
const payoutView = (row: typeof commissionPayout.$inferSelect) => ({
  id: row.id,
  staffId: row.staffId,
  amountCents: row.amountCents,
  reference: row.reference,
  createdAt: row.createdAt.toISOString(),
});
export async function commissionStatement(
  db: Database,
  staffId: string,
  principal: Principal,
  page = 1,
  payoutPage = 1,
) {
  ownStatement(principal, staffId);
  await requireStaff(db, staffId);
  return db.transaction(
    async (tx) => {
      const totals = await balances(tx, staffId);
      const [total] = await tx
        .select({ n: count() })
        .from(commissionAccrual)
        .where(eq(commissionAccrual.staffId, staffId));
      const [payoutTotal] = await tx
        .select({ n: count() })
        .from(commissionPayout)
        .where(eq(commissionPayout.staffId, staffId));
      const rows = await tx.execute<{
        id: string;
        checkout_id: string;
        description: string;
        kind: string;
        basis_cents: number;
        rate_basis_points: number;
        earned_cents: number;
        adjusted_cents: string | number;
        created_at: Date;
      }>(
        sql`select a.id, a.checkout_id, l.description, l.kind, a.basis_cents, a.rate_basis_points, a.earned_cents, ${adjustedEarned} as adjusted_cents, a.created_at from commission_accrual a join checkout c on c.id = a.checkout_id join checkout_line l on l.id = a.checkout_line_id where a.staff_id = ${staffId}::uuid order by a.created_at desc, a.id desc limit 20 offset ${(page - 1) * 20}`,
      );
      const payouts = await tx
        .select()
        .from(commissionPayout)
        .where(eq(commissionPayout.staffId, staffId))
        .orderBy(desc(commissionPayout.createdAt), desc(commissionPayout.id))
        .limit(20)
        .offset((payoutPage - 1) * 20);
      return {
        staffId,
        ...totals,
        accruals: rows.map((row) => ({
          id: row.id,
          checkoutId: row.checkout_id,
          description: row.description,
          kind: row.kind,
          basisCents: row.basis_cents,
          rateBasisPoints: row.rate_basis_points,
          originalCents: row.earned_cents,
          adjustedCents: Number(row.adjusted_cents),
          createdAt: new Date(row.created_at).toISOString(),
        })),
        payouts: payouts.map(payoutView),
        pagination: { page, pageSize: 20, total: total?.n ?? 0 },
        payoutPagination: { page: payoutPage, pageSize: 20, total: payoutTotal?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function findRecordedPayout(
  db: Database,
  staffId: string,
  payoutId: string,
  input: CommissionPayoutInput,
  principal: Principal,
) {
  requirePermission(principal, "manageCommissions");
  await requireStaff(db, staffId);
  const [row] = await db
    .select()
    .from(commissionPayout)
    .where(
      and(
        eq(commissionPayout.id, payoutId),
        eq(commissionPayout.staffId, staffId),
        eq(commissionPayout.amountCents, input.amountCents),
        eq(commissionPayout.reference, input.reference),
      ),
    )
    .limit(1);
  if (!row)
    throw new DomainError("not_found", "No recorded payout matches this reference and amount");
  return payoutView(row);
}

export async function recordPayout(
  db: Database,
  staffId: string,
  input: CommissionPayoutInput,
  principal: Principal,
  reviewed = false,
) {
  requirePermission(principal, "manageCommissions");
  await requireStaff(db, staffId);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`commission-payout:${staffId.toLowerCase()}`}, 0))`,
    );
    const requestHash = createHash("sha256")
      .update(JSON.stringify({ amountCents: input.amountCents, reference: input.reference }))
      .digest("hex");
    const [previous] = await tx
      .select()
      .from(commissionPayout)
      .where(
        and(
          eq(commissionPayout.staffId, staffId),
          eq(commissionPayout.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (previous) {
      if (previous.requestHash !== requestHash)
        throw new DomainError(
          reviewed ? "version_conflict" : "invalid_state",
          "Payout key belongs to another request",
        );
      return payoutView(previous);
    }
    if (reviewed) {
      const [existing] = await tx
        .select({ id: commissionPayout.id })
        .from(commissionPayout)
        .where(
          and(
            eq(commissionPayout.staffId, staffId),
            eq(commissionPayout.amountCents, input.amountCents),
            eq(commissionPayout.reference, input.reference),
          ),
        )
        .limit(1);
      if (existing)
        throw new DomainError(
          "version_conflict",
          "A payout with this amount and reference already exists. Review the ledger entry.",
        );
    }
    const totals = await balances(tx, staffId);
    if (input.amountCents > totals.outstandingCents)
      throw new DomainError("invalid_state", "Payout exceeds outstanding commission");
    const [row] = await tx
      .insert(commissionPayout)
      .values({ ...input, staffId, requestHash, createdBy: principal.userId })
      .returning();
    if (!row) throw new Error("Commission payout insert failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "commission.payout_recorded",
      entity: "commission_payout",
      entityId: row.id,
      metadata: { staffId, amountCents: row.amountCents, reference: row.reference },
    });
    return payoutView(row);
  });
}
export async function salesReport(db: Database, query: SalesReportQuery, principal: Principal) {
  requirePermission(principal, "financialReports");
  if (query.clientId) authorizeClientAccess(principal);
  const settings = await getSalonSettings(db);
  const timezone = settings.timezone;
  const fromAt = new Date(
    Temporal.PlainDate.from(query.from).toZonedDateTime(timezone).epochMilliseconds,
  );
  const toAt = new Date(
    Temporal.PlainDate.from(query.to).add({ days: 1 }).toZonedDateTime(timezone).epochMilliseconds,
  );
  return db.transaction(
    async (tx) => {
      const client = query.clientId ? await clientRoot(tx, query.clientId) : null;
      const scope = checkoutReportScope(query.staffId, client?.id);
      const movements = await tx.execute<{
        method: string;
        label: string | null;
        collected: string | number;
        refunded: string | number;
      }>(sql`
        select method::text, method_label as label,
          coalesce(sum(amount) filter (where not refund), 0)::bigint as collected,
          coalesce(sum(amount) filter (where refund), 0)::bigint as refunded
        from (${recordedCheckoutMovements(fromAt, toAt, scope)}) movements
        group by method::text, method_label
        order by method::text, method_label nulls first
      `);
      const sales = await settledSales(tx, fromAt, toAt, scope);
      const [costs] = await tx.execute<{ cost: string | number; unknown: number }>(
        sql`select coalesce(sum(l.quantity * l.unit_cost_cents::bigint),0)::bigint as cost, count(*) filter (where l.unit_cost_cents is null)::int as unknown from checkout_line l join checkout c on c.id = l.checkout_id where l.kind = 'product' and c.fulfilled_at >= ${fromAt} and c.fulfilled_at < ${toAt} ${scope}`,
      );
      const [giftIssued] = await tx.execute<{ amount: string | number }>(
        sql`select coalesce(sum(m.amount_cents),0)::bigint as amount from gift_card_movement m join checkout c on c.id = m.checkout_id where m.kind = 'activation' and m.created_at >= ${fromAt} and m.created_at < ${toAt} ${scope}`,
      );
      const [prepaid] = await tx.execute<{
        applied: string | number;
        returned: string | number;
      }>(sql`select
 coalesce(sum(pr.allocated_cents) filter (where c.fulfilled_at >= ${fromAt} and c.fulfilled_at < ${toAt} and ${redeemedAtSettlement}),0)::bigint as applied,
 coalesce(sum(pr.allocated_cents) filter (where pr.refunded_at > c.fulfilled_at and pr.refunded_at >= ${fromAt} and pr.refunded_at < ${toAt}),0)::bigint as returned
 from pass_redemption pr join checkout c on c.id=pr.checkout_id where true ${scope}`);
      const [fees] = await tx.execute<{ amount: string | number }>(
        sql`select coalesce(sum(l.unit_amount_cents),0)::bigint as amount from checkout_line l join checkout c on c.id=l.checkout_id join pass_period pp on pp.id=l.pass_period_id join pass_contract pc on pc.id=pp.contract_id where pc.included_uses=0 and c.fulfilled_at >= ${fromAt} and c.fulfilled_at < ${toAt} ${scope}`,
      );
      const [bookingFees] = await tx.execute<{ amount: string | number }>(
        sql`select coalesce(sum(m.amount_cents),0)::bigint as amount from booking_fee_movement m join checkout c on c.id=m.checkout_id where m.created_at >= ${fromAt} and m.created_at < ${toAt} ${scope}`,
      );
      const sessions =
        query.staffId || client
          ? []
          : await tx
              .select()
              .from(cashSession)
              .where(and(gte(cashSession.openedAt, fromAt), lt(cashSession.openedAt, toAt)))
              .orderBy(desc(cashSession.openedAt));
      const methods = movements.map(({ method, label, collected, refunded }) => ({
        method,
        ...(label ? { label } : {}),
        collectedCents: Number(collected),
        refundedCents: Number(refunded),
      }));
      const collectedCents = methods
        .filter((row) => !storedValuePaymentMethods.includes(row.method))
        .reduce((sum, row) => sum + row.collectedCents, 0);
      const refundedCents = methods
        .filter((row) => !storedValuePaymentMethods.includes(row.method))
        .reduce((sum, row) => sum + row.refundedCents, 0);
      return {
        from: query.from,
        to: query.to,
        timezone,
        ...(client ? { client: { id: client.id, name: client.name } } : {}),
        collectedCents,
        refundedCents,
        netCollectedCents: collectedCents - refundedCents,
        storedValueAppliedCents:
          methods.find((row) => row.method === "gift_card")?.collectedCents ?? 0,
        storedValueReturnedCents:
          methods.find((row) => row.method === "gift_card")?.refundedCents ?? 0,
        giftValueIssuedCents: Number(giftIssued?.amount ?? 0),
        prepaidAppliedCents: methods
          .filter((r) => r.method === "package" || r.method === "membership")
          .reduce((sum, r) => sum + r.collectedCents, 0),
        prepaidReturnedCents: methods
          .filter((r) => r.method === "package" || r.method === "membership")
          .reduce((sum, r) => sum + r.refundedCents, 0),
        prepaidAllocatedCents: Number(prepaid?.applied ?? 0),
        prepaidAllocationReturnedCents: Number(prepaid?.returned ?? 0),
        membershipAccessFeesCents: Number(fees?.amount ?? 0),
        bookingFeesCents: Number(bookingFees?.amount ?? 0),
        ...sales,
        ...(permissionsFor(principal.role, principal.accessPreset).readCosts
          ? { appointmentProfitability: true as const }
          : {}),
        promotionCollections: await reportPromotionCollections(tx, fromAt, toAt, scope),
        revenueForecast: await reportRevenueForecast(tx, {
          fromAt,
          toAt,
          timezone,
          staffId: query.staffId,
          clientId: client?.id,
        }),
        productCostCents: Number(costs?.cost ?? 0),
        unknownCostLines: costs?.unknown ?? 0,
        methods,
        cashSessions: sessions.map((row) => ({
          id: row.id,
          openedAt: row.openedAt.toISOString(),
          closedAt: row.closedAt?.toISOString() ?? null,
          openingCents: row.openingCents,
          expectedCents: row.expectedCents,
          countedCents: row.countedCents,
          differenceCents:
            row.countedCents !== null && row.expectedCents !== null
              ? row.countedCents - row.expectedCents
              : null,
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
