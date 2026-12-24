import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { retailProduct } from "./inventory-product";
import { inventoryWarehouse } from "./inventory-warehouse";

export const stockTakeStatus = pgEnum("stock_take_status", ["draft", "finished"]);

/**
 * A physical stock count of one location, kept as a numbered document. A draft holds the units
 * counted so far and can be continued from any device; finishing records one count movement per
 * line that differs, in one transaction.
 */
export const stockTake = pgTable(
  "stock_take",
  {
    id: primaryId(),
    number: integer().generatedAlwaysAsIdentity().unique(),
    status: stockTakeStatus().notNull().default("draft"),
    version: integer().notNull().default(1),
    // Null is the primary location.
    warehouseId: uuid().references(() => inventoryWarehouse.id),
    warehouseName: text(),
    countedOn: date({ mode: "string" }).notNull(),
    includeEmpty: boolean().notNull().default(false),
    note: text(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    updatedBy: text().references(() => user.id, { onDelete: "set null" }),
    finishedBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    finishedAt: timestamptz(),
    /** Units added (positive) or written off (negative) when it was finished. */
    differenceUnits: integer(),
    /** The difference at each product's unit cost when it was finished; products without cost add nothing. */
    differenceCostCents: bigint({ mode: "number" }),
    productsMissingCost: integer(),
  },
  (t) => [
    index("stock_take_status_number_idx").on(t.status, t.number),
    check("stock_take_version_positive", sql`${t.version} > 0`),
    check("stock_take_note_valid", sql`${t.note} is null or length(${t.note}) between 1 and 500`),
    check(
      "stock_take_finished_valid",
      sql`(${t.status} = 'finished') = (${t.finishedAt} is not null and ${t.differenceUnits} is not null and ${t.productsMissingCost} is not null)`,
    ),
  ],
);

export const stockTakeLine = pgTable(
  "stock_take_line",
  {
    stockTakeId: uuid()
      .notNull()
      .references(() => stockTake.id, { onDelete: "cascade" }),
    productId: uuid()
      .notNull()
      .references(() => retailProduct.id),
    /** Units on the shelf. */
    counted: integer().notNull(),
    /** Units the location held when this line was counted. */
    expected: integer().notNull(),
    // Filled in when the stock take is finished.
    recordedQuantity: integer(),
    quantityDelta: integer(),
    unitCostCents: integer(),
  },
  (t) => [
    primaryKey({ columns: [t.stockTakeId, t.productId] }),
    check(
      "stock_take_line_quantities_valid",
      sql`${t.counted} between 0 and 999999999 and ${t.expected} between 0 and 999999999`,
    ),
  ],
);
