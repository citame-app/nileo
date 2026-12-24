import { sql } from "drizzle-orm";
import { check, integer, pgTable, text } from "drizzle-orm/pg-core";
import { updatedAt } from "./helpers";

export const bookingAccessSettings = pgTable(
  "booking_access_settings",
  {
    id: integer().primaryKey().default(1),
    revision: integer().notNull(),
    ciphertext: text().notNull(),
    updatedBy: text().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("booking_access_settings_singleton", sql`${t.id} = 1`),
    check("booking_access_settings_revision_positive", sql`${t.revision} > 0`),
  ],
);
