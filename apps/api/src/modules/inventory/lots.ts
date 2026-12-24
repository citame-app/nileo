import {
  permissionsFor,
  type StockLotDiscard,
  type StockLotInput,
  type StockLotList,
  type StockLotQuery,
} from "@sob/contracts";
import { type Database, retailProduct, salonSettings, stockLot, stockMovement } from "@sob/db";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { productRow, productView, requireCurrentInventoryWriter } from "./service";

/** Lots expiring within this many days are listed as expiring and emailed about once. */
export const EXPIRY_WARNING_DAYS = 30;
const LISTED = 200;

export async function recordLot(
  tx: Tx,
  input: {
    productId: string;
    lot: StockLotInput;
    quantity: number;
    movementId: string;
    receiptId: string | null;
  },
) {
  await tx.insert(stockLot).values({
    productId: input.productId,
    code: input.lot.code,
    expiresOn: input.lot.expiresOn,
    receivedQuantity: input.quantity,
    quantity: input.quantity,
    movementId: input.movementId,
    receiptId: input.receiptId,
  });
}

/** The salon's current date, which decides whether a lot has expired. */
export const salonToday = (now: Date) => sql<string>`(${now.toISOString()}::timestamptz at time zone
  coalesce((select ${salonSettings.timezone} from ${salonSettings} limit 1), 'Europe/Madrid'))::date::text`;

export async function listLots(
  db: Database,
  query: StockLotQuery,
  principal: Principal,
  now = new Date(),
): Promise<StockLotList> {
  requirePermission(principal, "readInventory");
  const [{ today } = { today: "" }] = await db.execute<{ today: string }>(
    sql`select ${salonToday(now)} as today`,
  );
  const rows = await db
    .select({ lot: stockLot, productName: retailProduct.name, unitLabel: retailProduct.unitLabel })
    .from(stockLot)
    .innerJoin(retailProduct, eq(retailProduct.id, stockLot.productId))
    .where(
      and(
        gt(stockLot.quantity, 0),
        query.productId ? eq(stockLot.productId, query.productId.toLowerCase()) : undefined,
        query.expiring
          ? sql`${stockLot.expiresOn} <= ${today}::date + ${EXPIRY_WARNING_DAYS}`
          : undefined,
      ),
    )
    .orderBy(sql`${stockLot.expiresOn} asc nulls last`, asc(stockLot.createdAt), asc(stockLot.id))
    .limit(LISTED);
  return {
    lots: rows.map(({ lot, productName, unitLabel }) => ({
      id: lot.id,
      productId: lot.productId,
      productName,
      unitLabel,
      code: lot.code,
      expiresOn: lot.expiresOn,
      receivedQuantity: lot.receivedQuantity,
      quantity: lot.quantity,
      receiptId: lot.receiptId,
      createdAt: lot.createdAt.toISOString(),
    })),
    today,
    warningDays: EXPIRY_WARNING_DAYS,
    canManage: permissionsFor(principal.role, principal.accessPreset).writeInventory,
  };
}

/**
 * Removes units of one lot from stock, typically because they expired. The drop comes from this
 * lot only, instead of the lot that expires first.
 */
export async function discardLot(
  db: Database,
  id: string,
  input: StockLotDiscard,
  principal: Principal,
) {
  requirePermission(principal, "writeInventory");
  return db.transaction(async (tx) => {
    const writer = await requireCurrentInventoryWriter(tx, principal.userId);
    const [found] = await tx
      .select({ productId: stockLot.productId })
      .from(stockLot)
      .where(eq(stockLot.id, id));
    if (!found) throw new DomainError("not_found", "Lot not found");
    // Product first, then lot: the same order the stock trigger uses.
    const product = await productRow(tx, found.productId, true);
    const [lot] = await tx.select().from(stockLot).where(eq(stockLot.id, id)).for("update");
    if (!lot) throw new DomainError("not_found", "Lot not found");
    const key = `lot-${input.idempotencyKey}`;
    const [previous] = await tx
      .select({ requestHash: stockMovement.requestHash })
      .from(stockMovement)
      .where(and(eq(stockMovement.productId, product.id), eq(stockMovement.idempotencyKey, key)));
    if (previous) {
      if (previous.requestHash !== `${id}:${input.quantity}`)
        throw new DomainError("invalid_state", "Idempotency key belongs to another write-off");
      return productView(product, writer);
    }
    const free = product.stockOnHand - product.stockAllocated - product.stockReserved;
    if (input.quantity > lot.quantity || input.quantity > free)
      throw new DomainError(
        "invalid_state",
        "This lot no longer holds that many units outside open sales and warehouses",
      );
    await tx.execute(sql`select set_config('sob.lot_taken', 'on', true)`);
    await tx
      .update(stockLot)
      .set({ quantity: lot.quantity - input.quantity })
      .where(eq(stockLot.id, id));
    const [updated] = await tx
      .update(retailProduct)
      .set({
        stockOnHand: product.stockOnHand - input.quantity,
        version: product.version + 1,
      })
      .where(eq(retailProduct.id, product.id))
      .returning();
    await tx.execute(sql`select set_config('sob.lot_taken', 'off', true)`);
    if (!updated) throw new Error("Lot write-off failed");
    await tx.insert(stockMovement).values({
      productId: product.id,
      quantityDelta: -input.quantity,
      kind: "consume",
      reason: input.reason,
      unitCostCents: product.costCents,
      idempotencyKey: key,
      requestHash: `${id}:${input.quantity}`,
      createdBy: writer.userId,
    });
    await recordAudit(tx, {
      actorUserId: writer.userId,
      action: "inventory.lot_discarded",
      entity: "stock_lot",
      entityId: id,
      metadata: { productId: product.id, quantity: input.quantity },
    });
    return productView(updated, writer);
  });
}
