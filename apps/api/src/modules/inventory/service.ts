import { createHash } from "node:crypto";
import type {
  CreateProductInput,
  PackageContent,
  Product,
  ProductBulkChange,
  ProductBulkInput,
  ProductFilters,
  ProductQuery,
  ProductSort,
  StockMovementInput,
  StockReturnInput,
  TaxExemption,
  UpdateProductInput,
} from "@sob/contracts";
import { permissionsFor } from "@sob/contracts";
import {
  checkout,
  checkoutLine,
  clientProfile,
  type Database,
  inventoryClassification,
  pgErrorCode,
  retailProduct,
  retailProductPhoto,
  salonSettings,
  staffProfile,
  stockMovement,
  user,
} from "@sob/db";
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { recordAudit } from "../../audit";
import { requirePermission } from "../../auth/policy";
import { loadPrincipal, type Principal } from "../../auth/principal";
import { DomainError } from "../../errors";
import type { Tx } from "../../tx";
import { FALLBACK_TAX_BASIS_POINTS } from "../services/tax";

import {
  classificationFields,
  hasClassificationChanges,
  lockInventoryClassification,
} from "./classification-fields";
import { productChanges } from "./history";
import { recordLot } from "./lots";
import { movementPeople, movementView } from "./movement-view";
import {
  lockActiveWarehouses,
  readWarehouseQuantity,
  writeWarehouseQuantity,
} from "./warehouse-balances";

type Connection = Database | Tx;
export type ProductRow = typeof retailProduct.$inferSelect;
function packageColumns(content: PackageContent | null | undefined) {
  return {
    packageContentQuantity: content?.quantity ?? null,
    packageContentUnit: content?.unit ?? null,
  };
}
export const fingerprint = (input: Record<string, unknown>) => {
  const { idempotencyKey: _, ...value } = input;
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
};
export function replay(row: { requestHash: string }, expected: string) {
  if (row.requestHash !== expected)
    throw new DomainError("invalid_state", "Idempotency key belongs to another inventory request");
}
function mapWriteError(error: unknown): never {
  if (pgErrorCode(error) === "23505")
    throw new DomainError("invalid_state", "A product with this SKU or barcode already exists");
  throw error;
}
export function productView(
  row: ProductRow,
  principal: Principal,
  photoVersion?: string | null,
): Product {
  const available = row.stockOnHand - row.stockReserved;
  const permissions = permissionsFor(principal.role, principal.accessPreset);
  return {
    id: row.id,
    name: row.name,
    ...(photoVersion ? { photoVersion } : {}),
    sku: row.sku,
    barcode: row.barcode,
    description: row.description,
    category: row.category,
    brand: row.brand,
    ...(row.categoryId || row.subcategoryId || row.brandId
      ? {
          classification: {
            categoryId: row.categoryId,
            subcategoryId: row.subcategoryId,
            brandId: row.brandId,
          },
        }
      : {}),
    resellable: row.resellable,
    targetStock: row.targetStock,
    currency: "EUR",
    priceCents: row.priceCents,
    ...(permissions.readCosts ? { costCents: row.costCents, costing: costing(row) } : {}),
    taxBasisPoints: row.taxBasisPoints,
    taxExemption: (row.taxExemption as TaxExemption | null) ?? null,
    unitLabel: row.unitLabel,
    packageContent:
      row.packageContentQuantity !== null && row.packageContentUnit !== null
        ? { quantity: row.packageContentQuantity, unit: row.packageContentUnit }
        : null,
    canManage: permissions.writeInventory,
    storageLocation: row.storageLocation,
    active: row.active,
    stockOnHand: row.stockOnHand,
    stockReserved: row.stockReserved,
    available,
    ...(row.stockAllocated
      ? {
          stockAllocated: row.stockAllocated,
          sellableAvailable: available - row.stockAllocated,
        }
      : {}),
    lowStockThreshold: row.lowStockThreshold,
    lowStock: available <= row.lowStockThreshold,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
/** Sale price without tax, rounded to the cent. */
export function netPriceCents(priceCents: number, taxBasisPoints: number) {
  return Math.round((priceCents * 10000) / (10000 + taxBasisPoints));
}
function costing(row: ProductRow) {
  const unitCost = row.averageCostCents ?? row.costCents;
  return {
    lastCostCents: row.lastCostCents,
    lastCostAt: row.lastCostAt?.toISOString() ?? null,
    averageCostCents: row.averageCostCents,
    // Exact even beyond the safe integer range of the clients.
    stockValueCents: unitCost === null ? null : String(BigInt(unitCost) * BigInt(row.stockOnHand)),
    unitMarginCents:
      unitCost === null ? null : netPriceCents(row.priceCents, row.taxBasisPoints) - unitCost,
  };
}
/**
 * Weighted average after receiving `quantity` units at `unitCostCents`, over the units on hand
 * before the delivery. Units without a known cost count at the reference cost; with no stock
 * (or no earlier cost) the new price becomes the average.
 */
export function weightedAverageCost(
  row: Pick<ProductRow, "averageCostCents" | "costCents" | "stockOnHand">,
  quantity: number,
  unitCostCents: number,
) {
  const previous = row.averageCostCents ?? row.costCents;
  if (previous === null || row.stockOnHand <= 0 || quantity <= 0) return unitCostCents;
  return Math.round(
    (row.stockOnHand * previous + quantity * unitCostCents) / (row.stockOnHand + quantity),
  );
}
export async function productRow(db: Connection, id: string, lock = false): Promise<ProductRow> {
  const query = db.select().from(retailProduct).where(eq(retailProduct.id, id));
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new DomainError("not_found", "Product not found");
  return row;
}
export async function getProduct(db: Database, id: string, principal: Principal) {
  requirePermission(principal, "readInventory");
  const [product] = await productWithPhoto(db).where(eq(retailProduct.id, id));
  if (!product) throw new DomainError("not_found", "Product not found");
  return productView(product.row, principal, product.photoVersion);
}

function productWithPhoto(db: Connection) {
  return db
    .select({ row: retailProduct, photoVersion: retailProductPhoto.version })
    .from(retailProduct)
    .leftJoin(retailProductPhoto, eq(retailProduct.id, retailProductPhoto.productId));
}
function classificationFilter(kind: "category" | "brand", id: string) {
  const linked = kind === "category" ? retailProduct.categoryId : retailProduct.brandId;
  const label = kind === "category" ? retailProduct.category : retailProduct.brand;
  return or(
    eq(linked, id),
    and(
      isNull(linked),
      sql`exists (
      select 1 from ${inventoryClassification} as entry
      where entry.id = ${id}::uuid and entry.kind = ${kind} and entry.parent_id is null
      and lower(entry.name) = lower(btrim(${label}))
    )`,
    ),
  );
}

export const lowStockPredicate = sql`${retailProduct.stockOnHand} - ${retailProduct.stockReserved}
  <= ${retailProduct.lowStockThreshold}`;

export function productFilter(query: ProductFilters) {
  const escaped = query.search.replace(/[\\%_]/g, "\\$&");
  return and(
    query.category ? eq(retailProduct.category, query.category) : undefined,
    query.brand ? eq(retailProduct.brand, query.brand) : undefined,
    query.categoryId ? classificationFilter("category", query.categoryId) : undefined,
    query.subcategoryId ? eq(retailProduct.subcategoryId, query.subcategoryId) : undefined,
    query.brandId ? classificationFilter("brand", query.brandId) : undefined,
    query.resellable === undefined ? undefined : eq(retailProduct.resellable, query.resellable),
    query.active === "all" ? undefined : eq(retailProduct.active, query.active === "active"),
    query.search
      ? or(
          ilike(retailProduct.name, `%${escaped}%`),
          ilike(retailProduct.sku, `%${escaped}%`),
          eq(retailProduct.barcode, query.search),
        )
      : undefined,
    query.lowStock ? lowStockPredicate : undefined,
  );
}

export function productOrder(sort: ProductSort) {
  const column =
    sort === "updated_desc"
      ? retailProduct.updatedAt
      : sort === "stock_asc"
        ? sql`${retailProduct.stockOnHand} - ${retailProduct.stockReserved}`
        : retailProduct.name;
  const descending = sort === "name_desc" || sort === "updated_desc";
  const order = descending ? desc : asc;
  const operator = descending ? sql`<` : sql`>`;
  const cast =
    sort === "updated_desc" ? sql`timestamptz` : sort === "stock_asc" ? sql`integer` : sql`text`;
  return {
    orderBy: [order(column), order(retailProduct.id)],
    // PostgreSQL timestamps have more precision than the Date returned by the driver.
    cursorKey: sql<string>`(${column})::text`,
    after: (key: string, id: string) =>
      sql`(${column}, ${retailProduct.id}) ${operator} (${key}::${cast}, ${id}::uuid)`,
  };
}

export async function listProducts(db: Database, query: ProductQuery, principal: Principal) {
  requirePermission(principal, "readInventory");
  const where = productFilter(query);
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(retailProduct).where(where);
      const rows = await productWithPhoto(tx)
        .where(where)
        .orderBy(...productOrder(query.sort).orderBy)
        .limit(query.pageSize)
        .offset((query.page - 1) * query.pageSize);
      return {
        products: rows.map(({ row, photoVersion }) => productView(row, principal, photoVersion)),
        pagination: { page: query.page, pageSize: query.pageSize, total: total?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function requireCurrentInventoryWriter(tx: Tx, id: string) {
  // Hold the account and profile locks in the order used by staff access changes.
  const [account] = await tx
    .select({ role: user.role })
    .from(user)
    .where(eq(user.id, id))
    .for("share");
  if (!account || account.role === "client")
    throw new DomainError("forbidden", "Inventory access has changed");
  if (account.role === "staff") {
    await tx
      .select({ id: staffProfile.id })
      .from(staffProfile)
      .where(and(eq(staffProfile.userId, id), isNull(staffProfile.deletedAt)))
      .for("share");
  }
  const current = await loadPrincipal(tx, id);
  if (!current) throw new DomainError("forbidden", "Inventory access has changed");
  requirePermission(current, "writeInventory");
  return current;
}

export async function createProduct(
  db: Connection,
  input: CreateProductInput,
  principal: Principal,
  requestedProductId?: string,
) {
  requirePermission(principal, "writeInventory");
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`product:${principal.userId}:${input.idempotencyKey}`}, 0))`,
      );
      const writer = await requireCurrentInventoryWriter(tx, principal.userId);
      const { packageContent, ...baseInput } = input;
      const requestHash = fingerprint(packageContent ? input : baseInput);
      const [previous] = await tx
        .select()
        .from(retailProduct)
        .where(
          and(
            eq(retailProduct.createdBy, principal.userId),
            eq(retailProduct.idempotencyKey, input.idempotencyKey),
          ),
        );
      if (previous) {
        replay(previous, requestHash);
        if (requestedProductId && previous.id !== requestedProductId)
          throw new DomainError("invalid_state", "This request belongs to another product");
        return productView(previous, writer);
      }
      if (hasClassificationChanges(input)) await lockInventoryClassification(tx);
      const { openingStock, idempotencyKey, classification: _, ...fields } = baseInput;
      const assignment = await classificationFields(tx, input);
      const [settings] =
        fields.taxBasisPoints === undefined
          ? await tx
              .select({ rate: salonSettings.defaultProductTaxBasisPoints })
              .from(salonSettings)
              .limit(1)
          : [];
      const [row] = await tx
        .insert(retailProduct)
        .values({
          ...fields,
          taxBasisPoints: fields.taxBasisPoints ?? settings?.rate ?? FALLBACK_TAX_BASIS_POINTS,
          ...assignment,
          ...(requestedProductId ? { id: requestedProductId } : {}),
          ...packageColumns(packageContent),
          sku: input.sku ?? `SKU-${crypto.randomUUID().toUpperCase()}`,
          costCents: input.costCents ?? null,
          stockOnHand: openingStock,
          idempotencyKey,
          requestHash,
          createdBy: principal.userId,
        })
        .returning();
      if (!row) throw new Error("Product insert failed");
      await tx.insert(stockMovement).values({
        productId: row.id,
        quantityDelta: openingStock,
        kind: "opening",
        reason: "Opening stock",
        unitCostCents: row.costCents,
        idempotencyKey: `opening-${row.id}`,
        requestHash,
        createdBy: principal.userId,
      });
      await recordAudit(tx, {
        actorUserId: principal.userId,
        action: "inventory.product_created",
        entity: "retail_product",
        entityId: row.id,
        metadata: { openingStock, sku: row.sku },
      });
      return productView(row, writer);
    });
  } catch (error) {
    mapWriteError(error);
  }
}
export async function updateProduct(
  db: Connection,
  id: string,
  input: UpdateProductInput,
  principal: Principal,
) {
  requirePermission(principal, "writeInventory");
  try {
    return await db.transaction(async (tx) => {
      const writer = await requireCurrentInventoryWriter(tx, principal.userId);
      if (hasClassificationChanges(input)) await lockInventoryClassification(tx);
      const row = await productRow(tx, id, true);
      if (row.version !== input.version)
        throw new DomainError("version_conflict", "Product changed; reload before editing");
      const { version: _, packageContent, classification, ...fields } = input;
      const assignment = await classificationFields(tx, input, row);
      const [updated] = await tx
        .update(retailProduct)
        .set({
          ...fields,
          ...assignment,
          ...(packageContent === undefined ? {} : packageColumns(packageContent)),
          version: row.version + 1,
        })
        .where(eq(retailProduct.id, id))
        .returning();
      if (!updated) throw new Error("Product update failed");
      await recordAudit(tx, {
        actorUserId: principal.userId,
        action: "inventory.product_updated",
        entity: "retail_product",
        entityId: id,
        metadata: {
          fields: [
            ...Object.keys(fields),
            ...(classification ? ["classification"] : []),
            ...(packageContent === undefined ? [] : ["packageContent"]),
          ],
          changes: await productChanges(tx, row, updated),
        },
      });
      return productView(updated, writer);
    });
  } catch (error) {
    mapWriteError(error);
  }
}
/** The product columns one bulk change writes, and the catalogue category it assigns. */
function bulkFields(change: ProductBulkChange): {
  fields: Partial<Pick<ProductRow, "active" | "resellable" | "taxBasisPoints" | "storageLocation">>;
  classification?: { categoryId: string | null; subcategoryId: null };
} {
  switch (change.kind) {
    case "active":
      return { fields: { active: change.active } };
    case "resellable":
      return { fields: { resellable: change.resellable } };
    case "category":
      return {
        fields: {},
        classification: { categoryId: change.categoryId, subcategoryId: null },
      };
    case "tax":
      return { fields: { taxBasisPoints: change.taxBasisPoints } };
    case "location":
      return { fields: { storageLocation: change.storageLocation || null } };
  }
}

/**
 * "Acciones en bloque" in Productos: one change to up to 100 products, all or nothing. Every
 * product is audited like a single edit, with the bulk action in the metadata.
 */
export async function bulkUpdateProducts(
  db: Database,
  input: ProductBulkInput,
  principal: Principal,
) {
  requirePermission(principal, "writeInventory");
  const ids = [...new Set(input.productIds.map((id) => id.toLowerCase()))].sort();
  const { fields, classification } = bulkFields(input.change);
  try {
    return await db.transaction(async (tx) => {
      const writer = await requireCurrentInventoryWriter(tx, principal.userId);
      if (classification) await lockInventoryClassification(tx);
      const products: Product[] = [];
      for (const id of ids) {
        const row = await productRow(tx, id, true);
        const assignment = classification
          ? await classificationFields(tx, { classification }, row)
          : {};
        const [updated] = await tx
          .update(retailProduct)
          .set({ ...fields, ...assignment, version: row.version + 1 })
          .where(eq(retailProduct.id, id))
          .returning();
        if (!updated) throw new Error("Product update failed");
        await recordAudit(tx, {
          actorUserId: principal.userId,
          action: "inventory.product_updated",
          entity: "retail_product",
          entityId: id,
          metadata: {
            bulk: input.change.kind,
            count: ids.length,
            fields: [...Object.keys(fields), ...(classification ? ["classification"] : [])],
            changes: await productChanges(tx, row, updated),
          },
        });
        products.push(productView(updated, writer));
      }
      return { updated: products.length, products };
    });
  } catch (error) {
    mapWriteError(error);
  }
}
export async function moveStock(
  db: Connection,
  id: string,
  reviewed: StockMovementInput,
  principal: Principal,
  executingGeneration: string,
  document: {
    receiptId?: string;
    movementId?: string;
    reviewedOnHand?: number;
    /** Purchase price stated on a delivery line, net of tax. */
    unitCostCents?: number | null;
  } = {},
) {
  requirePermission(principal, "writeInventory");
  const { generation: reviewedGeneration, actorUserId, ...input } = reviewed;
  if (actorUserId !== undefined && principal.userId !== actorUserId)
    throw new DomainError("forbidden", "Switch back to the account that prepared this movement");
  if (reviewedGeneration !== executingGeneration)
    throw new DomainError(
      "sync_generation_changed",
      "Refresh inventory before recording a movement",
    );
  return db.transaction(async (tx) => {
    const current = await requireCurrentInventoryWriter(tx, principal.userId);
    const row = await productRow(tx, id, true);
    const requestHash = fingerprint(
      document.reviewedOnHand === undefined
        ? input
        : { ...input, reviewedOnHand: document.reviewedOnHand },
    );
    const [previous] = await tx
      .select()
      .from(stockMovement)
      .where(
        and(
          eq(stockMovement.productId, id),
          eq(stockMovement.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (previous) {
      if (document.movementId && previous.id !== document.movementId)
        throw new DomainError("invalid_state", "Stock movement identifier is already in use");
      replay(previous, requestHash);
      return productView(row, current);
    }
    if (row.version !== input.version)
      throw new DomainError("version_conflict", "Stock changed; reload before adjusting");
    if (input.kind === "count" && input.warehouseId === undefined && row.stockAllocated > 0)
      throw new DomainError("version_conflict", "Choose the warehouse for this physical count");
    const warehouseId = input.warehouseId === "main" ? undefined : input.warehouseId;
    const locationOnHand = warehouseId
      ? await readWarehouseQuantity(tx, id, warehouseId)
      : row.stockOnHand - row.stockAllocated;
    if (document.reviewedOnHand !== undefined && document.reviewedOnHand !== locationOnHand)
      throw new DomainError(
        "version_conflict",
        "The warehouse balance changed; review the adjustment",
      );
    const warehouseName = warehouseId
      ? (await lockActiveWarehouses(tx, [warehouseId])).get(warehouseId)
      : undefined;
    const people = input.kind === "consume" ? await usagePeople(tx, input) : {};
    const delta =
      input.kind === "count"
        ? input.quantity - locationOnHand
        : input.kind === "receive"
          ? input.quantity
          : -input.quantity;
    const next = row.stockOnHand + delta;
    const nextAtLocation = locationOnHand + delta;
    if (nextAtLocation < (warehouseId ? 0 : row.stockReserved) || next > 999999999)
      throw new DomainError(
        "invalid_state",
        "Stock adjustment would consume reserved or unavailable units",
      );
    // Reducing an allocation frees units before reducing the total. Adding units works in reverse.
    if (warehouseId && delta < 0) await writeWarehouseQuantity(tx, id, warehouseId, nextAtLocation);
    const purchaseCost = input.kind === "receive" ? (document.unitCostCents ?? null) : null;
    const [updated] = await tx
      .update(retailProduct)
      .set({
        stockOnHand: next,
        version: row.version + 1,
        ...(purchaseCost === null
          ? {}
          : {
              lastCostCents: purchaseCost,
              lastCostAt: new Date(),
              averageCostCents: weightedAverageCost(row, delta, purchaseCost),
            }),
      })
      .where(eq(retailProduct.id, id))
      .returning();
    if (!updated) throw new Error("Stock update failed");
    if (warehouseId && delta > 0) await writeWarehouseQuantity(tx, id, warehouseId, nextAtLocation);
    const [movement] = await tx
      .insert(stockMovement)
      .values({
        ...(document.movementId ? { id: document.movementId } : {}),
        productId: id,
        receiptId: document.receiptId,
        adjustmentReview:
          document.reviewedOnHand === undefined
            ? undefined
            : { version: input.version, onHand: document.reviewedOnHand, quantity: input.quantity },
        warehouseId,
        warehouseName,
        quantityDelta: delta,
        kind: input.kind,
        // A typed reason needs no note; the code stands in for the required text.
        reason: input.reason || input.reasonCode || "",
        reasonCode: input.reasonCode,
        ...people,
        unitCostCents: purchaseCost ?? row.costCents,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        createdBy: current.userId,
      })
      .returning({ id: stockMovement.id });
    if (input.kind === "receive" && input.lot && movement)
      await recordLot(tx, {
        productId: id,
        lot: input.lot,
        quantity: delta,
        movementId: movement.id,
        receiptId: document.receiptId ?? null,
      });
    await recordAudit(tx, {
      actorUserId: current.userId,
      action: "inventory.stock_moved",
      entity: "retail_product",
      entityId: id,
      metadata: {
        kind: input.kind,
        quantityDelta: delta,
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
        ...(warehouseId ? { warehouseId } : {}),
      },
    });
    return productView(
      warehouseId ? { ...updated, stockAllocated: row.stockAllocated + delta } : updated,
      current,
    );
  });
}
async function usagePeople(tx: Tx, input: { clientId?: string; staffId?: string }) {
  if (input.clientId) {
    const [found] = await tx
      .select({ id: clientProfile.id })
      .from(clientProfile)
      .where(and(eq(clientProfile.id, input.clientId), isNull(clientProfile.deletedAt)));
    if (!found) throw new DomainError("invalid_state", "Choose an existing client");
  }
  if (input.staffId) {
    const [found] = await tx
      .select({ id: staffProfile.id })
      .from(staffProfile)
      .where(and(eq(staffProfile.id, input.staffId), isNull(staffProfile.deletedAt)));
    if (!found) throw new DomainError("invalid_state", "Choose an existing staff member");
  }
  return {
    ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.staffId ? { staffId: input.staffId } : {}),
  };
}
export async function getStockAdjustment(db: Database, id: string, principal: Principal) {
  requirePermission(principal, "readInventory");
  const [row] = await db
    .select()
    .from(stockMovement)
    .where(
      and(
        eq(stockMovement.id, id),
        inArray(stockMovement.kind, ["receive", "consume", "count"]),
        isNull(stockMovement.receiptId),
        isNull(stockMovement.checkoutLineId),
        isNull(stockMovement.transferId),
      ),
    );
  if (!row?.adjustmentReview) throw new DomainError("not_found", "Stock adjustment not found");
  return {
    ...movementView(row, permissionsFor(principal.role, principal.accessPreset).readCosts),
    review: row.adjustmentReview,
  };
}

export async function listMovements(
  db: Database,
  id: string,
  page: number,
  pageSize: number,
  principal: Principal,
) {
  requirePermission(principal, "readInventory");
  await productRow(db, id);
  return db.transaction(
    async (tx) => {
      const [total] = await tx
        .select({ n: count() })
        .from(stockMovement)
        .where(eq(stockMovement.productId, id));
      const rows = await tx
        .select({ row: stockMovement, ...movementPeople })
        .from(stockMovement)
        .leftJoin(clientProfile, eq(stockMovement.clientId, clientProfile.id))
        .leftJoin(staffProfile, eq(stockMovement.staffId, staffProfile.id))
        .where(eq(stockMovement.productId, id))
        .orderBy(desc(stockMovement.createdAt), desc(stockMovement.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      const permissions = permissionsFor(principal.role, principal.accessPreset);
      return {
        movements: rows.map(({ row, ...people }) =>
          movementView(row, permissions.readCosts, {
            ...people,
            readClients: permissions.clients,
          }),
        ),
        pagination: { page, pageSize, total: total?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function returnStock(
  db: Database,
  reviewed: StockReturnInput,
  principal: Principal,
  executingGeneration: string,
) {
  requirePermission(principal, "writeInventory");
  const { generation, actorUserId, ...input } = reviewed;
  if (actorUserId !== undefined && principal.userId !== actorUserId)
    throw new DomainError("forbidden", "Switch back to the account that prepared this return");
  if (generation !== undefined && generation !== executingGeneration)
    throw new DomainError("sync_generation_changed", "Refresh the receipt before returning stock");
  return db.transaction(async (tx) => {
    const [line] = await tx
      .select()
      .from(checkoutLine)
      .where(eq(checkoutLine.id, input.checkoutLineId));
    if (line?.kind !== "product" || !line.productId)
      throw new DomainError("not_found", "Product sale line not found");
    const row = await productRow(tx, line.productId, true);
    const requestHash = fingerprint(input);
    const [previous] = await tx
      .select()
      .from(stockMovement)
      .where(
        and(
          eq(stockMovement.productId, row.id),
          eq(stockMovement.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (previous) {
      replay(previous, requestHash);
      return productView(row, principal);
    }
    const [sale] = await tx.select().from(checkout).where(eq(checkout.id, line.checkoutId));
    if (!sale?.fulfilledAt)
      throw new DomainError("invalid_state", "Only fulfilled product sales can be returned");
    const returns = await tx
      .select()
      .from(stockMovement)
      .where(and(eq(stockMovement.checkoutLineId, line.id), eq(stockMovement.kind, "return")));
    if (
      returns.reduce((sum, move) => sum + move.quantityDelta, 0) + input.quantity > line.quantity ||
      row.stockOnHand + input.quantity > 999999999
    )
      throw new DomainError("invalid_state", "Return exceeds the originally sold quantity");
    const [updated] = await tx
      .update(retailProduct)
      .set({ stockOnHand: row.stockOnHand + input.quantity, version: row.version + 1 })
      .where(eq(retailProduct.id, row.id))
      .returning();
    if (!updated) throw new Error("Stock return update failed");
    await tx.insert(stockMovement).values({
      productId: row.id,
      checkoutLineId: line.id,
      quantityDelta: input.quantity,
      kind: "return",
      reason: input.reason,
      unitCostCents: line.unitCostCents,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      createdBy: principal.userId,
    });
    await recordAudit(tx, {
      actorUserId: principal.userId,
      action: "inventory.product_returned",
      entity: "retail_product",
      entityId: row.id,
      metadata: { checkoutLineId: line.id, quantity: input.quantity },
    });
    return productView(updated, principal);
  });
}
