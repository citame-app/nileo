import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, text } from "drizzle-orm/pg-core";
import { createdAt, primaryId, updatedAt } from "./helpers";

/**
 * Area the salon travels to for home visits, matched by postcode or postcode prefix
 * (`28` is all of Madrid province, `28013` one postcode). The longest matching prefix wins.
 */
export const homeVisitZone = pgTable(
  "home_visit_zone",
  {
    id: primaryId(),
    name: text().notNull(),
    postcodes: text().array().notNull(),
    feeCents: integer().notNull().default(0),
    /** Blocked in the professional's agenda before and after the visit. */
    travelMinutes: integer().notNull(),
    active: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "home_visit_zone_valid",
      sql`length(btrim(${t.name})) between 1 and 80 and cardinality(${t.postcodes}) between 1 and 200 and ${t.feeCents} between 0 and 100000 and ${t.travelMinutes} between 0 and 180`,
    ),
  ],
);

/** Where and on what terms a home visit was booked; frozen so later zone edits keep history. */
export interface AppointmentHomeVisit {
  address: string;
  postcode: string;
  zoneId: string | null;
  zoneName: string;
  feeCents: number;
}
