import { z } from "zod";
import { bookingPriceSchema, bookingPromotionReviewSchema } from "./booking-promotions";
import { bookingProtectionSchema } from "./booking-protection";
import {
  idSchema,
  instantSchema,
  LIMITS,
  pageInfoSchema,
  pageSchema,
  pageSizeSchema,
  syncGenerationSchema,
} from "./common";
import { appointmentAttendeeSchema } from "./family";
import { appointmentHomeVisitSchema, homeVisitRequestSchema } from "./home-visits";
import { intakeBookingShape } from "./intake";
import { peakPriceReviewSchema } from "./peak-prices";
import { fixedCombinationReviewSchema } from "./service-combinations";
import { servicePriceTypeSchema } from "./service-pricing";
import { processingTimeSchema, workWindowSchema } from "./staff-capacity";

export const appointmentStatusSchema = z.enum(["booked", "completed", "cancelled", "no_show"]);
export type AppointmentStatus = z.infer<typeof appointmentStatusSchema>;

/** Why the salon cancelled an appointment. Clients cancelling their own booking give none. */
export const cancellationReasonSchema = z.enum([
  "client_request",
  "salon_issue",
  "staff_unavailable",
  "duplicate",
  "other",
]);
export type CancellationReason = z.infer<typeof cancellationReasonSchema>;

/** Longest message to the client sent with a cancellation or confirmation notice. */
export const CLIENT_MESSAGE_MAX = 500;
/** A message to the client: trimmed, never blank. */
export const clientMessageSchema = z.string().trim().min(1).max(CLIENT_MESSAGE_MAX);

export const appointmentCancellationSchema = z.object({
  reason: cancellationReasonSchema.nullable(),
  /** Sent to the client with the cancellation notice. */
  note: z.string().nullable(),
});
export type AppointmentCancellation = z.infer<typeof appointmentCancellationSchema>;

/**
 * Manual confirmation of an online booking. `pending` holds the slot until the salon accepts or
 * rejects it; `rejected` bookings are cancelled. Shown to people as "pendiente de confirmar".
 */
export const approvalStateSchema = z.enum(["pending", "accepted", "rejected"]);
export type ApprovalState = z.infer<typeof approvalStateSchema>;

export const appointmentServiceSchema = z
  .object({
    serviceId: idSchema.nullable(),
    name: z.string(),
    durationMinutes: z.number().int().nonnegative(),
    bufferMinutes: z.number().int().min(0),
    processing: processingTimeSchema.optional(),
    priceCents: z.number().int().min(0),
    peakSurchargeCents: z.number().int().positive().optional(),
    /** Imported rows may explicitly lack a quoted amount; never treat these as free. */
    sourceUnpriced: z.literal(true).optional(),
    priceDisplayLabel: z.string().optional(),
    priceType: servicePriceTypeSchema.optional(),
    currency: z.string().length(3),
  })
  .refine((s) => !["variable", "free"].includes(s.priceType ?? "fixed") || s.priceCents === 0, {
    message: "An unknown or free price has no fixed charge",
    path: ["priceCents"],
  })
  .refine(
    (s) =>
      !s.processing || s.processing.startsAfterMinutes + s.processing.minutes < s.durationMinutes,
    { message: "Processing requires final hands-on work", path: ["processing"] },
  );

export const appointmentSchema = z.object({
  /** Immutable import consultation; actions stay disabled in every appointment view. */
  sourceCopy: z
    .object({
      system: z.literal("booksy"),
      businessId: z.string(),
      groupRef: z.string(),
      itemRef: z.string(),
      capturedAt: instantSchema,
      readOnly: z.literal(true),
    })
    .optional(),
  id: idSchema,
  visitGroupId: idSchema.optional(),
  /** Shared by the appointments of a group booking (several people booked together). */
  groupBookingId: idSchema.optional(),
  /** Present when the booking needed (or needs) the salon's confirmation. */
  approvalState: approvalStateSchema.optional(),
  /** When a pending booking is rejected automatically; absent when it never expires. */
  approvalExpiresAt: instantSchema.optional(),
  /** Staff booked it over an occupied slot after confirming the overlap. */
  overbooked: z.literal(true).optional(),
  itineraryId: idSchema.optional(),
  combinationId: idSchema.optional(),
  staffId: idSchema,
  clientId: idSchema,
  /** Set when the client booked for a family member or friend. */
  attendee: appointmentAttendeeSchema.nullable().optional(),
  /** Set for visits at the client's home; `startsAt` is when the professional arrives. */
  homeVisit: appointmentHomeVisitSchema.nullable().optional(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  status: appointmentStatusSchema,
  notes: z.string().nullable(),
  /** Present on a cancelled appointment when the salon gave a reason or a note. */
  cancellation: appointmentCancellationSchema.optional(),
  /** Message to the client sent with the confirmation. */
  clientMessage: z.string().optional(),
  version: z.number().int().positive(),
  services: z.array(appointmentServiceSchema),
  workWindows: z.array(workWindowSchema).max(48).optional(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  protection: bookingProtectionSchema.nullable().optional(),
  bookingPrice: bookingPriceSchema.optional(),
  series: z
    .object({
      id: idSchema,
      position: z.number().int().nonnegative(),
      count: z.number().int().positive(),
    })
    .optional(),
});

export type Appointment = z.infer<typeof appointmentSchema>;

export const inlineClientSchema = z
  .object({
    name: z.string().min(1).max(LIMITS.name),
    phone: z.string().min(3).max(LIMITS.phone).optional(),
    email: z.email().max(LIMITS.email).optional(),
    /** Nobody was written down. `name` is only the label the calendar shows. */
    anonymous: z.literal(true).optional(),
  })
  .refine((client) => !client.anonymous || (!client.phone && !client.email), {
    message: "A booking without a client carries no contact data",
    path: ["anonymous"],
  });

/**
 * Booking fields without the client identity. Clients book for themselves, so the server pins
 * their profile and the payload carries neither `clientId` nor `client`.
 */
export const createAppointmentBaseSchema = z.object({
  /** Staff adjustment to this visit only, excluding final cleanup. */
  lastServiceMinutes: z.number().int().min(1).max(1440).optional(),
  ...intakeBookingShape,
  /** Optional client-generated UUID (v7) so offline clients can pre-assign ids. */
  id: idSchema.optional(),
  staffId: idSchema,
  professionalPreference: z.enum(["specific", "any"]).optional(),
  combination: fixedCombinationReviewSchema.optional(),
  serviceIds: z.array(idSchema).min(1).max(24),
  /** Optional compatibility fence: reject changed reviewed catalog terms before creating a visit. */
  serviceQuotes: z
    .record(idSchema, z.string().regex(/^[a-f0-9]{64}$/))
    .refine((quotes) => Object.keys(quotes).length >= 1 && Object.keys(quotes).length <= 24, {
      message: "Review quotes for 1 to 24 services",
    })
    .optional(),
  startsAt: instantSchema,
  clientId: idSchema.optional(),
  client: inlineClientSchema.optional(),
  /** A family member of the booking client who receives the service. */
  attendeeId: idSchema.optional(),
  /** Book at the client's home; every service must allow it and the postcode be covered. */
  homeVisit: homeVisitRequestSchema.optional(),
  notes: z.string().max(LIMITS.notes).optional(),
  /** Staff and owners only: a message to the client, included in the confirmation notice. */
  clientMessage: clientMessageSchema.optional(),
  /**
   * Staff and owners only: book inside the minimum-notice window. It never bypasses working
   * hours, time off or the maximum advance window, and the use is audited.
   */
  override: z.boolean().optional(),
  /**
   * Staff and owners with the `overbook` permission only: book even though the professional has
   * no capacity left ("Reservar igualmente"). Working hours and time off still apply; audited.
   */
  overbook: z.boolean().optional(),
  protectionAcceptedVersion: z.number().int().positive().optional(),
  protectionAcceptedTotalCents: z.number().int().min(0).max(999999999).optional(),
  protectionAcceptedDepositCents: z.number().int().min(0).max(999999999).optional(),
  priceTermsAccepted: z.boolean().optional(),
  peakPriceReview: peakPriceReviewSchema.optional(),
  protectionWaiverReason: z.string().trim().min(8).max(300).optional(),
  promotion: bookingPromotionReviewSchema.optional(),
});

/** Staff and owners must say who the appointment is for: exactly one of `clientId` / `client`. */
export const createAppointmentRequestSchema = createAppointmentBaseSchema.refine(
  (value) => (value.clientId === undefined) !== (value.client === undefined),
  {
    message: "Provide exactly one of clientId or client",
    path: ["clientId"],
  },
);

export type CreateAppointmentRequest = z.infer<typeof createAppointmentRequestSchema>;

export const desktopBookingRequestSchema = createAppointmentRequestSchema.safeExtend({
  id: idSchema,
  desktopGeneration: syncGenerationSchema,
  serviceQuotes: createAppointmentBaseSchema.shape.serviceQuotes.unwrap(),
  intakeReviewHash: intakeBookingShape.intakeReviewHash.unwrap(),
});

/** Statuses a caller may move an appointment to; "booked" is only ever the starting point. */
export const appointmentTransitionSchema = z.enum(["completed", "no_show", "cancelled"]);
export type AppointmentTransition = z.infer<typeof appointmentTransitionSchema>;

/**
 * One request does one thing: change the status (see ADR 0004 for who may and when), or move
 * the appointment (`startsAt` / `staffId`), optionally with notes. `override` skips only the
 * minimum-notice rule of a move and is for staff and owners.
 */
export const updateAppointmentRequestSchema = z
  .object({
    /** The version the caller last saw; the update fails with 409 if it is stale. */
    version: z.number().int().positive(),
    status: appointmentTransitionSchema.optional(),
    startsAt: instantSchema.optional(),
    staffId: idSchema.optional(),
    notes: z.string().max(LIMITS.notes).optional(),
    override: z.boolean().optional(),
    /** Staff with the `overbook` permission only: move it over an occupied slot. */
    overbook: z.boolean().optional(),
    /** Staff and owners only, with `status: "cancelled"`. */
    cancellationReason: cancellationReasonSchema.optional(),
    /** Staff and owners only, with `status: "cancelled"`: sent to the client with the notice. */
    cancellationNote: clientMessageSchema.optional(),
  })
  .refine(
    (value) =>
      value.status === "cancelled" ||
      (value.cancellationReason === undefined && value.cancellationNote === undefined),
    { message: "A cancellation reason goes with a cancellation", path: ["cancellationReason"] },
  )
  .refine(
    (value) =>
      value.status !== undefined ||
      value.startsAt !== undefined ||
      value.staffId !== undefined ||
      value.notes !== undefined,
    { message: "Provide at least one change", path: ["status"] },
  )
  .refine(
    (value) =>
      value.status === undefined || (value.startsAt === undefined && value.staffId === undefined),
    { message: "A status change cannot be combined with rescheduling", path: ["status"] },
  );

export type UpdateAppointmentRequest = z.infer<typeof updateAppointmentRequestSchema>;

export const APPOINTMENT_PAGE_SIZE_DEFAULT = 50;
export const APPOINTMENT_PAGE_SIZE_MAX = 200;

/** Comma-separated statuses from a query string, for example `booked,completed`. */
const statusFilterSchema = z
  .string()
  .transform((value) => value.split(",").filter((part) => part.length > 0))
  .pipe(
    z
      .array(appointmentStatusSchema)
      .min(1)
      .refine((statuses) => new Set(statuses).size === statuses.length, {
        message: "status values must be unique",
      }),
  );

/**
 * Paging and the status filter are optional: without them the endpoint behaves as before, with
 * the default page size applied by the service (see `APPOINTMENT_PAGE_SIZE_DEFAULT`).
 */
export const appointmentListQuerySchema = z
  .object({
    from: instantSchema,
    to: instantSchema,
    staffId: idSchema.optional(),
    status: statusFilterSchema.optional(),
    page: pageSchema.optional(),
    pageSize: pageSizeSchema(APPOINTMENT_PAGE_SIZE_MAX).optional(),
  })
  .refine((value) => Date.parse(value.to) > Date.parse(value.from), {
    message: "`to` must be after `from`",
    path: ["to"],
  });

export type AppointmentListQuery = z.infer<typeof appointmentListQuerySchema>;

export const listAppointmentsResponseSchema = pageInfoSchema.extend({
  appointments: z.array(appointmentSchema),
});
export type ListAppointmentsResponse = z.infer<typeof listAppointmentsResponseSchema>;

/** Most people in one group booking. */
export const GROUP_BOOKING_MAX = 8;

/** One person of a group booking: who comes, with whom and for what. */
export const groupBookingGuestSchema = z
  .object({
    /** Optional client-generated id of this guest's appointment. */
    id: idSchema.optional(),
    clientId: idSchema.optional(),
    client: inlineClientSchema.optional(),
    staffId: idSchema,
    serviceIds: z.array(idSchema).min(1).max(24),
    notes: z.string().max(LIMITS.notes).optional(),
  })
  .refine((value) => (value.clientId === undefined) !== (value.client === undefined), {
    message: "Provide exactly one of clientId or client",
    path: ["clientId"],
  });
export type GroupBookingGuest = z.infer<typeof groupBookingGuestSchema>;

/**
 * `POST /appointments/group`: several people booked together at the same time. Every guest gets
 * an ordinary appointment; all of them share `id` as their `groupBookingId`. Staff only.
 */
export const groupBookingRequestSchema = z
  .object({
    /** The group id, also the idempotency key: repeating the request returns the same group. */
    id: idSchema,
    startsAt: instantSchema,
    guests: z.array(groupBookingGuestSchema).min(2).max(GROUP_BOOKING_MAX),
    clientMessage: clientMessageSchema.optional(),
    override: z.boolean().optional(),
    overbook: z.boolean().optional(),
  })
  .refine(
    (value) => {
      const ids = value.guests.flatMap((guest) => (guest.id ? [guest.id] : []));
      return new Set(ids).size === ids.length;
    },
    { message: "Guest appointment ids must be unique", path: ["guests"] },
  );
export type GroupBookingRequest = z.infer<typeof groupBookingRequestSchema>;

export const groupBookingResponseSchema = z.object({
  groupBookingId: idSchema,
  appointments: z.array(appointmentSchema.extend({ clientName: z.string().optional() })).min(1),
});
export type GroupBookingResponse = z.infer<typeof groupBookingResponseSchema>;

/** `POST /appointments/:id/approval`: the salon accepts or rejects a pending online booking. */
export const approvalDecisionSchema = z.object({
  version: z.number().int().positive(),
  decision: z.enum(["accept", "reject"]),
  /** Sent to the client with the confirmation or the rejection notice. */
  message: clientMessageSchema.optional(),
});
export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

/** One online booking waiting for the salon's confirmation. */
export const pendingApprovalSchema = z.object({
  id: idSchema,
  version: z.number().int().positive(),
  staffId: idSchema,
  staffName: z.string(),
  clientId: idSchema,
  clientName: z.string(),
  startsAt: instantSchema,
  endsAt: instantSchema,
  serviceNames: z.array(z.string()),
  customerComment: z.string().nullable(),
  /** When it is rejected automatically; null when it waits until someone decides. */
  expiresAt: instantSchema.nullable(),
  createdAt: instantSchema,
});
export type PendingApproval = z.infer<typeof pendingApprovalSchema>;

/** `GET /appointments/pending-approvals`, soonest first. */
export const pendingApprovalsResponseSchema = z.object({
  entries: z.array(pendingApprovalSchema),
  total: z.number().int().nonnegative(),
});
export type PendingApprovalsResponse = z.infer<typeof pendingApprovalsResponseSchema>;

/**
 * Whether a client may still reschedule an appointment online: `minHours` is the salon's
 * minimum notice (`clientRescheduleMinHours`); null means no limit beyond the start time.
 */
export function clientCanReschedule(
  startsAt: string | Date,
  minHours: number | null | undefined,
  now: Date = new Date(),
): boolean {
  const start = typeof startsAt === "string" ? Date.parse(startsAt) : startsAt.getTime();
  return start - now.getTime() > (minHours ?? 0) * 3_600_000;
}
