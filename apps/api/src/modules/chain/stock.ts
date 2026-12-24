import {
  type ChainArrival,
  type ChainArrivalInput,
  type ChainShipment,
  type ChainShipmentInput,
  type ChainShipmentList,
  chainArrivalDecisionSchema,
  chainArrivalSchema,
  permissionsFor,
} from "@sob/contracts";
import {
  type ChainShipmentLine,
  chainCentre,
  chainStockArrival,
  chainStockCancellation,
  chainStockShipment,
  type Database,
  retailProduct,
  stockMovement,
} from "@sob/db";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { requireCurrentInventoryWriter } from "../inventory/service";
import { getSalonSettings } from "../settings/service";
import { type ChainDeps, callLinked } from "./remote";

/**
 * Stock sent between the centres of a chain. Units leave the sending centre at once; the delivery
 * to the other centre is retried every minute until it goes through or fails for good. A failed or
 * undelivered shipment can be cancelled, which puts the units back.
 */
const RETRY_MS = 60_000;
const STUCK_MS = 2 * 60_000;
const MAX_ATTEMPTS = 60;
const MAX_STOCK = 999_999_999;

type ShipmentRow = typeof chainStockShipment.$inferSelect;

const view = (row: ShipmentRow): ChainShipment => ({
  id: row.id,
  centreId: row.centreId,
  centreName: row.centreName,
  status: row.status,
  lines: row.lines.map(({ productId, sku, name, quantity }) => ({
    productId,
    sku,
    name,
    quantity,
  })),
  note: row.note,
  attempts: row.attempts,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
  deliveredAt: row.deliveredAt?.toISOString() ?? null,
  cancelledAt: row.cancelledAt?.toISOString() ?? null,
});

/** Products locked in ID order, the order every multi-product inventory path uses. */
const lockProducts = (tx: Tx, ids: string[]) =>
  tx
    .select()
    .from(retailProduct)
    .where(inArray(retailProduct.id, ids))
    .orderBy(asc(retailProduct.id))
    .for("update");

async function changeStock(tx: Tx, changes: { productId: string; delta: number }[]) {
  for (const { productId, delta } of changes)
    await tx
      .update(retailProduct)
      .set({
        stockOnHand: sql`${retailProduct.stockOnHand} + ${delta}`,
        version: sql`${retailProduct.version} + 1`,
      })
      .where(eq(retailProduct.id, productId));
}

/* Sending centre ----------------------------------------------------------------------------- */

export async function listShipments(
  db: Database,
  principal: Principal,
): Promise<ChainShipmentList> {
  requirePermission(principal, "readInventory");
  const [rows, centres] = await Promise.all([
    db.select().from(chainStockShipment).orderBy(desc(chainStockShipment.createdAt)).limit(100),
    db
      .select({ id: chainCentre.id, name: chainCentre.name, scopes: chainCentre.scopes })
      .from(chainCentre)
      .orderBy(asc(chainCentre.name), asc(chainCentre.id)),
  ]);
  return {
    shipments: rows.map(view),
    centres: centres
      .filter((centre) => centre.scopes.includes("chain:stock"))
      .map(({ id, name }) => ({ id, name })),
    canManage: permissionsFor(principal.role, principal.accessPreset).writeInventory,
  };
}

/** Takes the units out of stock and records the shipment; the delivery follows right after. */
export async function sendShipment(
  deps: ChainDeps,
  principal: Principal,
  input: ChainShipmentInput,
) {
  requirePermission(principal, "writeInventory");
  const row = await deps.db.transaction(async (tx) => {
    const writer = await requireCurrentInventoryWriter(tx, principal.userId);
    const [replayed] = await tx
      .select()
      .from(chainStockShipment)
      .where(eq(chainStockShipment.id, input.idempotencyKey));
    if (replayed) {
      if (replayed.centreId !== input.centreId)
        throw new DomainError("invalid_state", "This shipment was already sent elsewhere");
      return replayed;
    }
    const [centre] = await tx
      .select()
      .from(chainCentre)
      .where(eq(chainCentre.id, input.centreId))
      .for("share");
    if (!centre?.scopes.includes("chain:stock"))
      throw new DomainError("forbidden", "That centre does not accept stock from this one");
    const ids = input.lines.map((line) => line.productId);
    const products = new Map((await lockProducts(tx, ids)).map((row) => [row.id, row]));
    const lines: ChainShipmentLine[] = input.lines.map((line) => {
      const product = products.get(line.productId);
      if (!product?.active) throw new DomainError("not_found", "Product not found");
      const free = product.stockOnHand - product.stockAllocated - product.stockReserved;
      if (line.quantity > free)
        throw new DomainError(
          "invalid_state",
          `Only ${Math.max(0, free)} free units of ${product.name}`,
        );
      return {
        productId: product.id,
        sku: product.sku,
        barcode: product.barcode,
        name: product.name,
        quantity: line.quantity,
        unitCostCents: product.costCents,
      };
    });
    const [shipment] = await tx
      .insert(chainStockShipment)
      .values({
        id: input.idempotencyKey,
        centreId: centre.id,
        centreName: centre.name,
        lines,
        note: input.note || null,
        createdBy: writer.userId,
      })
      .returning();
    if (!shipment) throw new Error("Shipment insert returned no row");
    await changeStock(
      tx,
      lines.map((line) => ({ productId: line.productId, delta: -line.quantity })),
    );
    await tx.insert(stockMovement).values(
      lines.map((line) => ({
        productId: line.productId,
        quantityDelta: -line.quantity,
        kind: "consume",
        reason: `Sent to ${centre.name}`,
        unitCostCents: line.unitCostCents,
        idempotencyKey: `chain-ship-${shipment.id}`,
        requestHash: shipment.id,
        createdBy: writer.userId,
      })),
    );
    await recordAudit(tx, {
      actorUserId: writer.userId,
      action: "chain.stock_sent",
      entity: "chain_stock_shipment",
      entityId: shipment.id,
      metadata: { centreId: centre.id, lines: lines.length },
    });
    return shipment;
  });
  return view((await deliverShipment(deps, row.id)) ?? row);
}

/** One delivery attempt. Concurrent attempts are kept out by claiming the row first. */
export async function deliverShipment(deps: ChainDeps, id: string) {
  const now = deps.now();
  const [claimed] = await deps.db
    .update(chainStockShipment)
    .set({
      status: "sending",
      lastAttemptAt: now,
      attempts: sql`${chainStockShipment.attempts} + 1`,
    })
    .where(and(eq(chainStockShipment.id, id), eq(chainStockShipment.status, "pending")))
    .returning();
  if (!claimed) return null;
  const finish = async (values: Partial<typeof chainStockShipment.$inferInsert>) => {
    const [row] = await deps.db
      .update(chainStockShipment)
      .set(values)
      .where(
        and(
          eq(chainStockShipment.id, id),
          eq(chainStockShipment.status, "sending"),
          eq(chainStockShipment.attempts, claimed.attempts),
        ),
      )
      .returning();
    return row ?? null;
  };
  const [centre] = claimed.centreId
    ? await deps.db.select().from(chainCentre).where(eq(chainCentre.id, claimed.centreId))
    : [];
  if (!centre) return finish({ status: "failed", lastError: "left_chain" });
  const { name } = await getSalonSettings(deps.db);
  const sent = await callLinked(deps, centre, "chain:stock", "stock-arrivals", chainArrivalSchema, {
    method: "POST",
    body: {
      shipmentId: claimed.id,
      from: name,
      lines: claimed.lines.map(({ sku, barcode, name, quantity, unitCostCents }) => ({
        sku,
        barcode,
        name,
        quantity,
        unitCostCents,
      })),
    },
  });
  if ("data" in sent) return finish({ status: "delivered", deliveredAt: now, lastError: null });
  if (sent.error === "unreachable" && claimed.attempts < MAX_ATTEMPTS)
    return finish({ status: "pending", lastError: "retrying" });
  const missing = sent.code === "not_found" ? sent.message?.split(": ")[1] : undefined;
  return finish({
    status: "failed",
    lastError: missing
      ? `unknown_products:${missing}`.slice(0, 300)
      : sent.error === "not_shared" || sent.error === "rejected"
        ? "refused"
        : sent.error === "unreachable"
          ? "unreachable"
          : "invalid",
  });
}

/** Runs every minute: resends pending shipments and frees ones stuck by a restart. */
export async function deliverDueShipments(deps: ChainDeps, batch = 10) {
  const now = deps.now().getTime();
  await deps.db
    .update(chainStockShipment)
    .set({ status: "pending" })
    .where(
      and(
        eq(chainStockShipment.status, "sending"),
        lt(chainStockShipment.lastAttemptAt, new Date(now - STUCK_MS)),
      ),
    );
  const due = await deps.db
    .select({ id: chainStockShipment.id })
    .from(chainStockShipment)
    .where(
      and(
        eq(chainStockShipment.status, "pending"),
        or(
          isNull(chainStockShipment.lastAttemptAt),
          lt(chainStockShipment.lastAttemptAt, new Date(now - RETRY_MS)),
        ),
      ),
    )
    .orderBy(asc(chainStockShipment.lastAttemptAt))
    .limit(batch);
  for (const { id } of due) await deliverShipment(deps, id);
  return due.length;
}

export async function cancelShipment(deps: ChainDeps, principal: Principal, id: string) {
  requirePermission(principal, "writeInventory");
  const [row] = await deps.db
    .select()
    .from(chainStockShipment)
    .where(eq(chainStockShipment.id, id));
  if (!row) throw new DomainError("not_found", "Shipment not found");
  if (row.status !== "pending" && row.status !== "failed")
    throw new DomainError("invalid_state", "Only an undelivered shipment can be cancelled");
  const [centre] = row.centreId
    ? await deps.db.select().from(chainCentre).where(eq(chainCentre.id, row.centreId))
    : [];
  if (!centre)
    throw new DomainError(
      "invalid_state",
      "The receiving centre is no longer linked. Reconcile this shipment manually.",
    );
  const decision = await callLinked(
    deps,
    centre,
    "chain:stock",
    `stock-arrivals/${row.id}/cancel`,
    chainArrivalDecisionSchema,
    { method: "POST" },
  );
  if (!("data" in decision) || decision.data.shipmentId !== row.id)
    throw new DomainError(
      "invalid_state",
      "Could not confirm cancellation with the other centre; try later",
    );
  if ("receivedAt" in decision.data) {
    await deps.db
      .update(chainStockShipment)
      .set({
        status: "delivered",
        deliveredAt: new Date(decision.data.receivedAt),
        lastError: null,
      })
      .where(
        and(
          eq(chainStockShipment.id, id),
          inArray(chainStockShipment.status, ["pending", "failed"]),
        ),
      );
    throw new DomainError("invalid_state", "The other centre already received this shipment");
  }
  const now = deps.now();
  const cancelled = await deps.db.transaction(async (tx) => {
    const writer = await requireCurrentInventoryWriter(tx, principal.userId);
    const [locked] = await tx
      .select()
      .from(chainStockShipment)
      .where(eq(chainStockShipment.id, id))
      .for("update");
    if (!locked || (locked.status !== "pending" && locked.status !== "failed"))
      throw new DomainError("invalid_state", "Only an undelivered shipment can be cancelled");
    const products = await lockProducts(
      tx,
      locked.lines.map((line) => line.productId),
    );
    const onHand = new Map(products.map((product) => [product.id, product.stockOnHand]));
    const back = locked.lines.filter((line) => onHand.has(line.productId));
    for (const line of back)
      if ((onHand.get(line.productId) ?? 0) + line.quantity > MAX_STOCK)
        throw new DomainError("invalid_state", `Too much stock of ${line.name}`);
    await changeStock(
      tx,
      back.map((line) => ({ productId: line.productId, delta: line.quantity })),
    );
    if (back.length)
      await tx.insert(stockMovement).values(
        back.map((line) => ({
          productId: line.productId,
          quantityDelta: line.quantity,
          kind: "consume",
          reason: `Shipment to ${locked.centreName} cancelled`,
          unitCostCents: line.unitCostCents,
          idempotencyKey: `chain-ship-return-${locked.id}`,
          requestHash: locked.id,
          createdBy: writer.userId,
        })),
      );
    const [updated] = await tx
      .update(chainStockShipment)
      .set({ status: "cancelled", cancelledAt: now })
      .where(eq(chainStockShipment.id, id))
      .returning();
    await recordAudit(tx, {
      actorUserId: writer.userId,
      action: "chain.stock_cancelled",
      entity: "chain_stock_shipment",
      entityId: id,
    });
    return updated;
  });
  if (!cancelled) throw new Error("Shipment update returned no row");
  return view(cancelled);
}

/* Receiving centre --------------------------------------------------------------------------- */

const arrivalView = (row: typeof chainStockArrival.$inferSelect): ChainArrival => ({
  id: row.id,
  shipmentId: row.shipmentId,
  receivedAt: row.receivedAt.toISOString(),
});

export async function getArrival(db: Database, shipmentId: string) {
  const [row] = await db
    .select()
    .from(chainStockArrival)
    .where(eq(chainStockArrival.shipmentId, shipmentId));
  if (!row) throw new DomainError("not_found", "No such shipment has arrived");
  return arrivalView(row);
}

async function lockArrival(tx: Tx, shipmentId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('chain-arrival:' || ${shipmentId}::uuid::text,0))`,
  );
  const [arrival] = await tx
    .select()
    .from(chainStockArrival)
    .where(eq(chainStockArrival.shipmentId, shipmentId));
  return arrival;
}

export async function cancelArrival(db: Database, shipmentId: string, apiKeyId: string) {
  return db.transaction(async (tx) => {
    const existing = await lockArrival(tx, shipmentId);
    if (existing) return arrivalView(existing);
    await tx.insert(chainStockCancellation).values({ shipmentId, apiKeyId }).onConflictDoNothing();
    return { shipmentId, cancelled: true as const };
  });
}

/** Adds the units of a shipment from another centre; all lines or none. */
export async function receiveArrival(db: Database, input: ChainArrivalInput, apiKeyId: string) {
  return db.transaction(async (tx) => {
    const existing = await lockArrival(tx, input.shipmentId);
    if (existing) return arrivalView(existing);
    const [cancelled] = await tx
      .select()
      .from(chainStockCancellation)
      .where(eq(chainStockCancellation.shipmentId, input.shipmentId));
    if (cancelled) throw new DomainError("invalid_state", "Shipment already cancelled");
    const skus = input.lines.map((line) => line.sku.toUpperCase());
    const barcodes = input.lines.flatMap((line) => (line.barcode ? [line.barcode] : []));
    const candidates = await tx
      .select({
        id: retailProduct.id,
        sku: retailProduct.sku,
        barcode: retailProduct.barcode,
        name: retailProduct.name,
      })
      .from(retailProduct)
      .where(
        and(
          eq(retailProduct.active, true),
          barcodes.length
            ? or(inArray(retailProduct.sku, skus), inArray(retailProduct.barcode, barcodes))
            : inArray(retailProduct.sku, skus),
        ),
      );
    const bySku = new Map(candidates.map((row) => [row.sku, row]));
    const byBarcode = new Map(
      candidates.flatMap((row) => (row.barcode ? [[row.barcode, row]] : [])),
    );
    const missing: string[] = [];
    const totals = new Map<
      string,
      { name: string; quantity: number; unitCostCents: number | null }
    >();
    for (const line of input.lines) {
      const product =
        bySku.get(line.sku.toUpperCase()) ??
        (line.barcode ? byBarcode.get(line.barcode) : undefined);
      if (!product) {
        missing.push(line.name);
        continue;
      }
      const total = totals.get(product.id);
      totals.set(product.id, {
        name: product.name,
        quantity: (total?.quantity ?? 0) + line.quantity,
        unitCostCents: line.unitCostCents,
      });
    }
    if (missing.length)
      throw new DomainError(
        "not_found",
        `These products do not exist in this centre: ${missing.join(", ")}`.slice(0, 300),
      );
    const products = await lockProducts(tx, [...totals.keys()]);
    for (const product of products)
      if (product.stockOnHand + (totals.get(product.id)?.quantity ?? 0) > MAX_STOCK)
        throw new DomainError("invalid_state", `Too much stock of ${product.name}`);
    const entries = [...totals].map(([productId, line]) => ({ productId, ...line }));
    await changeStock(
      tx,
      entries.map((entry) => ({ productId: entry.productId, delta: entry.quantity })),
    );
    await tx.insert(stockMovement).values(
      entries.map((entry) => ({
        productId: entry.productId,
        quantityDelta: entry.quantity,
        kind: "receive",
        reason: `Received from ${input.from}`,
        unitCostCents: entry.unitCostCents,
        idempotencyKey: `chain-arrival-${input.shipmentId}`,
        requestHash: input.shipmentId,
      })),
    );
    const [arrival] = await tx
      .insert(chainStockArrival)
      .values({
        shipmentId: input.shipmentId,
        fromName: input.from,
        apiKeyId,
        lines: entries.map(({ productId, name, quantity }) => ({ productId, name, quantity })),
      })
      .returning();
    if (!arrival) throw new Error("Arrival insert returned no row");
    await recordAudit(tx, {
      actorUserId: null,
      action: "chain.stock_received",
      entity: "chain_stock_arrival",
      entityId: arrival.id,
      metadata: { from: input.from, lines: entries.length },
    });
    return arrivalView(arrival);
  });
}
