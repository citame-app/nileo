import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  pgTable,
  real,
  smallint,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { clientProfile } from "./client";
import { createdAt, deletedAt, timestamptz } from "./helpers";

/** Skin, hair and body type of a client, with general precautions (see docs/client-care.md). */
export const clientCareProfile = pgTable("client_care_profile", {
  clientId: uuid()
    .primaryKey()
    .references(() => clientProfile.id, { onDelete: "cascade" }),
  bodyType: text().notNull().default("female"),
  fitzpatrick: smallint(),
  hairColor: text(),
  alerts: text().notNull().default(""),
  updatedBy: text().references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: timestamptz().notNull().defaultNow(),
});

/** A note pinned on the 3D body: a tattoo, a mole, an area to avoid… */
export const clientBodyMark = pgTable(
  "client_body_mark",
  {
    id: uuid().primaryKey(),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id, { onDelete: "cascade" }),
    region: text().notNull(),
    x: real().notNull(),
    y: real().notNull(),
    z: real().notNull(),
    kind: text().notNull(),
    label: text().notNull(),
    note: text().notNull().default(""),
    avoidIpl: boolean().notNull().default(false),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    updatedBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamptz().notNull().defaultNow(),
    deletedAt: deletedAt(),
  },
  (t) => [
    index("client_body_mark_active_client_idx")
      .on(t.clientId)
      .where(sql`${t.deletedAt} is null`),
  ],
);

/** One IPL session on one body region, with the parameters used. */
export const clientIplSession = pgTable(
  "client_ipl_session",
  {
    id: uuid().primaryKey(),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id, { onDelete: "cascade" }),
    appointmentId: uuid().references(() => appointment.id, { onDelete: "set null" }),
    performedOn: date().notNull(),
    region: text().notNull(),
    fitzpatrick: smallint(),
    hairColor: text(),
    filterNm: integer(),
    fluenceTenths: integer(),
    pulseTenths: integer(),
    shots: integer(),
    reaction: text().notNull().default("none"),
    nextWeeks: smallint(),
    notes: text().notNull().default(""),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    updatedBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamptz().notNull().defaultNow(),
    deletedAt: deletedAt(),
  },
  (t) => [
    index("client_ipl_session_active_client_idx")
      .on(t.clientId, t.performedOn)
      .where(sql`${t.deletedAt} is null`),
  ],
);
