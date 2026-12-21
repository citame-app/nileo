import { createHash } from "node:crypto";
import {
  type ChainPayment,
  type ChainPaymentInput,
  type ChainQuery,
  type ChainRedemption,
  type ChainRedemptionRequest,
  type ChainSettlement,
  chainRedemptionSchema,
  chainReversalSchema,
} from "@sob/contracts";
import {
  chainCentre,
  chainPayment,
  chainRedemption,
  checkoutRefund,
  type Database,
  giftCard,
  giftCardMovement,
  loyaltyLot,
  loyaltyMovement,
  passContract,
  passPeriod,
  passUnit,
} from "@sob/db";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requireRole } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import {
  getCheckout,
  lockReceipt,
  refreshStatus,
  saleRow,
  startPaymentInTransaction,
} from "../commerce/service";
import { giftCodeHash } from "../gift-cards/code";
import { reportDateScope } from "../reports/service";
import {
  availableRewardLots,
  getLoyaltyPolicy,
  lockRewardClient,
  rewardBalance,
} from "../rewards/accounts";
import { getSalonSettings } from "../settings/service";
import { type ChainDeps, callLinked } from "./remote";

/**
 * Gift cards, passes and points spent in another centre of the chain. The centre taking the
 * payment asks the issuing centre to take the value from the balance, then records a "chain"
 * payment for what it took. Each side keeps its own ledger, which the settlement report reads:
 * the issuing centre owes the other one what was spent there.
 */
const RETRY_MS = 60_000;
const SLOW_RETRY_MS = 60 * 60_000;
const STUCK_MS = 2 * 60_000;
const MAX_FAST_ATTEMPTS = 60;

type RedemptionRow = typeof chainRedemption.$inferSelect;
type PaymentRow = typeof chainPayment.$inferSelect;

const lockKey = (tx: Tx, key: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);

const result = (row: RedemptionRow): ChainRedemption => ({
  id: row.id,
  valueCents: row.valueCents,
  label: row.label,
});

/* Issuing centre ----------------------------------------------------------------------------- */

/** Takes a balance of this centre for a payment in another one. A retried id is a no-op. */
export async function redeemHere(
  db: Database,
  input: ChainRedemptionRequest,
  keyId: string,
  now: Date,
): Promise<ChainRedemption> {
  return db.transaction(async (tx) => {
    await lockKey(tx, `chain-redemption:${input.id}`);
    const [previous] = await tx
      .select()
      .from(chainRedemption)
      .where(eq(chainRedemption.id, input.id));
    if (previous) {
      if (previous.status !== "redeemed" || previous.kind !== input.kind)
        throw new DomainError("invalid_state", "This redemption was cancelled");
      return result(previous);
    }
    const base = {
      id: input.id,
      apiKeyId: keyId,
      centreName: input.from.name,
      centreUrl: input.from.url,
      kind: input.kind,
      status: "redeemed" as const,
      createdAt: now,
    };
    let row: typeof chainRedemption.$inferInsert;
    if (input.kind === "gift_card") {
      const [card] = await tx
        .select()
        .from(giftCard)
        .where(eq(giftCard.codeHash, giftCodeHash(input.code)))
        .for("update");
      const usable = card?.status === "active" && !(card.expiresAt && card.expiresAt <= now);
      if (!card || !usable) throw new DomainError("not_found", "Gift card is invalid or expired");
      if (card.eligibleServices.length)
        throw new DomainError("invalid_state", "This gift card is only for some services here");
      const value = Math.min(card.balanceCents - card.reservedCents, input.amountCents);
      if (value <= 0) throw new DomainError("invalid_state", "The gift card has no value left");
      await tx
        .update(giftCard)
        .set({ balanceCents: card.balanceCents - value, version: card.version + 1 })
        .where(eq(giftCard.id, card.id));
      await tx.insert(giftCardMovement).values({
        giftCardId: card.id,
        amountCents: -value,
        kind: "redemption",
        eventKey: `chain-${input.id}`,
      });
      row = { ...base, giftCardId: card.id, valueCents: value, label: card.codeLast4 };
    } else if (input.kind === "pass") {
      const root = await lockRewardClient(tx, input.clientRef);
      const [period] = await tx
        .select({ id: passPeriod.id, endsAt: passPeriod.endsAt, name: passContract.name })
        .from(passPeriod)
        .innerJoin(passContract, eq(passContract.id, passPeriod.contractId))
        .where(
          and(
            eq(passPeriod.id, input.passRef),
            eq(passPeriod.status, "active"),
            eq(passContract.status, "active"),
            sql`${passContract.clientId} in (select client_identity_ids(${root.id}::uuid))`,
          ),
        )
        .for("update");
      if (!period || (period.endsAt && period.endsAt <= now))
        throw new DomainError("not_found", "Pass not found or no longer active");
      const [unit] = await tx
        .select()
        .from(passUnit)
        .where(and(eq(passUnit.periodId, period.id), eq(passUnit.status, "available")))
        .orderBy(asc(passUnit.ordinal))
        .limit(1)
        .for("update");
      if (!unit) throw new DomainError("invalid_state", "The pass has no uses left");
      await tx.update(passUnit).set({ status: "used" }).where(eq(passUnit.id, unit.id));
      row = {
        ...base,
        passUnitId: unit.id,
        clientId: root.id,
        valueCents: Math.min(unit.allocatedCents, input.amountCents),
        label: period.name,
      };
    } else {
      const root = await lockRewardClient(tx, input.clientRef);
      const policy = await getLoyaltyPolicy(tx);
      if (!policy.enabled) throw new DomainError("invalid_state", "Loyalty is disabled");
      const balance = await rewardBalance(tx, root.id, now);
      const points = Math.min(
        balance.availablePoints,
        Math.floor(input.amountCents / policy.redeemValueCents),
      );
      if (points <= 0) throw new DomainError("invalid_state", "Not enough points");
      let needed = points;
      for (const lot of await availableRewardLots(tx, root.id, now)) {
        const n = Math.min(needed, lot.remainingPoints);
        await tx
          .update(loyaltyLot)
          .set({ remainingPoints: lot.remainingPoints - n, spentPoints: lot.spentPoints + n })
          .where(eq(loyaltyLot.id, lot.id));
        needed -= n;
        if (!needed) break;
      }
      if (needed) throw new DomainError("invalid_state", "Not enough points");
      await tx.insert(loyaltyMovement).values({
        clientId: root.id,
        kind: "chain_redemption",
        points: -points,
        reason: `Spent at ${input.from.name}`,
        eventKey: `chain-redeem:${input.id}`,
      });
      row = {
        ...base,
        clientId: root.id,
        points,
        valueCents: points * policy.redeemValueCents,
        label: String(points),
      };
    }
    const [saved] = await tx.insert(chainRedemption).values(row).returning();
    if (!saved) throw new Error("Chain redemption insert failed");
    await recordAudit(tx, {
      actorUserId: null,
      action: "chain.redeemed",
      entity: "chain_redemption",
      entityId: saved.id,
      metadata: { kind: saved.kind, valueCents: saved.valueCents, centre: saved.centreName },
    });
    return result(saved);
  });
}

/** Gives the balance back. An unknown id is remembered, so a late request for it is refused. */
export async function reverseHere(
  db: Database,
  id: string,
  from: { name: string; url: string },
  keyId: string,
  now: Date,
) {
  return db.transaction(async (tx) => {
    await lockKey(tx, `chain-redemption:${id}`);
    const [row] = await tx.select().from(chainRedemption).where(eq(chainRedemption.id, id));
    if (!row) {
      await tx.insert(chainRedemption).values({
        id,
        apiKeyId: keyId,
        centreName: from.name,
        centreUrl: from.url,
        status: "reversed",
        createdAt: now,
        reversedAt: now,
      });
      return { id, status: "reversed" as const };
    }
    if (row.status === "reversed") return { id, status: "reversed" as const };
    if (row.kind === "gift_card" && row.giftCardId) {
      const [card] = await tx
        .select()
        .from(giftCard)
        .where(eq(giftCard.id, row.giftCardId))
        .for("update");
      if (!card) throw new Error("Gift card vanished");
      await tx
        .update(giftCard)
        .set({
          balanceCents: Math.min(card.amountCents, card.balanceCents + row.valueCents),
          version: card.version + 1,
        })
        .where(eq(giftCard.id, card.id));
      await tx.insert(giftCardMovement).values({
        giftCardId: card.id,
        amountCents: row.valueCents,
        kind: "redemption_refund",
        eventKey: `chain-${id}-reversal`,
      });
    } else if (row.kind === "pass" && row.passUnitId) {
      await tx
        .update(passUnit)
        .set({ status: "available" })
        .where(and(eq(passUnit.id, row.passUnitId), eq(passUnit.status, "used")));
    } else if (row.kind === "points" && row.clientId && row.points) {
      const root = await lockRewardClient(tx, row.clientId, true);
      const policy = await getLoyaltyPolicy(tx);
      const [lot] = await tx
        .insert(loyaltyLot)
        .values({
          clientId: root.id,
          grantedPoints: row.points,
          remainingPoints: row.points,
          policyVersion: policy.version,
          expiresAt: policy.expiryDays
            ? new Date(now.getTime() + policy.expiryDays * 86_400_000)
            : null,
        })
        .returning();
      await tx.insert(loyaltyMovement).values({
        clientId: root.id,
        lotId: lot?.id,
        kind: "chain_reversal",
        points: row.points,
        reason: `Given back by ${row.centreName}`,
        eventKey: `chain-reverse:${id}`,
      });
    }
    await tx
      .update(chainRedemption)
      .set({ status: "reversed", reversedAt: now })
      .where(eq(chainRedemption.id, id));
    await recordAudit(tx, {
      actorUserId: null,
      action: "chain.redemption_reversed",
      entity: "chain_redemption",
      entityId: id,
      metadata: { kind: row.kind, valueCents: row.valueCents, centre: row.centreName },
    });
    return { id, status: "reversed" as const };
  });
}

/* Centre taking the payment ------------------------------------------------------------------ */

const paymentView = (row: PaymentRow): ChainPayment => ({
  id: row.id,
  centreId: row.centreId,
  centreName: row.centreName,
  checkoutId: row.checkoutId,
  paymentId: row.paymentId,
  kind: row.kind,
  label: row.label,
  requestedCents: row.requestedCents,
  valueCents: row.valueCents,
  status: row.status,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
});

/** The centres whose balances can be spent here; empty outside a chain. */
export async function listRedeemCentres(db: Database, principal: Principal) {
  if (principal.role === "client") throw new DomainError("forbidden", "Not allowed");
  const rows = await db
    .select({ id: chainCentre.id, name: chainCentre.name, scopes: chainCentre.scopes })
    .from(chainCentre)
    .orderBy(asc(chainCentre.name), asc(chainCentre.id));
  return {
    centres: rows
      .filter((row) => row.scopes.includes("chain:redeem"))
      .map(({ id, name }) => ({ id, name })),
  };
}

export async function listChainPayments(db: Database, principal: Principal, checkoutId: string) {
  await getCheckout(db, checkoutId, principal);
  const rows = await db
    .select()
    .from(chainPayment)
    .where(eq(chainPayment.checkoutId, checkoutId))
    .orderBy(desc(chainPayment.createdAt));
  return { payments: rows.map(paymentView) };
}

async function ownIdentity(deps: ChainDeps) {
  const settings = await getSalonSettings(deps.db);
  return {
    name: settings.name.slice(0, 120) || "Citame",
    url: deps.ownOrigin ?? "https://localhost",
  };
}

/** Error codes the web translates; "unreachable" means the outcome is unknown. */
function errorCode(found: { error: string; status?: number; code?: string }) {
  if (found.error === "rejected" || found.error === "not_shared") return "refused";
  if (found.error === "unreachable" || (found.error === "invalid" && !found.status))
    return "unreachable";
  if (found.status === 404 || found.code === "not_found") return "not_found";
  return "declined";
}

/** Spends a balance of another centre on this receipt. */
export async function payWithChain(
  deps: ChainDeps,
  principal: Principal,
  input: ChainPaymentInput,
): Promise<ChainPayment> {
  if (principal.role === "client") throw new DomainError("forbidden", "Not allowed");
  const { db } = deps;
  const now = deps.now();
  const { idempotencyKey, ...body } = input;
  const requestHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const [previous] = await db
    .select()
    .from(chainPayment)
    .where(
      and(
        eq(chainPayment.createdBy, principal.userId),
        eq(chainPayment.idempotencyKey, idempotencyKey),
      ),
    );
  if (previous) {
    if (previous.requestHash !== requestHash)
      throw new DomainError(
        "invalid_state",
        "Idempotency key already belongs to a different request",
      );
    return paymentView(previous);
  }
  const sale = await getCheckout(db, input.checkoutId, principal, now);
  if (sale.status !== "open" || input.amountCents > sale.balanceCents)
    throw new DomainError("invalid_state", "The amount is more than what is left to pay");
  if (sale.externalBalance)
    throw new DomainError("invalid_state", "Collect only the verified Booksy balance in money");
  if (input.kind === "gift_card" && sale.lines.some((line) => line.kind === "gift_card"))
    throw new DomainError("invalid_state", "A gift card cannot buy another gift card");
  const { centre, row } = await db.transaction(async (tx) => {
    const [centre] = await tx
      .select()
      .from(chainCentre)
      .where(eq(chainCentre.id, input.centreId))
      .for("share");
    if (!centre?.scopes.includes("chain:redeem"))
      throw new DomainError("not_found", "That centre does not take its balances here");
    const [row] = await tx
      .insert(chainPayment)
      .values({
        id: crypto.randomUUID(),
        centreId: centre.id,
        centreName: centre.name,
        checkoutId: input.checkoutId,
        kind: input.kind,
        requestedCents: input.amountCents,
        idempotencyKey,
        requestHash,
        createdBy: principal.userId,
        createdAt: now,
        lastAttemptAt: now,
        attempts: 1,
      })
      .onConflictDoNothing()
      .returning();
    return { centre, row };
  });
  if (!row) return payWithChain(deps, principal, input);
  const target =
    input.kind === "gift_card"
      ? { kind: input.kind, code: input.code }
      : input.kind === "pass"
        ? { kind: input.kind, clientRef: input.clientRef, passRef: input.passRef }
        : { kind: input.kind, clientRef: input.clientRef };
  const found = await callLinked(
    deps,
    centre,
    "chain:redeem",
    "redemptions",
    chainRedemptionSchema,
    {
      method: "POST",
      body: {
        ...target,
        id: row.id,
        amountCents: input.amountCents,
        from: await ownIdentity(deps),
      },
    },
  );
  const pending = and(eq(chainPayment.id, row.id), eq(chainPayment.status, "pending"));
  if ("error" in found) {
    const code = errorCode(found);
    const [failed] = await db
      .update(chainPayment)
      .set({ status: code === "unreachable" ? "reversing" : "failed", lastError: code })
      .where(pending)
      .returning();
    if (!failed) throw new DomainError("invalid_state", "The chain payment is no longer pending");
    return paymentView(failed);
  }
  const value = Math.min(found.data.valueCents, input.amountCents);
  try {
    const recorded = await db.transaction(async (tx) => {
      const locked = await saleRow(tx, input.checkoutId, principal, true);
      const started = await startPaymentInTransaction(
        tx,
        locked,
        { method: "chain", amountCents: value, idempotencyKey: `chain-${row.id}` },
        principal,
        { now },
      );
      const [updated] = await tx
        .update(chainPayment)
        .set({
          status: "redeemed",
          paymentId: started.payment.id,
          valueCents: value,
          label: found.data.label.slice(0, 120),
          lastError: null,
          redeemedAt: now,
        })
        .where(pending)
        .returning();
      if (!updated)
        throw new DomainError("invalid_state", "The chain payment is no longer pending");
      await recordAudit(tx, {
        actorUserId: principal.userId,
        action: "chain.payment_recorded",
        entity: "chain_payment",
        entityId: row.id,
        metadata: { centre: centre.name, kind: input.kind, valueCents: value },
      });
      return updated;
    });
    return paymentView(recorded);
  } catch (error) {
    // The other centre took the value but this receipt could not record it: give it back.
    const [reversing] = await db
      .update(chainPayment)
      .set({ status: "reversing", valueCents: value, lastError: "not_recorded" })
      .where(pending)
      .returning({ id: chainPayment.id });
    if (reversing) await reverseOne(deps, row.id).catch(() => undefined);
    throw error;
  }
}

async function reverseOne(deps: ChainDeps, id: string) {
  const { db } = deps;
  const now = deps.now();
  const [row] = await db
    .update(chainPayment)
    .set({ lastAttemptAt: now, attempts: sql`${chainPayment.attempts} + 1` })
    .where(and(eq(chainPayment.id, id), eq(chainPayment.status, "reversing")))
    .returning();
  if (!row) return false;
  const [centre] = row.centreId
    ? await db.select().from(chainCentre).where(eq(chainCentre.id, row.centreId))
    : [];
  if (!centre) {
    await db.update(chainPayment).set({ lastError: "left_chain" }).where(eq(chainPayment.id, id));
    return false;
  }
  const done = await callLinked(
    deps,
    centre,
    "chain:redeem",
    `redemptions/${id}/reverse`,
    chainReversalSchema,
    { method: "POST", body: { from: await ownIdentity(deps) } },
  );
  const reversing = and(eq(chainPayment.id, id), eq(chainPayment.status, "reversing"));
  if ("error" in done || done.data.id !== id) {
    await db
      .update(chainPayment)
      .set({ lastError: "error" in done ? errorCode(done) : "invalid" })
      .where(reversing);
    return false;
  }
  return db.transaction(async (tx) => {
    if (row.paymentId) await lockReceipt(tx, row.checkoutId);
    const [reversed] = await tx
      .update(chainPayment)
      .set({ status: "reversed", reversedAt: now, lastError: null })
      .where(reversing)
      .returning({ id: chainPayment.id });
    if (!reversed) return false;
    if (row.paymentId) {
      const [refund] = await tx
        .update(checkoutRefund)
        .set({ status: "succeeded" })
        .where(
          and(eq(checkoutRefund.paymentId, row.paymentId), eq(checkoutRefund.status, "dispatched")),
        )
        .returning({ id: checkoutRefund.id });
      if (refund) {
        await refreshStatus(tx, row.checkoutId, now);
        await recordAudit(tx, {
          actorUserId: null,
          action: "commerce.refund_result",
          entity: "checkout_refund",
          entityId: refund.id,
          metadata: { status: "succeeded", paymentId: row.paymentId, chainPaymentId: id },
        });
      }
    }
    return true;
  });
}

/**
 * Every minute: requests that never came back are given up and reversed, and reversals are
 * retried (every minute for an hour, then hourly) until the other centre confirms them.
 */
export async function settleChainPayments(deps: ChainDeps) {
  const now = deps.now().getTime();
  await deps.db
    .update(chainPayment)
    .set({ status: "reversing", lastError: "unreachable" })
    .where(
      and(
        eq(chainPayment.status, "pending"),
        lt(chainPayment.lastAttemptAt, new Date(now - STUCK_MS)),
      ),
    );
  const due = await deps.db
    .select({ id: chainPayment.id })
    .from(chainPayment)
    .where(
      and(
        eq(chainPayment.status, "reversing"),
        or(
          isNull(chainPayment.lastAttemptAt),
          and(
            lt(chainPayment.attempts, MAX_FAST_ATTEMPTS),
            lt(chainPayment.lastAttemptAt, new Date(now - RETRY_MS)),
          ),
          lt(chainPayment.lastAttemptAt, new Date(now - SLOW_RETRY_MS)),
        ),
      ),
    )
    .orderBy(asc(chainPayment.lastAttemptAt))
    .limit(20);
  let reversed = 0;
  for (const { id } of due) if (await reverseOne(deps, id)) reversed++;
  return reversed;
}

/* Settlement --------------------------------------------------------------------------------- */

export async function chainSettlement(
  db: Database,
  principal: Principal,
  query: ChainQuery,
): Promise<ChainSettlement> {
  requireRole(principal, "owner");
  const { timezone, fromAt, toAt } = await reportDateScope(db, query);
  const [owed, owing, centres, [stuck]] = await Promise.all([
    db
      .select({
        centreId: chainPayment.centreId,
        name: chainPayment.centreName,
        cents: sql<number>`coalesce(sum(${chainPayment.valueCents}), 0)::int`,
        n: sql<number>`count(*)::int`,
      })
      .from(chainPayment)
      .where(
        and(
          inArray(chainPayment.status, ["redeemed", "reversing"]),
          sql`${chainPayment.paymentId} is not null`,
          sql`${chainPayment.redeemedAt} >= ${fromAt}::timestamptz`,
          sql`${chainPayment.redeemedAt} < ${toAt}::timestamptz`,
        ),
      )
      .groupBy(chainPayment.centreId, chainPayment.centreName),
    db
      .select({
        url: chainRedemption.centreUrl,
        name: sql<string>`max(${chainRedemption.centreName})`,
        cents: sql<number>`coalesce(sum(${chainRedemption.valueCents}), 0)::int`,
        n: sql<number>`count(*)::int`,
      })
      .from(chainRedemption)
      .where(
        and(
          eq(chainRedemption.status, "redeemed"),
          sql`${chainRedemption.createdAt} >= ${fromAt}::timestamptz`,
          sql`${chainRedemption.createdAt} < ${toAt}::timestamptz`,
        ),
      )
      .groupBy(chainRedemption.centreUrl),
    db.select().from(chainCentre),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(chainPayment)
      .where(eq(chainPayment.status, "reversing")),
  ]);
  type Row = ChainSettlement["centres"][number];
  const rows = new Map<string, Row>();
  const entry = (key: string, centreId: string | null, name: string) => {
    let row = rows.get(key);
    if (!row) {
      row = {
        centreId,
        name,
        owedToUsCents: 0,
        owedToUsCount: 0,
        owedByUsCents: 0,
        owedByUsCount: 0,
        netCents: 0,
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const item of owed) {
    const row = entry(item.centreId ?? `name:${item.name}`, item.centreId, item.name);
    row.owedToUsCents += item.cents;
    row.owedToUsCount += item.n;
  }
  for (const item of owing) {
    const linked = centres.find((centre) => centre.url === item.url);
    const row = entry(
      linked?.id ?? `url:${item.url}`,
      linked?.id ?? null,
      linked?.name ?? item.name,
    );
    row.owedByUsCents += item.cents;
    row.owedByUsCount += item.n;
  }
  const list = [...rows.values()]
    .map((row) => ({ ...row, netCents: row.owedToUsCents - row.owedByUsCents }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const owedToUsCents = list.reduce((sum, row) => sum + row.owedToUsCents, 0);
  const owedByUsCents = list.reduce((sum, row) => sum + row.owedByUsCents, 0);
  return {
    from: query.from,
    to: query.to,
    timezone,
    centres: list,
    totals: { owedToUsCents, owedByUsCents, netCents: owedToUsCents - owedByUsCents },
    reversing: stuck?.n ?? 0,
  };
}
