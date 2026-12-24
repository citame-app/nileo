import { sql } from "drizzle-orm";
import { check, pgTable, smallint, text } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { timestamptz, updatedAt } from "./helpers";

/** The salon's linked Instagram professional account; the token is sealed (AES-256-GCM). */
export const instagramConnection = pgTable(
  "instagram_connection",
  {
    id: smallint().primaryKey().default(1),
    sealedToken: text().notNull(),
    accountId: text().notNull(),
    username: text().notNull(),
    expiresAt: timestamptz(),
    refreshedAt: timestamptz().notNull(),
    connectedBy: text().references(() => user.id, { onDelete: "set null" }),
    updatedAt: updatedAt(),
  },
  (t) => [check("instagram_connection_singleton", sql`${t.id} = 1`)],
);
