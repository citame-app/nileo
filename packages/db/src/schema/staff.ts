import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { chainCentre } from "./chain";
import { createdAt, deletedAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { service } from "./service";

export const staffAccessPreset = pgEnum("staff_access_preset", [
  "manager",
  "receptionist",
  "professional",
  "restricted",
]);

export const staffProfile = pgTable(
  "staff_profile",
  {
    id: primaryId(),
    displayName: text().notNull(),
    /** Login account of this staff member, if any. One account links to at most one profile. */
    userId: text().references(() => user.id, { onDelete: "set null" }),
    active: boolean().notNull().default(true),
    accessPreset: staffAccessPreset().notNull().default("professional"),
    accessVersion: integer().notNull().default(1),
    maxConcurrent: integer().notNull().default(1),
    capacityVersion: integer().notNull().default(1),
    capacityEffectiveAt: timestamptz()
      .notNull()
      .default(sql`'epoch'::timestamptz`),
    /** Last removal's write fence, kept while there is no portrait image. */
    portraitAbsenceVersion: uuid(),
    /** Job title shown in the team list and on the public profile. */
    jobTitle: text(),
    /** Public description shown on the booking page and the public profile. */
    bio: text(),
    /** Shown as a column in the calendar by default. */
    calendarVisible: boolean().notNull().default(true),
    /** Offered to clients in public availability and online booking. */
    onlineBookable: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    unique("staff_profile_user_id_unique").on(t.userId),
    check(
      "staff_capacity_valid",
      sql`${t.maxConcurrent} between 1 and 6 and ${t.capacityVersion}>0`,
    ),
    check(
      "staff_profile_public_text_valid",
      sql`(${t.jobTitle} is null or length(${t.jobTitle}) between 1 and 80) and (${t.bio} is null or length(${t.bio}) between 1 and 1000)`,
    ),
  ],
);

const portraitBytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
});

export const staffPortrait = pgTable("staff_portrait", {
  staffId: uuid()
    .primaryKey()
    .references(() => staffProfile.id, { onDelete: "cascade" }),
  version: uuid().notNull(),
  image: portraitBytes().notNull(),
  published: boolean().notNull().default(false),
});

export const serviceStaff = pgTable(
  "service_staff",
  {
    id: primaryId(),
    serviceId: uuid()
      .notNull()
      .references(() => service.id),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    /** This professional's own price for the service; null charges the catalogue price. */
    priceCents: integer(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [unique("service_staff_unique").on(t.serviceId, t.staffId)],
);

/**
 * Recurring weekly availability in the salon's local time. `weekday` is 0-6 with
 * 0 = Sunday (same as JavaScript's `Date#getDay`). A staff member can have several
 * ranges per weekday (for example a lunch break splits the day).
 */
export const workingHours = pgTable(
  "working_hours",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    weekday: smallint().notNull(),
    startTime: time().notNull(),
    endTime: time().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check("working_hours_weekday_range", sql`${t.weekday} between 0 and 6`),
    check("working_hours_end_after_start", sql`${t.endTime} > ${t.startTime}`),
    index("working_hours_staff_idx").on(t.staffId, t.weekday),
  ],
);

/**
 * A staff member's personal calendar (Google, iCloud or any iCal address) whose busy times
 * become read-only time off. The address is a secret, so it is stored sealed.
 */
export const externalCalendar = pgTable(
  "external_calendar",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    label: text().notNull(),
    sealedUrl: text().notNull(),
    /** Host of the address, shown so people recognise the calendar without the secret. */
    host: text().notNull(),
    lastSyncedAt: timestamptz(),
    lastAttemptAt: timestamptz(),
    lastError: text(),
    busyCount: integer().notNull().default(0),
    /**
     * Set when the busy times come from another centre of the chain, where this professional also
     * works; `sealedUrl` then holds their email there.
     */
    chainCentreId: uuid().references(() => chainCentre.id, { onDelete: "cascade" }),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "external_calendar_valid",
      sql`length(btrim(${t.label})) between 1 and 60 and ${t.busyCount} >= 0`,
    ),
    index("external_calendar_staff_idx").on(t.staffId),
    index("external_calendar_chain_idx")
      .on(t.chainCentreId)
      .where(sql`${t.chainCentreId} is not null`),
    uniqueIndex("external_calendar_chain_staff_unique")
      .on(t.staffId, t.chainCentreId)
      .where(sql`${t.chainCentreId} is not null`),
  ],
);

export const timeOff = pgTable(
  "time_off",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    startsAt: timestamptz().notNull(),
    endsAt: timestamptz().notNull(),
    reason: text(),
    /** Set on busy times copied from an external calendar; they are changed only there. */
    externalCalendarId: uuid().references(() => externalCalendar.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check("time_off_end_after_start", sql`${t.endsAt} > ${t.startsAt}`),
    index("time_off_staff_idx").on(t.staffId, t.startsAt),
    index("time_off_external_idx")
      .on(t.externalCalendarId, t.startsAt)
      .where(sql`${t.externalCalendarId} is not null and ${t.deletedAt} is null`),
  ],
);
