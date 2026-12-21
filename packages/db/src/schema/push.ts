import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { auditLog } from "./audit";
import { user } from "./auth";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { reminderStatus } from "./notification";

export const pushPlatform = pgEnum("push_platform", [
  "ios",
  "android",
  "macos",
  "windows",
  "linux",
]);
export const pushProvider = pgEnum("push_provider", ["fcm", "apns"]);
/** The staff inbox notice kinds (`calendarNoticeKindSchema`). */
export const pushNoticeKind = pgEnum("push_notice_kind", ["new", "rescheduled", "cancelled"]);

/**
 * A staff or owner device of the Nileo app that receives push notifications (ADR 0033). The id
 * comes from the app so a re-registration updates the same row. A token belongs to one device
 * at a time: registering it again (for any user) moves it. `disabled_at` is set when the
 * provider reports the token as unregistered or invalid.
 */
export const pushDevice = pgTable(
  "push_device",
  {
    id: uuid().primaryKey(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    platform: pushPlatform().notNull(),
    provider: pushProvider().notNull(),
    token: text().notNull(),
    /**
     * Linked Nileo app device (a `desktop_device` row of kind app). Not a foreign key: a revoked
     * or deleted link stops the pushes, checked when enqueueing and sending.
     */
    appDeviceId: uuid(),
    locale: text().notNull().$type<"en" | "es-ES">(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastSeenAt: timestamptz().notNull().defaultNow(),
    disabledAt: timestamptz(),
    disabledReason: text(),
  },
  (t) => [
    unique("push_device_token_unique").on(t.provider, t.token),
    index("push_device_user_idx").on(t.userId),
  ],
);

/** Explicit per-kind choices; a missing row means the kind is on. */
export const pushPreference = pgTable(
  "push_preference",
  {
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: pushNoticeKind().notNull(),
    enabled: boolean().notNull(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })],
);

/**
 * Outbox and queue of push deliveries (ADR 0010 pattern): one row per (device, inbox notice),
 * inserted in the transaction that records the notice. The text is rendered when sending, from
 * the current appointment, in the device's language; the row holds ids only.
 */
export const pushJob = pgTable(
  "push_job",
  {
    id: primaryId(),
    deviceId: uuid()
      .notNull()
      .references(() => pushDevice.id, { onDelete: "cascade" }),
    noticeId: uuid()
      .notNull()
      .references(() => auditLog.id, { onDelete: "cascade" }),
    kind: pushNoticeKind().notNull(),
    appointmentId: uuid(),
    scheduledFor: timestamptz().notNull(),
    status: reminderStatus().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    lastError: text(),
    providerMessageId: text(),
    lockedUntil: timestamptz(),
    lockedBy: text(),
    sentAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("push_job_once_per_device").on(t.deviceId, t.noticeId),
    index("push_job_due_idx")
      .on(t.scheduledFor)
      .where(sql`${t.status} in ('pending', 'processing')`),
  ],
);
