import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { chainCentre } from "./chain";
import { bunJsonb, createdAt, primaryId, timestamptz } from "./helpers";

export interface ChainShipmentLine {
  productId: string;
  sku: string;
  barcode: string | null;
  name: string;
  quantity: number;
  unitCostCents: number | null;
}

export type ChainShipmentStatus = "pending" | "sending" | "delivered" | "failed" | "cancelled";

/**
 * Stock sent to another centre of the chain. The units leave this centre when it is created; the
 * other centre receives them when the delivery goes through, matching products by SKU or barcode.
 */
export const chainStockShipment = pgTable(
  "chain_stock_shipment",
  {
    id: primaryId(),
    centreId: uuid().references(() => chainCentre.id, { onDelete: "set null" }),
    centreName: text().notNull(),
    status: text().$type<ChainShipmentStatus>().notNull().default("pending"),
    lines: bunJsonb<ChainShipmentLine[]>().notNull(),
    note: text(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    lastAttemptAt: timestamptz(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    deliveredAt: timestamptz(),
    cancelledAt: timestamptz(),
  },
  (t) => [
    check(
      "chain_stock_shipment_valid",
      sql`${t.status} in ('pending', 'sending', 'delivered', 'failed', 'cancelled')
        and jsonb_typeof(${t.lines}) = 'array' and jsonb_array_length(${t.lines}) between 1 and 100
        and ${t.attempts} >= 0 and (${t.note} is null or length(${t.note}) <= 300)`,
    ),
    index("chain_stock_shipment_created_idx").on(t.createdAt),
    index("chain_stock_shipment_open_idx")
      .on(t.lastAttemptAt)
      .where(sql`${t.status} in ('pending', 'sending')`),
  ],
);

export interface ChainArrivalLine {
  productId: string;
  name: string;
  quantity: number;
}

/** Stock received from another centre of the chain, one row per shipment, so a resend is a no-op. */
export const chainStockArrival = pgTable(
  "chain_stock_arrival",
  {
    id: primaryId(),
    shipmentId: uuid().notNull().unique(),
    fromName: text().notNull(),
    apiKeyId: uuid(),
    lines: bunJsonb<ChainArrivalLine[]>().notNull(),
    receivedAt: createdAt(),
  },
  (t) => [index("chain_stock_arrival_received_idx").on(t.receivedAt)],
);

export const chainStockCancellation = pgTable("chain_stock_cancellation", {
  shipmentId: uuid().primaryKey(),
  apiKeyId: uuid().notNull(),
  createdAt: createdAt(),
});
