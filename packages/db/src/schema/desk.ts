import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { updatedAt } from "./helpers";
import { staffProfile } from "./staff";

/**
 * Front-desk mode of the desktop app: it locks after `idleMinutes` without use and each person
 * unlocks it with their own PIN, so every change is recorded under their name. One row.
 */
export const deskSettings = pgTable(
  "desk_settings",
  {
    id: boolean().primaryKey().default(true),
    enabled: boolean().notNull().default(false),
    idleMinutes: integer().notNull().default(2),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("desk_settings_singleton", sql`${t.id}`),
    check("desk_settings_idle_valid", sql`${t.idleMinutes} between 1 and 60`),
  ],
);

/**
 * A professional's four-digit PIN, unique in the centre so typing it is enough to know who it
 * is. Kept sealed for managers to read out, as an HMAC to keep it unique, and as a PBKDF2-SHA256
 * verifier that front-desk devices use to unlock without a connection.
 */
export const deskPin = pgTable(
  "desk_pin",
  {
    staffId: uuid()
      .primaryKey()
      .references(() => staffProfile.id, { onDelete: "cascade" }),
    sealed: text().notNull(),
    lookup: text().notNull().unique("desk_pin_lookup_unique"),
    salt: text().notNull(),
    hash: text().notNull(),
    iterations: integer().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [check("desk_pin_iterations_valid", sql`${t.iterations} >= 10000`)],
);
