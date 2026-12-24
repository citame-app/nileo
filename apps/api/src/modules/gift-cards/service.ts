import { createHash, randomBytes } from "node:crypto";
import {
  type GiftCard,
  type GiftEligibleCatalog,
  giftReplicaPageSize,
  permissionsFor,
} from "@sob/contracts";
import {
  checkoutLine,
  type Database,
  giftCard,
  giftCardMovement,
  service,
  syncChange,
} from "@sob/db";
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  max,
  or,
  sql,
} from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import { ownedClientIds, type Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { listServices } from "../services/service";
import { giftCode, giftCodeHash } from "./code";

type Connection = Database | Tx;
export async function giftEligibleCatalog(db: Connection): Promise<GiftEligibleCatalog> {
  const services = await listServices(db, true);
  return {
    services: services
      .filter(({ currency }) => currency === "EUR")
      .map(({ id, name }) => ({ id, name })),
  };
}

export function normalizedGiftServices(ids: string[] | undefined) {
  return [...new Set(ids?.map((id) => id.toLowerCase()))].sort();
}

export async function reviewGiftServices(tx: Tx, eligibleServiceIds: string[]) {
  if (!eligibleServiceIds.length) return [];
  const chosen = await tx
    .select({ id: service.id, name: service.name })
    .from(service)
    .where(
      and(
        inArray(service.id, eligibleServiceIds),
        eq(service.active, true),
        isNull(service.deletedAt),
      ),
    )
    .orderBy(asc(service.id))
    .for("share");
  const catalog = new Set((await giftEligibleCatalog(tx)).services.map(({ id }) => id));
  if (
    chosen.length !== eligibleServiceIds.length ||
    eligibleServiceIds.some((id) => !catalog.has(id))
  )
    throw new DomainError("validation_error", "Choose active services for the gift card");
  return chosen;
}

export function authorizeGiftAccess(principal: Principal) {
  if (principal.role !== "client") requirePermission(principal, "commerce");
}
/** The cache token describes precisely the visibility relevant to the gift register. */
export function giftReplicaScope(principal: Principal) {
  const permissions = permissionsFor(principal.role, principal.accessPreset);
  if (principal.role === "client" || !permissions.commerce) return undefined;
  const clientIds = permissions.allSales ? [] : [...ownedClientIds(principal)].sort();
  return createHash("sha256")
    .update(JSON.stringify([principal.userId, permissions.allSales, clientIds]))
    .digest("hex");
}
export function giftScope(principal: Principal) {
  authorizeGiftAccess(principal);
  return permissionsFor(principal.role, principal.accessPreset).allSales
    ? undefined
    : or(
        eq(giftCard.createdBy, principal.userId),
        principal.clientId ? inArray(giftCard.buyerClientId, ownedClientIds(principal)) : undefined,
      );
}
export async function visibleGift(db: Connection, id: string, principal: Principal, lock = false) {
  const query = db
    .select()
    .from(giftCard)
    .where(and(eq(giftCard.id, id), giftScope(principal)));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new DomainError("not_found", "Gift card not found");
  return row;
}
export async function giftView(
  db: Connection,
  row: typeof giftCard.$inferSelect,
): Promise<GiftCard> {
  const [line] = await db
    .select({ checkoutId: checkoutLine.checkoutId, priceCents: checkoutLine.unitAmountCents })
    .from(checkoutLine)
    .where(eq(checkoutLine.giftCardId, row.id));
  if (!line) throw new Error("Gift card is missing its purchase receipt");
  return toGiftCard(row, line.checkoutId, line.priceCents);
}

function toGiftCard(
  row: typeof giftCard.$inferSelect,
  checkoutId: string,
  priceCents: number,
): GiftCard {
  return {
    id: row.id,
    label: row.label,
    buyerClientId: row.buyerClientId,
    checkoutId,
    ...(row.recipientName
      ? {
          dedication: {
            recipientName: row.recipientName,
            ...(row.senderName ? { senderName: row.senderName } : {}),
            ...(row.giftMessage ? { message: row.giftMessage } : {}),
            ...(row.recipientEmail ? { recipientEmail: row.recipientEmail } : {}),
            ...(row.sendOn ? { sendOn: row.sendOn } : {}),
          },
        }
      : {}),
    ...(row.recipientNotifiedAt
      ? { recipientNotifiedAt: row.recipientNotifiedAt.toISOString() }
      : {}),
    ...(row.offerId ? { offerId: row.offerId } : {}),
    ...(row.offerTheme ? { offerTheme: row.offerTheme } : {}),
    ...(row.offerValidityDays ? { offerValidityDays: row.offerValidityDays } : {}),
    amountCents: row.amountCents,
    purchasePriceCents: priceCents,
    ...(row.eligibleServices.length ? { eligibleServices: row.eligibleServices } : {}),
    balanceCents: row.balanceCents,
    reservedCents: row.reservedCents,
    availableCents: row.balanceCents - row.reservedCents,
    currency: "EUR",
    status:
      row.status === "active" && row.expiresAt && row.expiresAt.getTime() <= Date.now()
        ? "expired"
        : row.status,
    codeLast4: row.codeLast4,
    codeRevision: createHash("sha256").update(row.codeNonce).digest("hex"),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
  };
}
export async function getGift(db: Database, id: string, principal: Principal) {
  return db.transaction(async (tx) => giftView(tx, await visibleGift(tx, id, principal)), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}
export async function listGifts(
  db: Database,
  principal: Principal,
  page = 1,
  search = "",
  status?: GiftCard["status"],
  pendingOffer = false,
  clientId?: string,
) {
  const escaped = search.replace(/[\\%_]/g, "\\$&");
  const where = and(
    giftScope(principal),
    pendingOffer ? and(isNotNull(giftCard.offerId), eq(giftCard.status, "pending")) : undefined,
    status
      ? sql`(case when ${giftCard.status}='active' and ${giftCard.expiresAt}<=now() then 'expired'::text else ${giftCard.status}::text end)=${status}`
      : undefined,
    search
      ? or(ilike(giftCard.label, `%${escaped}%`), eq(giftCard.codeLast4, search.toUpperCase()))
      : undefined,
    clientId ? clientGiftCondition(clientId.toLowerCase()) : undefined,
  );
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(giftCard).where(where);
      const rows = await tx
        .select()
        .from(giftCard)
        .where(where)
        .orderBy(desc(giftCard.createdAt), asc(giftCard.id))
        .limit(20)
        .offset((page - 1) * 20);
      const cards: GiftCard[] = [];
      for (const row of rows) cards.push(await giftView(tx, row));
      return { cards, pagination: { page, pageSize: 20, total: total?.n ?? 0 } };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
/**
 * Cards of a client's profile: bought by them, sent to their email (a gift they received) or
 * spent on one of their receipts (a card someone else gave them).
 */
export function clientGiftCondition(clientId: string) {
  return or(
    eq(giftCard.buyerClientId, clientId),
    sql`exists (select 1 from ${giftCardMovement} m join checkout c on c.id = m.checkout_id where m.gift_card_id = ${giftCard.id} and m.kind = 'redemption' and c.client_id = ${clientId}::uuid)`,
    sql`(${giftCard.recipientEmail} is not null and lower(${giftCard.recipientEmail}) = (select lower(cp.email) from client_profile cp where cp.id = ${clientId}::uuid and cp.email is not null))`,
  );
}
export async function giftReplicaPage(db: Database, principal: Principal, page: number) {
  const scope = giftReplicaScope(principal);
  if (!scope) throw new DomainError("forbidden", "Gift register access is required");
  const pageSize = giftReplicaPageSize;
  return db.transaction(
    async (tx) => {
      const [snapshot] = await tx
        .select({ revision: max(syncChange.seq) })
        .from(syncChange)
        .where(and(eq(syncChange.entity, "live_view"), eq(syncChange.rowId, "commerce")));
      const [head] = await tx.select({ seq: max(syncChange.seq) }).from(syncChange);
      const rows = await tx
        .select({
          card: giftCard,
          checkoutId: checkoutLine.checkoutId,
          priceCents: checkoutLine.unitAmountCents,
        })
        .from(giftCard)
        .innerJoin(checkoutLine, eq(checkoutLine.giftCardId, giftCard.id))
        .where(giftScope(principal))
        .orderBy(desc(giftCard.createdAt), asc(giftCard.id))
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      return {
        scope,
        revision: Number(snapshot?.revision ?? 0),
        through: Number(head?.seq ?? 0),
        rows: rows.slice(0, pageSize).map(({ card, checkoutId, priceCents }) => {
          const { buyerClientId: _, ...saved } = toGiftCard(card, checkoutId, priceCents);
          return saved;
        }),
        hasMore: rows.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function revealGift(db: Database, id: string, principal: Principal, secret: string) {
  return db.transaction(
    async (tx) => {
      const row = await visibleGift(tx, id, principal);
      if (row.status !== "active")
        throw new DomainError("invalid_state", "Only paid gift cards have a redeemable code");
      const code = giftCode(secret, row.id, row.codeNonce);
      if (giftCodeHash(code) !== row.codeHash)
        throw new DomainError(
          "invalid_state",
          "Gift code must be reissued after a server key change",
        );
      return { code, card: await giftView(tx, row) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function checkGift(db: Database, code: string, principal: Principal) {
  authorizeGiftAccess(principal);
  const [row] = await db
    .select()
    .from(giftCard)
    .where(eq(giftCard.codeHash, giftCodeHash(code)));
  if (!row) throw new DomainError("not_found", "Gift card not found");
  return {
    ...(row.eligibleServices.length ? { eligibleServices: row.eligibleServices } : {}),
    balanceCents: row.balanceCents,
    reservedCents: row.reservedCents,
    availableCents: row.balanceCents - row.reservedCents,
    currency: "EUR" as const,
    status:
      row.status === "active" && row.expiresAt && row.expiresAt.getTime() <= Date.now()
        ? ("expired" as const)
        : row.status,
    codeLast4: row.codeLast4,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}
export async function changeGiftExpiry(
  db: Database,
  id: string,
  input: { expiresAt: string | null; reason: string; version: number },
  principal: Principal,
) {
  requirePermission(principal, "refunds");
  return db.transaction(async (tx) => {
    const row = await visibleGift(tx, id, principal, true);
    if (row.version !== input.version)
      throw new DomainError("version_conflict", "Gift card changed; reload before editing");
    const [updated] = await tx
      .update(giftCard)
      .set({
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        version: row.version + 1,
      })
      .where(eq(giftCard.id, id))
      .returning();
    if (!updated) throw new Error("Gift expiry update failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "gift_card.expiry_changed",
      entity: "gift_card",
      entityId: id,
      metadata: { expiresAt: input.expiresAt, reason: input.reason },
    });
    return giftView(tx, updated);
  });
}
export async function reissueGift(
  db: Database,
  id: string,
  input: { reason: string; version: number },
  principal: Principal,
  secret: string,
) {
  requirePermission(principal, "refunds");
  return db.transaction(async (tx) => {
    const row = await visibleGift(tx, id, principal, true);
    if (row.status !== "active" || row.version !== input.version)
      throw new DomainError(
        "version_conflict",
        "Gift card changed or is not active; reload before reissuing",
      );
    const nonce = randomBytes(16).toString("hex");
    const code = giftCode(secret, id, nonce);
    const [updated] = await tx
      .update(giftCard)
      .set({
        codeNonce: nonce,
        codeHash: giftCodeHash(code),
        codeLast4: code.slice(-4),
        version: row.version + 1,
      })
      .where(eq(giftCard.id, id))
      .returning();
    if (!updated) throw new Error("Gift code reissue failed");
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "gift_card.code_reissued",
      entity: "gift_card",
      entityId: id,
      metadata: { reason: input.reason },
    });
    return giftView(tx, updated);
  });
}
export async function giftHistory(db: Database, id: string, principal: Principal, page = 1) {
  return db.transaction(
    async (tx) => {
      await visibleGift(tx, id, principal);
      const [total] = await tx
        .select({ n: count() })
        .from(giftCardMovement)
        .where(eq(giftCardMovement.giftCardId, id));
      const rows = await tx
        .select()
        .from(giftCardMovement)
        .where(eq(giftCardMovement.giftCardId, id))
        .orderBy(desc(giftCardMovement.createdAt), desc(giftCardMovement.id))
        .limit(20)
        .offset((page - 1) * 20);
      return {
        movements: rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          amountCents: row.amountCents,
          createdAt: row.createdAt.toISOString(),
        })),
        pagination: { page, pageSize: 20, total: total?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
