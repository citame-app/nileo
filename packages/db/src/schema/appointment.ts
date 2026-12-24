import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { clientProfile } from "./client";
import { clientFamilyMember } from "./family";
import { createdAt, deletedAt, primaryId, timestamptz, updatedAt } from "./helpers";
import type { AppointmentHomeVisit } from "./home-visit";
import { service } from "./service";
import { serviceCombination } from "./service-combination";
import { staffProfile } from "./staff";

export const appointmentStatus = pgEnum("appointment_status", [
  "booked",
  "completed",
  "cancelled",
  "no_show",
]);

/**
 * `ends_at` includes processing and cleanup. Frozen work windows feed internal staff reservations;
 * migration0037 protects active professional intervals, not the full client-presence span.
 */
export const appointment = pgTable(
  "appointment",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id),
    /** Stable identity shared by the native lines of an imported visit. */
    visitGroupId: uuid(),
    /** Shared by the appointments of a group booking (several people booked together). */
    groupBookingId: uuid(),
    combinationId: uuid().references(() => serviceCombination.id),
    combinationStaffIds: uuid().array(),
    /** Original capacity exception, populated only by the verified Booksy importer. */
    sourceStaffWindow: jsonb().$type<{ staffId: string; startsAt: string; endsAt: string }>(),
    /** Frozen equipment assignment eligible for a historical capacity exception. */
    sourceResourceWindow: jsonb().$type<{ resourceId: string; startsAt: string; endsAt: string }>(),
    startsAt: timestamptz().notNull(),
    endsAt: timestamptz().notNull(),
    status: appointmentStatus().notNull().default("booked"),
    notes: text(),
    requestedStaffId: uuid().references(() => staffProfile.id),
    customerComment: text(),
    /** Who receives the service when the client booked for a family member or friend. */
    attendeeId: uuid().references(() => clientFamilyMember.id, { onDelete: "set null" }),
    /** Name of the attendee when the appointment was booked; survives edits and archiving. */
    attendeeName: text(),
    sourceBusinessMessage: text(),
    /** Why the salon cancelled it (`cancellationReasonSchema`); null for legacy or client cancels. */
    cancellationReason: text().$type<
      "client_request" | "salon_issue" | "staff_unavailable" | "duplicate" | "other"
    >(),
    /** Message to the client sent with the cancellation notice. */
    cancellationNote: text(),
    /** Message to the client sent with the confirmation notice. */
    clientMessage: text(),
    /** Travel to a home visit, blocked before `startsAt` and after `endsAt` in the agenda. */
    travelMinutes: integer().notNull().default(0),
    /** Address and travel fee of a home visit; null for visits at the salon. */
    homeVisit: jsonb().$type<AppointmentHomeVisit>(),
    workWindows: jsonb().$type<{ offsetMinutes: number; endOffsetMinutes: number }[]>(),
    /**
     * Manual confirmation of an online booking: `pending` holds the slot until the salon accepts
     * or rejects it (or `approvalExpiresAt` passes and the worker rejects it).
     */
    approvalState: text().$type<"pending" | "accepted" | "rejected">(),
    approvalExpiresAt: timestamptz(),
    /** Booked by staff over an occupied slot; its professional reservations stay inactive. */
    overbooked: boolean().notNull().default(false),
    /** Optimistic-concurrency counter, incremented on every update. */
    version: integer().notNull().default(1),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    check(
      "appointment_combination_staff_valid",
      sql`(${t.combinationId} is null and ${t.combinationStaffIds} is null) or (
        ${t.combinationId} is not null and ${t.combinationStaffIds} is not null
        and cardinality(${t.combinationStaffIds}) between 1 and 100
        and array_position(${t.combinationStaffIds}, null) is null
        and ${t.staffId} = any(${t.combinationStaffIds})
      )`,
    ),
    check(
      "appointment_cancellation_reason_valid",
      sql`${t.cancellationReason} is null or ${t.cancellationReason} in ('client_request', 'salon_issue', 'staff_unavailable', 'duplicate', 'other')`,
    ),
    check(
      "appointment_cancellation_note_valid",
      sql`${t.cancellationNote} is null or length(${t.cancellationNote}) between 1 and 500`,
    ),
    check(
      "appointment_client_message_valid",
      sql`${t.clientMessage} is null or length(${t.clientMessage}) between 1 and 500`,
    ),
    check(
      "appointment_approval_valid",
      sql`(${t.approvalState} is null or ${t.approvalState} in ('pending', 'accepted', 'rejected')) and (${t.approvalExpiresAt} is null or ${t.approvalState} = 'pending')`,
    ),
    check("appointment_ends_after_starts", sql`${t.endsAt} > ${t.startsAt}`),
    check(
      "appointment_home_visit_valid",
      sql`${t.travelMinutes} between 0 and 180 and (${t.travelMinutes} = 0 or ${t.homeVisit} is not null)`,
    ),
    check(
      "appointment_attendee_valid",
      sql`(${t.attendeeId} is null or ${t.attendeeName} is not null) and (${t.attendeeName} is null or length(btrim(${t.attendeeName})) between 1 and 120)`,
    ),
    index("appointment_staff_starts_idx").on(t.staffId, t.startsAt),
    index("appointment_client_idx").on(t.clientId),
    index("appointment_group_booking_idx")
      .on(t.groupBookingId)
      .where(sql`${t.groupBookingId} is not null`),
    index("appointment_pending_approval_idx")
      .on(t.approvalExpiresAt)
      .where(sql`${t.approvalState} = 'pending'`),
    index("appointment_visit_group_idx")
      .on(t.visitGroupId)
      .where(sql`${t.visitGroupId} is not null`),
    index("appointment_completed_ends_at_idx")
      .on(t.endsAt)
      .where(sql`${t.status} = 'completed' and ${t.deletedAt} is null`),
  ],
);

/** Snapshot of each booked service so later catalog edits do not rewrite history. */
export const appointmentService = pgTable(
  "appointment_service",
  {
    id: primaryId(),
    appointmentId: uuid()
      .notNull()
      .references(() => appointment.id, { onDelete: "cascade" }),
    serviceId: uuid().references(() => service.id, { onDelete: "set null" }),
    position: integer().notNull(),
    name: text().notNull(),
    durationMinutes: integer().notNull(),
    bufferMinutes: integer().notNull(),
    processingStartMinutes: integer(),
    processingMinutes: integer(),
    priceCents: integer().notNull(),
    peakSurchargeCents: integer(),
    sourceUnpriced: boolean().notNull().default(false),
    reviewedPriceCents: integer(),
    priceType: text()
      .$type<"fixed" | "variable" | "hidden" | "free" | "from">()
      .notNull()
      .default("fixed"),
    currency: text().notNull(),
  },
  (t) => [
    check(
      "appointment_service_peak_price_valid",
      sql`${t.peakSurchargeCents} is null or ${t.peakSurchargeCents} between 1 and ${t.priceCents}`,
    ),
    index("appointment_service_appointment_idx").on(t.appointmentId),
    check(
      "appointment_service_reviewed_price_valid",
      sql`${t.reviewedPriceCents} is null or (${t.sourceUnpriced} and ${t.currency} = 'EUR' and ${t.reviewedPriceCents} between 0 and 999999999)`,
    ),
    check(
      "appointment_service_price_type_valid",
      sql`${t.priceType} in ('fixed','variable','hidden','free','from') and (${t.priceType} not in ('variable','free') or ${t.priceCents}=0)`,
    ),
    check(
      "appointment_service_processing_valid",
      sql`(${t.processingStartMinutes} is null and ${t.processingMinutes} is null) or (${t.processingStartMinutes} is not null and ${t.processingMinutes} is not null and ${t.processingStartMinutes}>0 and ${t.processingMinutes}>0 and ${t.processingStartMinutes}+${t.processingMinutes}<${t.durationMinutes})`,
    ),
  ],
);

/** Staff-only annotations. Never serialize into public appointments, sync or SSE payloads. */
export const appointmentContext = pgTable(
  "appointment_context",
  {
    id: primaryId(),
    appointmentId: uuid()
      .notNull()
      .references(() => appointment.id, { onDelete: "cascade" }),
    servicePosition: integer().notNull(),
    requestedStaffId: uuid().references(() => staffProfile.id),
    internalNote: text(),
    customerComment: text(),
    invoiced: boolean(),
    paid: boolean(),
    source: text().notNull().default("citame"),
    sourceRef: text(),
    sourcePaymentUnverified: boolean().notNull().default(false),
    billingVersion: integer().notNull().default(1),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("appointment_context_position_unique").on(t.appointmentId, t.servicePosition),
    unique("appointment_context_source_unique").on(t.source, t.sourceRef),
    check("appointment_context_position_valid", sql`${t.servicePosition} between 0 and 23`),
    check("appointment_context_source_valid", sql`${t.source} in ('citame','booksy')`),
  ],
);
