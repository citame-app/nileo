import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { staffProfile } from "./staff";

/**
 * Working-time record. One open entry per professional; entries of a professional never
 * overlap (exclusion constraint `staff_time_entry_no_overlap` in migration 0137). Rows are
 * corrected in place with an audited reason and never deleted.
 */
export const staffTimeEntry = pgTable(
  "staff_time_entry",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id, { onDelete: "restrict" }),
    startedAt: timestamptz().notNull(),
    endedAt: timestamptz(),
    source: text().$type<"web" | "desktop" | "app" | "manual">().notNull(),
    note: text(),
    correction: text(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("staff_time_entry_one_open")
      .on(t.staffId)
      .where(sql`${t.endedAt} is null`),
    index("staff_time_entry_started_idx").on(t.startedAt, t.id),
    check("staff_time_entry_source_valid", sql`${t.source} in ('web', 'desktop', 'app', 'manual')`),
  ],
);
