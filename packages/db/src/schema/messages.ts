import { index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { clientProfile } from "./client";
import { createdAt, primaryId, timestamptz } from "./helpers";

/** Client ↔ salon conversation; rows belong to the thread of `client_root_id(client_id)`. */
export const clientMessage = pgTable(
  "client_message",
  {
    id: primaryId(),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id, { onDelete: "cascade" }),
    author: text().$type<"client" | "staff">().notNull(),
    authorUserId: text().references(() => user.id, { onDelete: "set null" }),
    body: text().notNull(),
    idempotencyKey: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("client_message_request_unique").on(t.authorUserId, t.idempotencyKey),
    index("client_message_thread_idx").on(t.clientId, t.createdAt, t.id),
  ],
);

/** Read markers per thread root, one for each side. */
export const clientMessageRead = pgTable("client_message_read", {
  clientId: uuid()
    .primaryKey()
    .references(() => clientProfile.id, { onDelete: "cascade" }),
  clientReadAt: timestamptz(),
  staffReadAt: timestamptz(),
});
