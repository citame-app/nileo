import { sql } from "drizzle-orm";
import { check, pgTable, text } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { timestamptz } from "./helpers";

/** The theme each person chose; it follows them between the web and the desktop. */
export const userAppearance = pgTable("user_appearance", {
  userId: text()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  themeId: text().notNull(),
  updatedAt: timestamptz()
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/** Calendar layout each person chose; the web reads it on load (the desktop keeps its own). */
export const userCalendarPreference = pgTable(
  "user_calendar_preference",
  {
    userId: text()
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    defaultView: text().$type<"day" | "week" | "month" | "list" | "resources">().notNull(),
    density: text().$type<"compact" | "normal">().notNull(),
    updatedAt: timestamptz()
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    filters: text(),
  },
  (t) => [
    check(
      "user_calendar_preference_view_valid",
      sql`${t.defaultView} in ('day', 'week', 'month', 'list', 'resources')`,
    ),
    check("user_calendar_preference_density_valid", sql`${t.density} in ('compact', 'normal')`),
  ],
);
