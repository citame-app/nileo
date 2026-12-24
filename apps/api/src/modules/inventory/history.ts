import {
  type ProductChange,
  type ProductHistory,
  permissionsFor,
  productChangeValueSchema,
} from "@sob/contracts";
import { auditLog, type Database, inventoryClassification, user } from "@sob/db";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import type { Tx } from "../../tx";
import { type ProductRow, productRow } from "./service";

const HISTORY_ACTIONS = ["inventory.product_created", "inventory.product_updated"];
/** Fields people may only see with permission to read costs. */
const COST_FIELDS = new Set(["costCents"]);

/** Product fields kept in the history, in the order the detail shows them. */
const TRACKED = [
  "name",
  "sku",
  "barcode",
  "description",
  "category",
  "subcategory",
  "brand",
  "resellable",
  "priceCents",
  "costCents",
  "taxBasisPoints",
  "unitLabel",
  "packageContent",
  "storageLocation",
  "lowStockThreshold",
  "targetStock",
  "active",
] as const;
type Tracked = (typeof TRACKED)[number];
type Value = ProductChange["after"];

function packageText(row: ProductRow) {
  return row.packageContentQuantity !== null && row.packageContentUnit !== null
    ? `${row.packageContentQuantity} ${row.packageContentUnit}`
    : null;
}

function fieldValue(row: ProductRow, field: Tracked, subcategories: Map<string, string>): Value {
  switch (field) {
    case "packageContent":
      return packageText(row);
    case "subcategory":
      return row.subcategoryId ? (subcategories.get(row.subcategoryId) ?? null) : null;
    default:
      return row[field];
  }
}

/**
 * Field-by-field differences between two versions of a product, with references (category,
 * subcategory, brand) written by name so the history reads well after later renames.
 */
export async function productChanges(
  tx: Tx,
  before: ProductRow,
  after: ProductRow,
): Promise<ProductChange[]> {
  const subcategoryIds = [before.subcategoryId, after.subcategoryId].filter(
    (id): id is string => id !== null,
  );
  const subcategories = new Map<string, string>();
  if (before.subcategoryId !== after.subcategoryId && subcategoryIds.length)
    for (const entry of await tx
      .select({ id: inventoryClassification.id, name: inventoryClassification.name })
      .from(inventoryClassification)
      .where(inArray(inventoryClassification.id, subcategoryIds)))
      subcategories.set(entry.id, entry.name);
  return TRACKED.flatMap((field) => {
    const previous = fieldValue(before, field, subcategories);
    const next = fieldValue(after, field, subcategories);
    return previous === next ? [] : [{ field, before: previous, after: next }];
  });
}

function recordedChanges(metadata: Record<string, unknown>): ProductChange[] {
  if (Array.isArray(metadata.changes))
    return metadata.changes.flatMap((change) => {
      if (typeof change !== "object" || change === null) return [];
      const { field, before, after } = change as Record<string, unknown>;
      if (typeof field !== "string") return [];
      const parsedBefore = productChangeValueSchema.safeParse(before);
      const parsedAfter = productChangeValueSchema.safeParse(after);
      return [
        {
          field,
          ...(parsedBefore.success ? { before: parsedBefore.data } : {}),
          ...(parsedAfter.success ? { after: parsedAfter.data } : {}),
        },
      ];
    });
  // Changes recorded before values were kept only name the fields.
  return Array.isArray(metadata.fields)
    ? metadata.fields.flatMap((field) => (typeof field === "string" ? [{ field }] : []))
    : [];
}

export async function productHistory(
  db: Database,
  id: string,
  page: number,
  pageSize: number,
  principal: Principal,
): Promise<ProductHistory> {
  requirePermission(principal, "readInventory");
  await productRow(db, id);
  const readCosts = permissionsFor(principal.role, principal.accessPreset).readCosts;
  const where = and(
    eq(auditLog.entity, "retail_product"),
    eq(auditLog.entityId, id),
    inArray(auditLog.action, HISTORY_ACTIONS),
  );
  return db.transaction(
    async (tx) => {
      const [total] = await tx.select({ n: count() }).from(auditLog).where(where);
      const rows = await tx
        .select({
          id: auditLog.id,
          action: auditLog.action,
          metadata: auditLog.metadata,
          createdAt: auditLog.createdAt,
          actorName: user.name,
        })
        .from(auditLog)
        .leftJoin(user, eq(auditLog.actorUserId, user.id))
        .where(where)
        .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      return {
        entries: rows.map((row) => ({
          id: row.id,
          action: row.action === "inventory.product_created" ? "created" : "updated",
          at: row.createdAt.toISOString(),
          actorName: row.actorName,
          changes: recordedChanges(row.metadata).filter(
            (change) => readCosts || !COST_FIELDS.has(change.field),
          ),
        })),
        pagination: { page, pageSize, total: total?.n ?? 0 },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
