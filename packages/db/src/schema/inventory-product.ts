import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { createdAt, primaryId, updatedAt } from "./helpers";
import { inventoryClassification } from "./inventory-classification";

export const retailProduct = pgTable(
  "retail_product",
  {
    id: primaryId(),
    name: text().notNull(),
    sku: text().notNull().unique(),
    barcode: text().unique(),
    description: text(),
    category: text(),
    brand: text(),
    categoryId: uuid().references(() => inventoryClassification.id),
    subcategoryId: uuid().references(() => inventoryClassification.id),
    brandId: uuid().references(() => inventoryClassification.id),
    resellable: boolean().notNull().default(true),
    targetStock: integer(),
    priceCents: integer().notNull(),
    currency: text().notNull().default("EUR"),
    costCents: integer(),
    /** Unit price of the latest delivery line that stated one, net of tax. */
    lastCostCents: integer(),
    lastCostAt: timestamp({ withTimezone: true }),
    /** Weighted average of the stated purchase prices, over the units on hand at each delivery. */
    averageCostCents: integer(),
    taxBasisPoints: integer().notNull().default(0),
    /** Exemption cause (E1–E6) of a 0 % rate; null reports it as not subject (N1). */
    taxExemption: text(),
    unitLabel: text().notNull().default("unit"),
    packageContentQuantity: numeric(),
    packageContentUnit: text(),
    storageLocation: text(),
    active: boolean().notNull().default(true),
    stockOnHand: integer().notNull().default(0),
    stockReserved: integer().notNull().default(0),
    stockAllocated: integer().notNull().default(0),
    lowStockThreshold: integer().notNull().default(0),
    /** Set by a trigger while the product is active with available stock at or below the threshold. */
    lowStockSince: timestamp({ withTimezone: true }),
    /** When owners and managers were emailed about the current low-stock period. */
    lowStockAlertedAt: timestamp({ withTimezone: true }),
    version: integer().notNull().default(1),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("retail_product_actor_idempotency_unique").on(t.createdBy, t.idempotencyKey),
    index("retail_product_name_idx").on(t.name),
    index("retail_product_category_id_idx").on(t.categoryId),
    index("retail_product_subcategory_id_idx").on(t.subcategoryId),
    index("retail_product_brand_id_idx").on(t.brandId),
    index("retail_product_low_stock_pending_idx")
      .on(t.lowStockSince)
      .where(sql`${t.lowStockSince} is not null and ${t.lowStockAlertedAt} is null`),
    check(
      "retail_product_stock_valid",
      sql`${t.stockOnHand} between 0 and 999999999 and ${t.stockReserved} between 0 and ${t.stockOnHand} and ${t.lowStockThreshold} between 0 and 999999999 and ${t.version} > 0`,
    ),
    check(
      "retail_product_warehouse_allocation_valid",
      sql`${t.stockAllocated} between 0 and ${t.stockOnHand} - ${t.stockReserved}`,
    ),
    check(
      "retail_product_money_valid",
      sql`${t.currency} = 'EUR' and ${t.priceCents} between 0 and 999999999 and (${t.costCents} is null or ${t.costCents} between 0 and 999999999) and ${t.taxBasisPoints} between 0 and 10000`,
    ),
    check(
      "retail_product_tax_exemption_valid",
      sql`${t.taxExemption} is null or ${t.taxExemption} in ('E1','E2','E3','E4','E5','E6')`,
    ),
    check(
      "retail_product_purchase_cost_valid",
      sql`(${t.lastCostCents} is null) = (${t.lastCostAt} is null) and (${t.lastCostCents} is null or ${t.lastCostCents} between 0 and 999999999) and (${t.averageCostCents} is null or ${t.averageCostCents} between 0 and 999999999)`,
    ),
    check(
      "retail_product_target_valid",
      sql`${t.targetStock} is null or ${t.targetStock} between 0 and 999999999`,
    ),
    check("retail_product_sku_canonical", sql`${t.sku} = upper(${t.sku})`),
    check(
      "retail_product_package_content_valid",
      sql`(${t.packageContentQuantity} is null and ${t.packageContentUnit} is null) or
          (${t.packageContentQuantity} is not null and ${t.packageContentUnit} is not null and
           ${t.packageContentQuantity} > 0 and ${t.packageContentQuantity} <= 999999999.999 and
           scale(${t.packageContentQuantity}) <= 3 and length(btrim(${t.packageContentUnit})) between 1 and 20)`,
    ),
  ],
);

const photoBytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

export const retailProductPhoto = pgTable(
  "retail_product_photo",
  {
    productId: uuid()
      .primaryKey()
      .references(() => retailProduct.id, { onDelete: "cascade" }),
    version: uuid().notNull(),
    image: photoBytes().notNull(),
  },
  (t) => [check("retail_product_photo_size", sql`octet_length(${t.image}) between 1 and 262144`)],
);
