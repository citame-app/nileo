import { sql } from "drizzle-orm";
import { check, index, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { clientProfile } from "./client";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";

export const familyRelationships = [
  "child",
  "partner",
  "parent",
  "relative",
  "friend",
  "other",
] as const;
export type FamilyRelationship = (typeof familyRelationships)[number];

/**
 * People a client books for: children, partners, parents or friends. They have no login and no
 * record of their own; the client who books stays responsible for payment and notices. Rows
 * belong to the household of `client_root_id(client_id)`, so merges keep them.
 */
export const clientFamilyMember = pgTable(
  "client_family_member",
  {
    id: primaryId(),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id, { onDelete: "cascade" }),
    name: text().notNull(),
    relationship: text().$type<FamilyRelationship>().notNull(),
    archivedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "client_family_member_valid",
      sql`length(btrim(${t.name})) between 1 and 120 and ${t.relationship} in ('child', 'partner', 'parent', 'relative', 'friend', 'other')`,
    ),
    index("client_family_member_client_idx").on(t.clientId),
  ],
);
