import {
  permissionsFor,
  type StockTake,
  type StockTakeCommand,
  type StockTakeQuery,
  type StockTakeSummary,
  type stockTakeDraftSchema,
} from "@sob/contracts";
import {
  type Database,
  retailProduct,
  retailProductPhoto,
  stockTake,
  stockTakeLine,
  user,
} from "@sob/db";
import { and, asc, count, desc, eq, ilike, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { moveStock, productRow, requireCurrentInventoryWriter } from "./service";
import { lockActiveWarehouses, readWarehouseQuantity } from "./warehouse-balances";

type Draft = z.output<typeof stockTakeDraftSchema>;
type Row = typeof stockTake.$inferSelect;

const readCosts = (principal: Principal) =>
  permissionsFor(principal.role, principal.accessPreset).readCosts;

function summaryView(
  row: Row,
  lineCount: number,
  updatedByName: string | null,
  principal: Principal,
): StockTakeSummary {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    version: row.version,
    warehouseId: row.warehouseId,
    warehouseName: row.warehouseName,
    countedOn: row.countedOn,
    includeEmpty: row.includeEmpty,
    note: row.note,
    lineCount,
    updatedByName,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    differenceUnits: row.differenceUnits,
    ...(readCosts(principal) ? { differenceCostCents: row.differenceCostCents } : {}),
    productsMissingCost: row.productsMissingCost,
  };
}

export async function listStockTakes(db: Database, query: StockTakeQuery, principal: Principal) {
  requirePermission(principal, "readInventory");
  const { page, pageSize, search, status } = query;
  const number = /^\d{1,9}$/.test(search) ? Number(search) : null;
  const term = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
  const where = and(
    status ? eq(stockTake.status, status) : undefined,
    search
      ? or(
          number === null ? undefined : eq(stockTake.number, number),
          ilike(stockTake.note, term),
          ilike(stockTake.warehouseName, term),
        )
      : undefined,
  );
  const lineCount = sql<number>`(select count(*)::int from ${stockTakeLine} where ${stockTakeLine.stockTakeId} = ${stockTake.id})`;
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ total: count() }).from(stockTake).where(where);
      const rows = await tx
        .select({ row: stockTake, lineCount, editor: user.name })
        .from(stockTake)
        .leftJoin(user, eq(user.id, stockTake.updatedBy))
        .where(where)
        // Drafts first: they are the work still to finish.
        .orderBy(asc(stockTake.status), desc(stockTake.number))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      return {
        stockTakes: rows.map(({ row, lineCount, editor }) =>
          summaryView(row, lineCount, editor, principal),
        ),
        pagination: { page, pageSize, total: total?.total ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function documentView(
  db: Database | Tx,
  row: Row,
  principal: Principal,
  generation: string,
): Promise<StockTake> {
  const lines = await db
    .select({
      line: stockTakeLine,
      name: retailProduct.name,
      sku: retailProduct.sku,
      unitLabel: retailProduct.unitLabel,
      costCents: retailProduct.costCents,
      photoVersion: retailProductPhoto.version,
    })
    .from(stockTakeLine)
    .innerJoin(retailProduct, eq(retailProduct.id, stockTakeLine.productId))
    .leftJoin(retailProductPhoto, eq(retailProductPhoto.productId, retailProduct.id))
    .where(eq(stockTakeLine.stockTakeId, row.id))
    .orderBy(asc(retailProduct.name), asc(retailProduct.id));
  const [editor] = row.updatedBy
    ? await db.select({ name: user.name }).from(user).where(eq(user.id, row.updatedBy))
    : [];
  const costs = readCosts(principal);
  return {
    ...summaryView(row, lines.length, editor?.name ?? null, principal),
    generation,
    lines: lines.map(({ line, name, sku, unitLabel, costCents, photoVersion }) => ({
      productId: line.productId,
      name,
      sku,
      unitLabel,
      ...(photoVersion ? { photoVersion } : {}),
      counted: line.counted,
      expected: line.expected,
      recordedQuantity: line.recordedQuantity,
      quantityDelta: line.quantityDelta,
      ...(costs
        ? { unitCostCents: row.status === "finished" ? line.unitCostCents : costCents }
        : {}),
    })),
  };
}

export async function getStockTake(
  db: Database,
  id: string,
  principal: Principal,
  generation: string,
) {
  requirePermission(principal, "readInventory");
  const [row] = await db.select().from(stockTake).where(eq(stockTake.id, id));
  if (!row) throw new DomainError("not_found", "Stock take not found");
  return documentView(db, row, principal, generation);
}

function requireGeneration(reviewed: string, executing: string) {
  if (reviewed !== executing)
    throw new DomainError("sync_generation_changed", "Refresh inventory before saving the count");
}

async function lockedDraft(tx: Tx, id: string, version: number) {
  const [row] = await tx.select().from(stockTake).where(eq(stockTake.id, id)).for("update");
  if (!row) throw new DomainError("not_found", "Stock take not found");
  if (row.status !== "draft")
    throw new DomainError("invalid_state", "This stock take is already finished");
  if (row.version !== version)
    throw new DomainError("version_conflict", "The stock take changed; reload it");
  return row;
}

/** Creates a draft (version 0) or saves the next version; the lines replace the saved ones. */
export async function saveStockTakeDraft(
  db: Database,
  id: string,
  input: Draft,
  principal: Principal,
  generation: string,
) {
  requirePermission(principal, "writeInventory");
  requireGeneration(input.generation, generation);
  return db.transaction(async (tx) => {
    const current = await requireCurrentInventoryWriter(tx, principal.userId);
    const warehouseId = input.warehouseId === "main" ? null : input.warehouseId;
    const names = warehouseId ? await lockActiveWarehouses(tx, [warehouseId]) : null;
    const fields = {
      warehouseId,
      warehouseName: warehouseId ? (names?.get(warehouseId) ?? null) : null,
      countedOn: input.countedOn,
      includeEmpty: input.includeEmpty,
      note: input.note,
      updatedBy: current.userId,
    };
    let row: Row | undefined;
    if (input.version === 0) {
      const [existing] = await tx.select().from(stockTake).where(eq(stockTake.id, id));
      if (existing) throw new DomainError("version_conflict", "This stock take already exists");
      [row] = await tx
        .insert(stockTake)
        .values({ id, ...fields, createdBy: current.userId })
        .returning();
    } else {
      const draft = await lockedDraft(tx, id, input.version);
      if ((draft.warehouseId ?? null) !== warehouseId && input.lines.length > 0)
        throw new DomainError("invalid_state", "A stock take keeps the location it was counted in");
      [row] = await tx
        .update(stockTake)
        .set({ ...fields, version: draft.version + 1, updatedAt: new Date() })
        .where(eq(stockTake.id, id))
        .returning();
      await tx.delete(stockTakeLine).where(eq(stockTakeLine.stockTakeId, id));
    }
    if (!row) throw new Error("Stock take was not saved");
    if (input.lines.length > 0)
      await tx
        .insert(stockTakeLine)
        .values(input.lines.map((line) => ({ stockTakeId: id, ...line })));
    await recordAudit(tx, {
      actorUserId: current.userId,
      action: input.version === 0 ? "inventory.stock_take_created" : "inventory.stock_take_saved",
      entity: "stock_take",
      entityId: id,
      metadata: { lines: input.lines.length },
    });
    return documentView(tx, row, principal, generation);
  });
}

/**
 * Records the count: each line becomes a count movement of its location. Units sold or moved
 * after a line was counted are kept, so the recorded quantity is the counted units plus whatever
 * the location gained or lost since. Everything happens in one transaction.
 */
export async function finishStockTake(
  db: Database,
  id: string,
  command: StockTakeCommand,
  principal: Principal,
  generation: string,
) {
  requirePermission(principal, "writeInventory");
  requireGeneration(command.generation, generation);
  return db.transaction(async (tx) => {
    const current = await requireCurrentInventoryWriter(tx, principal.userId);
    const draft = await lockedDraft(tx, id, command.version);
    if (draft.warehouseId) await lockActiveWarehouses(tx, [draft.warehouseId]);
    const lines = await tx
      .select()
      .from(stockTakeLine)
      .where(eq(stockTakeLine.stockTakeId, id))
      .orderBy(asc(stockTakeLine.productId));
    if (lines.length === 0) throw new DomainError("invalid_state", "Count at least one product");
    let differenceUnits = 0;
    let differenceCostCents = 0;
    let productsMissingCost = 0;
    for (const line of lines) {
      const product = await productRow(tx, line.productId, true);
      const onHand = draft.warehouseId
        ? await readWarehouseQuantity(tx, line.productId, draft.warehouseId)
        : product.stockOnHand - product.stockAllocated;
      const quantity = Math.max(0, line.counted + (onHand - line.expected));
      const delta = quantity - onHand;
      if (delta !== 0) {
        try {
          await moveStock(
            tx,
            line.productId,
            {
              kind: "count",
              warehouseId: draft.warehouseId ?? "main",
              quantity,
              reason: `#${draft.number} · ${draft.countedOn}`,
              version: product.version,
              idempotencyKey: `stock-take-${id}`,
              generation,
            },
            principal,
            generation,
          );
        } catch (error) {
          if (error instanceof DomainError && error.code === "invalid_state")
            throw new DomainError(
              "invalid_state",
              `${product.name}: the count leaves fewer units than are reserved`,
            );
          throw error;
        }
        differenceUnits += delta;
        if (product.costCents === null) productsMissingCost += 1;
        else differenceCostCents += delta * product.costCents;
      }
      await tx
        .update(stockTakeLine)
        .set({ recordedQuantity: quantity, quantityDelta: delta, unitCostCents: product.costCents })
        .where(and(eq(stockTakeLine.stockTakeId, id), eq(stockTakeLine.productId, line.productId)));
    }
    const now = new Date();
    const [row] = await tx
      .update(stockTake)
      .set({
        status: "finished",
        version: draft.version + 1,
        updatedBy: current.userId,
        finishedBy: current.userId,
        updatedAt: now,
        finishedAt: now,
        differenceUnits,
        differenceCostCents,
        productsMissingCost,
      })
      .where(eq(stockTake.id, id))
      .returning();
    if (!row) throw new Error("Stock take was not finished");
    await recordAudit(tx, {
      actorUserId: current.userId,
      action: "inventory.stock_take_finished",
      entity: "stock_take",
      entityId: id,
      metadata: { lines: lines.length, differenceUnits },
    });
    return documentView(tx, row, principal, generation);
  });
}

export async function deleteStockTake(
  db: Database,
  id: string,
  command: StockTakeCommand,
  principal: Principal,
  generation: string,
) {
  requirePermission(principal, "writeInventory");
  requireGeneration(command.generation, generation);
  await db.transaction(async (tx) => {
    const current = await requireCurrentInventoryWriter(tx, principal.userId);
    await lockedDraft(tx, id, command.version);
    await tx.delete(stockTake).where(eq(stockTake.id, id));
    await recordAudit(tx, {
      actorUserId: current.userId,
      action: "inventory.stock_take_deleted",
      entity: "stock_take",
      entityId: id,
    });
  });
}
