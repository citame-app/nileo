import { z } from "zod";
import {
  appointmentSchema,
  cancellationReasonSchema,
  clientMessageSchema,
  createAppointmentBaseSchema,
} from "./appointments";
import { appointmentDepositStatusSchema } from "./booking-protection";
import { booksyBillingCapabilitiesSchema, calendarAppointmentSchema } from "./calendar";
import {
  bodyMarkInputSchema,
  careProfileInputSchema,
  clientCareSchema,
  iplSessionInputSchema,
} from "./care";
import { clientEmailChangeSchema } from "./clients";
import { idSchema, instantSchema, LIMITS, localDateSchema, syncGenerationSchema } from "./common";
import { dateShiftRangesSchema } from "./date-shifts";
import {
  createProductSchema,
  productPhotoInputSchema,
  stockMovementSyncPayloadSchema,
  updateProductSchema,
} from "./inventory";
import {
  inventoryBrandLogoInputSchema,
  inventoryClassificationInputSchema,
  inventoryClassificationOrderSchema,
} from "./inventory-classification";
import { purchaseOrderSyncPayloadSchema } from "./inventory-orders";
import { stockReceiptInputSchema, supplierInputSchema } from "./inventory-receipts";
import { stockTransferSyncPayloadSchema, warehouseInputSchema } from "./inventory-warehouses";
import { peakPriceSnapshotSchema } from "./peak-prices";
import { portfolioUploadSchema } from "./portfolio";
import {
  resourceCreateSchema,
  resourceSchema,
  resourceUpdateSchema,
  serviceResourceInputSchema,
} from "./resources";
import {
  reviewedSalonSettingsRequestSchema,
  reviewedSalonSettingsSchema,
  salonResponseSchema,
  updateSalonSettingsRequestSchema,
} from "./salon";
import {
  combinationCreateSchema,
  combinationUpdateSchema,
  serviceCombinationSchema,
} from "./service-combinations";
import { serviceCatalogUpdateSchema } from "./service-options";
import {
  createServiceRequestSchema,
  serviceSchema,
  setServiceStaffRequestSchema,
  updateServiceRequestSchema,
} from "./services";
import { timeOfDaySchema, timeOffSchema, weekdaySchema } from "./staff";

/**
 * Offline sync protocol (ADR 0007, docs/sync-protocol.md). Everything a desktop client sends or
 * receives is defined here; the Rust client implements the same shapes by hand.
 */

export const SYNC_PUSH_MAX_MUTATIONS = 100;
export const SYNC_PULL_LIMIT_DEFAULT = 200;
export const SYNC_PULL_LIMIT_MAX = 500;

/** Client-generated idempotency key. UUIDv7 so ids sort by creation time. */
export const mutationIdSchema = z.uuidv7();

/** Entities announced by pull, by wire name. */
export const syncEntitySchema = z.enum([
  "appointment",
  "client",
  "service",
  "staff",
  "service_staff",
  "working_hours",
  "date_shift",
  "time_off",
  "salon_settings",
  /** One per client: care profile, body marks and IPL sessions (only with `care=1`). */
  "client_care",
]);
export type SyncEntity = z.infer<typeof syncEntitySchema>;

// ---------------------------------------------------------------------------------------------
// Mutations (push)
// ---------------------------------------------------------------------------------------------

const envelope = {
  mutationId: mutationIdSchema,
  /**
   * When the user made the edit, on the device clock. Last-writer-wins kinds compare it with the
   * row's `updatedAt`; the server clamps it to its own clock, so a skewed device cannot win
   * forever. Appointments are server-authoritative and ignore it.
   */
  createdAt: instantSchema,
  /** Front-desk mode: the professional who unlocked the app when the change was made. */
  operatorStaffId: idSchema.optional(),
};

const exactlyOneClient = (value: { clientId?: string; client?: unknown }) =>
  (value.clientId === undefined) !== (value.client === undefined);

const oneChange = (value: Record<string, unknown>) =>
  Object.entries(value).some(([key, v]) => key !== "id" && key !== "staffId" && v !== undefined);

const appointmentCreate = z.object({
  ...envelope,
  kind: z.literal("appointment.create"),
  /** The id is mandatory: offline clients pre-assign it so later mutations can refer to it. */
  payload: createAppointmentBaseSchema.extend({ id: idSchema }).refine(exactlyOneClient, {
    message: "Provide exactly one of clientId or client",
    path: ["clientId"],
  }),
});

const appointmentReschedule = z.object({
  ...envelope,
  kind: z.literal("appointment.reschedule"),
  payload: z
    .object({
      id: idSchema,
      /** The appointment version the device last saw; a stale one is rejected with `conflict`. */
      version: z.number().int().positive(),
      startsAt: instantSchema.optional(),
      staffId: idSchema.optional(),
      notes: z.string().max(LIMITS.notes).optional(),
      override: z.boolean().optional(),
    })
    .refine((v) => v.startsAt !== undefined || v.staffId !== undefined, {
      message: "Provide startsAt and/or staffId",
      path: ["startsAt"],
    }),
});

const appointmentCancel = z.object({
  ...envelope,
  kind: z.literal("appointment.cancel"),
  payload: z.object({
    id: idSchema,
    version: z.number().int().positive(),
    reason: cancellationReasonSchema.optional(),
    note: clientMessageSchema.optional(),
  }),
});

const appointmentSetStatus = z.object({
  ...envelope,
  kind: z.literal("appointment.set_status"),
  payload: z.object({
    id: idSchema,
    version: z.number().int().positive(),
    status: z.enum(["completed", "no_show"]),
    notes: z.string().max(LIMITS.notes).optional(),
  }),
});

const appointmentSetNotes = z.object({
  ...envelope,
  kind: z.literal("appointment.set_notes"),
  payload: z.strictObject({
    id: idSchema,
    version: z.number().int().positive(),
    notes: z.string().max(LIMITS.notes),
  }),
});

const clientCreate = z.object({
  ...envelope,
  kind: z.literal("client.create"),
  payload: z.object({
    id: idSchema,
    name: z.string().trim().min(1).max(LIMITS.name),
    phone: z.string().trim().min(3).max(LIMITS.phone).optional(),
    email: z.email().max(LIMITS.email).optional(),
    notes: z.string().max(LIMITS.notes).optional(),
    /** The profile stands for a visit booked without a client. */
    anonymous: z.literal(true).optional(),
  }),
});

const clientUpdate = z.object({
  ...envelope,
  kind: z.literal("client.update"),
  payload: z
    .object({
      id: idSchema,
      expectedUpdatedAt: instantSchema.optional(),
      emailChange: clientEmailChangeSchema.optional(),
      name: z.string().trim().min(1).max(LIMITS.name).optional(),
      phone: z.string().trim().min(3).max(LIMITS.phone).nullable().optional(),
      notes: z.string().max(LIMITS.notes).nullable().optional(),
    })
    .refine(({ expectedUpdatedAt: _, ...changes }) => oneChange(changes), {
      message: "Provide at least one change",
      path: ["name"],
    }),
});

/** Care record edits: last writer wins per item, an older edit is dropped without a conflict. */
const careProfileSet = z.object({
  ...envelope,
  kind: z.literal("care.profile"),
  payload: careProfileInputSchema.omit({ expectedUpdatedAt: true }).extend({ clientId: idSchema }),
});

const careMarkSave = z.object({
  ...envelope,
  kind: z.literal("care.mark_save"),
  payload: bodyMarkInputSchema
    .omit({ expectedUpdatedAt: true })
    .extend({ clientId: idSchema, id: idSchema }),
});

const careIplSave = z.object({
  ...envelope,
  kind: z.literal("care.ipl_save"),
  payload: iplSessionInputSchema
    .omit({ expectedUpdatedAt: true })
    .extend({ clientId: idSchema, id: idSchema }),
});

const careRemove = <K extends string>(kind: K) =>
  z.object({
    ...envelope,
    kind: z.literal(kind),
    payload: z.object({ clientId: idSchema, id: idSchema }),
  });

const timeOffCreate = z.object({
  ...envelope,
  kind: z.literal("time_off.create"),
  payload: z
    .object({
      id: idSchema,
      staffId: idSchema,
      startsAt: instantSchema,
      endsAt: instantSchema,
      reason: z.string().trim().min(1).max(LIMITS.reason).optional(),
    })
    .refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), {
      message: "`endsAt` must be after `startsAt`",
      path: ["endsAt"],
    }),
});

const timeOffUpdate = z.object({
  ...envelope,
  kind: z.literal("time_off.update"),
  payload: z
    .object({
      id: idSchema,
      staffId: idSchema,
      expectedUpdatedAt: instantSchema.optional(),
      startsAt: instantSchema.optional(),
      endsAt: instantSchema.optional(),
      reason: z.string().trim().min(1).max(LIMITS.reason).nullable().optional(),
    })
    .refine(
      ({ startsAt, endsAt, reason }) =>
        startsAt !== undefined || endsAt !== undefined || reason !== undefined,
      { message: "Provide at least one change", path: ["startsAt"] },
    ),
});

const timeOffDelete = z.object({
  ...envelope,
  kind: z.literal("time_off.delete"),
  payload: z.object({
    id: idSchema,
    staffId: idSchema,
    expectedUpdatedAt: instantSchema.optional(),
  }),
});

const serviceUpdate = z.object({
  ...envelope,
  kind: z.literal("service.update"),
  payload: z
    .object({ id: idSchema, ...updateServiceRequestSchema.shape })
    .refine(oneChange, { message: "Provide at least one change", path: ["name"] }),
});

const serviceCreate = z.object({
  ...envelope,
  kind: z.literal("service.create"),
  payload: z.strictObject({ id: idSchema, service: createServiceRequestSchema }),
});

const serviceConfigure = z.object({
  ...envelope,
  kind: z.literal("service.configure"),
  payload: z
    .strictObject({
      id: idSchema,
      version: z.number().int().positive(),
      service: updateServiceRequestSchema.optional(),
      catalog: serviceCatalogUpdateSchema.optional(),
      assignment: z
        .strictObject({
          staffIds: setServiceStaffRequestSchema.shape.staffIds.max(200),
          reviewedStaffIds: setServiceStaffRequestSchema.shape.staffIds,
          /** Omitted keeps the current prices; a list replaces every own price of the team. */
          staffPrices: setServiceStaffRequestSchema.shape.staffPrices,
        })
        .optional(),
    })
    .refine(
      (value) =>
        value.service !== undefined ||
        value.assignment !== undefined ||
        value.catalog !== undefined,
      { message: "Provide service details, assignments or option terms" },
    ),
});

const serviceStaffReplace = z.object({
  ...envelope,
  kind: z.literal("service.staff_replace"),
  payload: setServiceStaffRequestSchema
    .extend({ id: idSchema, reviewedStaffIds: setServiceStaffRequestSchema.shape.staffIds })
    .strict(),
});

const serviceResources = z.object({
  ...envelope,
  kind: z.literal("service.resources"),
  payload: serviceResourceInputSchema.extend({
    id: idSchema,
    selectionMode: serviceResourceInputSchema.shape.selectionMode.unwrap(),
  }),
});

const resourceCreate = z.object({
  ...envelope,
  kind: z.literal("resource.create"),
  payload: resourceCreateSchema.omit({ idempotencyKey: true }).extend({ id: idSchema }),
});

const resourceUpdate = z.object({
  ...envelope,
  kind: z.literal("resource.update"),
  payload: resourceUpdateSchema.extend({ id: idSchema }),
});

const combinationCreate = z.object({
  ...envelope,
  kind: z.literal("combination.create"),
  payload: combinationCreateSchema.omit({ idempotencyKey: true }).extend({ id: idSchema }),
});

const combinationUpdate = z.object({
  ...envelope,
  kind: z.literal("combination.update"),
  payload: combinationUpdateSchema.extend({ id: idSchema }),
});

const productCreate = z.object({
  ...envelope,
  kind: z.literal("product.create"),
  payload: createProductSchema.omit({ idempotencyKey: true }).extend({ id: idSchema }),
});

const productUpdate = z.object({
  ...envelope,
  kind: z.literal("product.update"),
  payload: z.strictObject({ id: idSchema, changes: updateProductSchema }),
});

const productPhoto = z.object({
  ...envelope,
  kind: z.literal("product.photo"),
  payload: productPhotoInputSchema.extend({ id: idSchema }),
});

const portfolioUpload = z.object({
  ...envelope,
  kind: z.literal("portfolio.upload"),
  payload: portfolioUploadSchema.omit({ generation: true }).extend({ serviceId: idSchema }),
});

const supplierSave = z.object({
  ...envelope,
  kind: z.literal("supplier.save"),
  payload: supplierInputSchema.omit({ generation: true }).extend({ id: idSchema }),
});

const stockReceipt = z.object({
  ...envelope,
  kind: z.literal("stock.receipt"),
  payload: stockReceiptInputSchema
    .omit({ generation: true, idempotencyKey: true })
    .extend({ id: idSchema }),
});

const purchaseOrderWrite = z.object({
  ...envelope,
  kind: z.literal("purchase_order.write"),
  payload: purchaseOrderSyncPayloadSchema,
});

const warehouseSave = z.object({
  ...envelope,
  kind: z.literal("warehouse.save"),
  payload: warehouseInputSchema.omit({ generation: true }).extend({
    id: idSchema.transform((id) => id.toLowerCase()),
  }),
});

const warehouseTransfer = z.object({
  ...envelope,
  kind: z.literal("warehouse.transfer"),
  payload: stockTransferSyncPayloadSchema,
});

const warehouseAdjustment = z.object({
  ...envelope,
  kind: z.literal("warehouse.adjust"),
  payload: stockMovementSyncPayloadSchema,
});

const classificationSave = z.object({
  ...envelope,
  kind: z.literal("inventory.classification_save"),
  payload: inventoryClassificationInputSchema.omit({ generation: true }).extend({
    id: idSchema.transform((id) => id.toLowerCase()),
  }),
});

const brandLogo = z.object({
  ...envelope,
  kind: z.literal("inventory.brand_logo"),
  payload: inventoryBrandLogoInputSchema.omit({ generation: true }).extend({
    id: idSchema.transform((id) => id.toLowerCase()),
  }),
});

const classificationReorder = z.object({
  ...envelope,
  kind: z.literal("inventory.classification_reorder"),
  payload: inventoryClassificationOrderSchema.extend({
    move: z.strictObject({ source: idSchema, anchor: idSchema, after: z.boolean() }),
  }),
});

const staffUpdate = z.object({
  ...envelope,
  kind: z.literal("staff.update"),
  payload: z
    .object({
      id: idSchema,
      displayName: z.string().trim().min(1).max(LIMITS.name).optional(),
      active: z.boolean().optional(),
    })
    .refine(oneChange, { message: "Provide at least one change", path: ["displayName"] }),
});

const settingsUpdate = z.object({
  ...envelope,
  kind: z.literal("settings.update"),
  payload: z.union([reviewedSalonSettingsRequestSchema, updateSalonSettingsRequestSchema]),
});

export const syncMutationSchema = z.discriminatedUnion("kind", [
  appointmentCreate,
  appointmentReschedule,
  appointmentCancel,
  appointmentSetStatus,
  appointmentSetNotes,
  clientCreate,
  clientUpdate,
  timeOffCreate,
  timeOffUpdate,
  timeOffDelete,
  serviceCreate,
  serviceConfigure,
  serviceUpdate,
  serviceStaffReplace,
  serviceResources,
  resourceCreate,
  resourceUpdate,
  combinationCreate,
  combinationUpdate,
  productCreate,
  productUpdate,
  productPhoto,
  portfolioUpload,
  supplierSave,
  stockReceipt,
  purchaseOrderWrite,
  warehouseSave,
  warehouseTransfer,
  warehouseAdjustment,
  classificationSave,
  classificationReorder,
  brandLogo,
  staffUpdate,
  settingsUpdate,
  careProfileSet,
  careMarkSave,
  careRemove("care.mark_delete"),
  careIplSave,
  careRemove("care.ipl_delete"),
]);
export type SyncMutation = z.infer<typeof syncMutationSchema>;
export type SyncMutationKind = SyncMutation["kind"];

export const initialSyncGeneration = "initial";
export { syncGenerationSchema } from "./common";

/**
 * What the server validates first: the envelope only. Each mutation body is then validated on
 * its own, so one malformed mutation is rejected as `invalid` without failing the whole batch.
 */
export const syncPushRequestSchema = z.object({
  /** Stable per-installation identifier; informational (audit and diagnostics). */
  deviceId: z.string().trim().min(1).max(100),
  generation: syncGenerationSchema.optional(),
  mutations: z
    .array(z.object({ mutationId: mutationIdSchema }).loose())
    .min(1)
    .max(SYNC_PUSH_MAX_MUTATIONS),
});
export type SyncPushRequest = z.infer<typeof syncPushRequestSchema>;

/** The fully typed batch a client builds before sending it. */
export const syncPushBatchSchema = z.object({
  deviceId: syncPushRequestSchema.shape.deviceId,
  generation: syncPushRequestSchema.shape.generation,
  mutations: z.array(syncMutationSchema).min(1).max(SYNC_PUSH_MAX_MUTATIONS),
});
export type SyncPushBatch = z.infer<typeof syncPushBatchSchema>;

export const syncRejectReasonSchema = z.enum([
  /** Another appointment already holds the slot (exclusion constraint). */
  "slot_taken",
  /** Outside working hours, during time off, or breaking the notice/advance window. */
  "slot_unavailable",
  "forbidden",
  /** Malformed mutation, unknown kind, or a business rule such as a bad reference. */
  "invalid",
  /** A newer version of the row exists (stale appointment version, or last-writer-wins loss). */
  "conflict",
  "not_found",
  /** The row is in a state that does not allow the change (for example a cancelled appointment). */
  "invalid_state",
  /** A human must complete the current published forms before retrying this proposal. */
  "intake_required",
  "booking_intent_conflict",
]);
export type SyncRejectReason = z.infer<typeof syncRejectReasonSchema>;

export const syncMutationResultSchema = z.discriminatedUnion("status", [
  z.object({
    mutationId: mutationIdSchema,
    status: z.literal("applied"),
    /** Last change seq the mutation wrote; null when it changed nothing. Pull until the cursor reaches it. */
    appliedSeq: z.number().int().min(0).nullable(),
    /** True when this is the stored result of an earlier delivery of the same mutation. */
    replayed: z.boolean(),
  }),
  z.object({
    mutationId: mutationIdSchema,
    status: z.literal("rejected"),
    reason: syncRejectReasonSchema,
    message: z.string(),
    replayed: z.boolean(),
  }),
  z.object({
    mutationId: mutationIdSchema,
    /** Transient failure; nothing was stored. Resend the same mutation with backoff. */
    status: z.literal("retry"),
    message: z.string(),
  }),
]);
export type SyncMutationResult = z.infer<typeof syncMutationResultSchema>;

export const syncPushResponseSchema = z.object({
  /** One result per mutation, in request order. */
  results: z.array(syncMutationResultSchema),
  /** Highest committed seq at the end of the batch. */
  headSeq: z.number().int().min(0),
});
export type SyncPushResponse = z.infer<typeof syncPushResponseSchema>;

// ---------------------------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------------------------

export const syncPullQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(SYNC_PULL_LIMIT_MAX).default(SYNC_PULL_LIMIT_DEFAULT),
  appearance: z.literal("1").optional(),
  catalogColors: z.literal("1").optional(),
  reviewRequests: z.literal("1").optional(),
  portfolio: z.literal("1").optional(),
  intakeViews: z.literal("1").optional(),
  bookingPolicy: z.literal("1").optional(),
  emailDelivery: z.literal("1").optional(),
  marketingViews: z.literal("1").optional(),
  promotionViews: z.literal("1").optional(),
  loyaltyViews: z.literal("1").optional(),
  whatsappDesk: z.literal("1").optional(),
  whatsappSettings: z.literal("1").optional(),
  resourceCatalogue: z.literal("1").optional(),
  resourcePools: z.enum(["full", "delta"]).optional(),
  combinationCatalogue: z.literal("1").optional(),
  messageViews: z.literal("1").optional(),
  combinations: z.enum(["full", "delta"]).optional(),
  fixedCombinationTerms: z.literal("1").optional(),
  bookingCombinations: z.enum(["full", "delta"]).optional(),
  peakPrices: z.enum(["full", "delta"]).optional(),
  peakPriceViews: z.literal("1").optional(),
  inventoryAccess: z.literal("1").optional(),
  ...booksyBillingCapabilitiesSchema.shape,
  clientGroups: z.literal("1").optional(),
  /** Include `client_care` changes (callers with client directory access). */
  care: z.literal("1").optional(),
});
export type SyncPullQuery = z.infer<typeof syncPullQuerySchema>;

export const syncClientSchema = z.object({
  id: idSchema,
  mergedIntoId: idSchema.nullable().optional(),
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  emailEditable: z.boolean().optional(),
  notes: z.string().nullable(),
  controlsVersion: z.number().int().positive().optional(),
  groupNames: z.array(z.string().min(1)).optional(),
  /** Stands for a visit booked without a client: the directory and the pickers leave it out. */
  anonymous: z.literal(true).optional(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export type SyncClient = z.infer<typeof syncClientSchema>;

export const syncServiceSchema = serviceSchema.safeExtend({
  active: z.boolean(),
  version: z.number().int().positive().optional(),
  updatedAt: instantSchema,
});
export type SyncService = z.infer<typeof syncServiceSchema>;

export const syncStaffSchema = z.object({
  maxConcurrent: z.number().int().min(1).max(6).optional(),
  id: idSchema,
  displayName: z.string(),
  active: z.boolean(),
  jobTitle: z.string().optional(),
  /** Absent means shown; hidden professionals start unticked in the calendar filter. */
  calendarVisible: z.boolean().optional(),
  /** Absent means bookable online. */
  onlineBookable: z.boolean().optional(),
  /** Login account; only the owner receives it. */
  userId: z.string().nullable(),
  updatedAt: instantSchema,
});
export type SyncStaff = z.infer<typeof syncStaffSchema>;

export const syncServiceStaffSchema = z.object({
  id: idSchema,
  serviceId: idSchema,
  staffId: idSchema,
});
export type SyncServiceStaff = z.infer<typeof syncServiceStaffSchema>;

export const syncWorkingHoursSchema = z.object({
  id: idSchema,
  staffId: idSchema,
  weekday: weekdaySchema,
  startTime: timeOfDaySchema,
  endTime: timeOfDaySchema,
});
export type SyncWorkingHours = z.infer<typeof syncWorkingHoursSchema>;
export const syncDateShiftSchema = z.object({
  id: idSchema,
  staffId: idSchema,
  date: localDateSchema,
  ranges: dateShiftRangesSchema.nullable(),
  version: z.number().int().positive(),
  updatedAt: instantSchema,
});
export type SyncDateShift = z.infer<typeof syncDateShiftSchema>;

export const syncTimeOffSchema = timeOffSchema.extend({ updatedAt: instantSchema });
export type SyncTimeOff = z.infer<typeof syncTimeOffSchema>;

export const syncSalonSettingsSchema = salonResponseSchema.extend({
  updatedAt: instantSchema,
  ownerConfiguration: reviewedSalonSettingsSchema.nullable().optional(),
});
export type SyncSalonSettings = z.infer<typeof syncSalonSettingsSchema>;

const upsert = <E extends string, S extends z.ZodType>(entity: E, data: S) =>
  z.object({
    seq: z.number().int().min(1),
    entity: z.literal(entity),
    id: z.string(),
    op: z.literal("upsert"),
    data,
  });

const upsertChangeSchema = z.discriminatedUnion("entity", [
  // Optional enrichment for web live notifications; existing clients keep the same fields.
  upsert(
    "appointment",
    appointmentSchema.extend({
      clientName: z.string().optional(),
      depositStatus: appointmentDepositStatusSchema.nullable().optional(),
      combinationStaffIds: z.array(idSchema).min(1).max(100).optional(),
      ...calendarAppointmentSchema.pick({
        billingReviewReasons: true,
        externallySettled: true,
        externalBalance: true,
        importedFromBooksy: true,
        booksyUnpaidConfirmed: true,
        serviceBadges: true,
        resources: true,
      }).shape,
    }),
  ),
  upsert("client", syncClientSchema),
  upsert("service", syncServiceSchema),
  upsert("staff", syncStaffSchema),
  upsert("service_staff", syncServiceStaffSchema),
  upsert("working_hours", syncWorkingHoursSchema),
  upsert("date_shift", syncDateShiftSchema),
  upsert("time_off", syncTimeOffSchema),
  upsert("salon_settings", syncSalonSettingsSchema),
  upsert("client_care", clientCareSchema),
]);

/**
 * A tombstone: the row was deleted, or it is not visible to this caller (anymore). Clients
 * delete their local copy; applying it twice is harmless.
 */
const tombstoneSchema = z.object({
  seq: z.number().int().min(1),
  entity: syncEntitySchema,
  id: z.string(),
  op: z.literal("delete"),
  data: z.null(),
});

export const syncChangeSchema = z.union([upsertChangeSchema, tombstoneSchema]);
export type SyncChange = z.infer<typeof syncChangeSchema>;

export const syncLiveViewSchema = z.enum([
  "commerce",
  "waitlist",
  "inbox",
  "review_requests",
  "portfolio",
  "marketing",
  "promotions",
  "loyalty",
  "intake_forms",
  "intake_records",
  "booking_policy",
  "email_delivery",
  "whatsapp_desk",
  "whatsapp_settings",
  "resource_catalogue",
  "service_combinations",
  "peak_prices",
  "messages",
]);
export type SyncLiveView = z.infer<typeof syncLiveViewSchema>;

export const syncPullResponseSchema = z.object({
  generation: syncGenerationSchema.optional(),
  /** Online views to reload from their permission-scoped endpoints. No row data is included. */
  refresh: z.array(syncLiveViewSchema).optional(),
  /** Configured service colors for upgrading replicas that lacked the color field. */
  viewerThemeId: z.string().optional(),
  catalogColors: z.record(idSchema, z.string().regex(/^#[0-9a-fA-F]{6}$/)).optional(),
  resourcePools: z.array(resourceSchema).max(50).optional(),
  combinations: z.array(serviceCombinationSchema).max(100).optional(),
  bookingCombinations: z.array(serviceCombinationSchema).max(100).optional(),
  bookingCombinationAccess: z.boolean().optional(),
  bookedCombinationTerms: z
    .array(
      z.object({
        appointmentId: idSchema,
        version: z.number().int().positive(),
        combinationId: idSchema,
        staffIds: z.array(idSchema).min(1).max(100),
      }),
    )
    .optional(),
  peakPrices: peakPriceSnapshotSchema.optional(),
  peakPriceAccess: z.boolean().optional(),
  changes: z.array(syncChangeSchema),
  /** Store this and send it as `since` next time. Never decreases. */
  nextCursor: z.number().int().min(0),
  /** True when more changes are already available beyond `nextCursor`: pull again immediately. */
  hasMore: z.boolean(),
  /** Highest committed seq the server could see when it answered. */
  headSeq: z.number().int().min(0),
  /** Time off the current caller can manage: none, every calendar, or their own staff ID. */
  timeOffScope: z.union([z.literal("none"), z.literal("all"), idSchema]).optional(),
  clientDirectory: z.boolean().optional(),
  giftCardsScope: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** Confirms the requested client groups projection for callers with directory access. */
  clientGroups: z.literal(true).optional(),
  /** Confirms the requested care records for callers with client directory access. */
  care: z.literal(true).optional(),
  /** Whether the caller may change care records (client editing permission). */
  careEditable: z.boolean().optional(),
  /** Confirms that the booked-resource projection carries stable resource IDs. */
  bookedResourceIds: z.literal(true).optional(),
  appointmentDepositStatus: z.literal(true).optional(),
  viewerRole: z.enum(["owner", "staff"]).optional(),
  viewerEditCatalogue: z.boolean().optional(),
  viewerEditCalendar: z.boolean().optional(),
  portfolioUploads: z.boolean().optional(),
  viewerWriteInventory: z.boolean().optional(),
  viewerReadInventory: z.boolean().optional(),
  calendarScope: z.union([z.literal("none"), z.literal("all"), idSchema]).optional(),
});
export type SyncPullResponse = z.infer<typeof syncPullResponseSchema>;

/** Payload of the `change` event on `GET /sync/stream`: "something new exists, pull". */
export const syncNudgeSchema = z.object({
  seq: z.number().int().min(0),
  generation: syncGenerationSchema.optional(),
});
export type SyncNudge = z.infer<typeof syncNudgeSchema>;
