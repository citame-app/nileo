import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { clientProfile } from "./client";
import { createdAt, primaryId, timestamptz } from "./helpers";

/** Secret keys the owner hands to integrations (voice agents, websites). Only a hash is stored. */
export const integrationApiKey = pgTable(
  "integration_api_key",
  {
    id: primaryId(),
    name: text().notNull(),
    /** First characters of the secret, to tell keys apart. */
    prefix: text().notNull(),
    cloud: boolean().notNull().default(false),
    keyHash: text().notNull().unique(),
    scopes: text().array().notNull(),
    createdBy: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    expiresAt: timestamptz(),
    lastUsedAt: timestamptz(),
    revokedAt: timestamptz(),
  },
  (t) => [
    check("integration_api_key_name", sql`length(${t.name}) between 1 and 80`),
    index("integration_api_key_created_idx").on(t.createdAt),
  ],
);

export const cloudClient = pgTable("cloud_client", {
  subject: text().primaryKey(),
  clientId: uuid()
    .notNull()
    .references(() => clientProfile.id, { onDelete: "cascade" }),
});
export const cloudVisit = pgTable(
  "cloud_visit",
  {
    appointmentId: uuid()
      .primaryKey()
      .references(() => appointment.id, { onDelete: "cascade" }),
    subject: text()
      .notNull()
      .references(() => cloudClient.subject, { onDelete: "cascade" }),
    keyId: uuid()
      .notNull()
      .references(() => integrationApiKey.id, { onDelete: "cascade" }),
    delivered: integer().notNull().default(0),
  },
  (t) => [index("cloud_visit_subject_idx").on(t.subject)],
);
