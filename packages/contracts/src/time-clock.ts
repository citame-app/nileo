import { z } from "zod";
import { idSchema, instantSchema, LIMITS, localDateSchema, requiredTextSchema } from "./common";
import { reportQuerySchema } from "./reports";

/**
 * Working-time record (registro de jornada, art. 34.9 Estatuto de los Trabajadores): each
 * professional clocks in and out; managers correct mistakes with a reason that stays audited.
 * Entries are never deleted, so the record can be kept for the four years the law requires.
 */
export const timeClockSourceSchema = z.enum(["web", "desktop", "app", "manual"]);
export type TimeClockSource = z.infer<typeof timeClockSourceSchema>;

export const timeClockEntrySchema = z.object({
  id: idSchema,
  staffId: idSchema,
  staffName: z.string(),
  startedAt: instantSchema,
  endedAt: instantSchema.nullable(),
  /** Whole minutes of a closed entry; null while it is open. */
  minutes: z.number().int().min(0).nullable(),
  source: timeClockSourceSchema,
  note: z.string().nullable(),
  /** Last correction reason, when a manager changed the times. */
  correction: z.string().nullable(),
  version: z.number().int().positive(),
});
export type TimeClockEntry = z.infer<typeof timeClockEntrySchema>;

export const timeClockStatusSchema = z.object({
  /** Null when the account has no staff profile and cannot clock in. */
  staffId: idSchema.nullable(),
  open: timeClockEntrySchema.nullable(),
  /** Minutes recorded today in salon time, including the open entry up to now. */
  todayMinutes: z.number().int().min(0),
  timezone: z.string(),
  /** Whether this account can see and correct everyone's records. */
  canManage: z.boolean(),
});
export type TimeClockStatus = z.infer<typeof timeClockStatusSchema>;

/** Where a professional punched: the web, Nileo Desktop or the Nileo app. */
const deviceSource = z.enum(["web", "desktop", "app"]);
export const timeClockPunchSchema = z.object({
  source: deviceSource,
  note: z.string().trim().max(LIMITS.reason).optional(),
});
export type TimeClockPunch = z.infer<typeof timeClockPunchSchema>;

export const timeClockQuerySchema = reportQuerySchema.safeExtend({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
});
export type TimeClockQuery = z.infer<typeof timeClockQuerySchema>;

export const timeClockTotalSchema = z.object({
  staffId: idSchema,
  staffName: z.string(),
  /** Closed entries started in the period. */
  minutes: z.number().int().min(0),
  /** Salon-local days with at least one entry. */
  days: z.number().int().min(0),
  /** Entries still open; their time is not counted yet. */
  open: z.number().int().min(0),
});
export const timeClockListSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  timezone: z.string(),
  entries: z.array(timeClockEntrySchema),
  totals: z.array(timeClockTotalSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
});
export type TimeClockList = z.infer<typeof timeClockListSchema>;

const span = z
  .object({ startedAt: instantSchema, endedAt: instantSchema.nullable() })
  .refine(
    (value) => value.endedAt === null || Date.parse(value.endedAt) > Date.parse(value.startedAt),
    { message: "The end must be after the start", path: ["endedAt"] },
  )
  .refine(
    (value) =>
      value.endedAt === null ||
      Date.parse(value.endedAt) - Date.parse(value.startedAt) <= 24 * 3_600_000,
    { message: "An entry cannot last more than 24 hours", path: ["endedAt"] },
  );
const reason = requiredTextSchema(LIMITS.reason);
export const timeClockCreateSchema = z
  .object({ staffId: idSchema, startedAt: instantSchema, endedAt: instantSchema, reason })
  .and(span);
export type TimeClockCreate = z.infer<typeof timeClockCreateSchema>;
export const timeClockCorrectionSchema = z
  .object({
    version: z.number().int().positive(),
    startedAt: instantSchema,
    endedAt: instantSchema.nullable(),
    reason,
  })
  .and(span);
export type TimeClockCorrection = z.infer<typeof timeClockCorrectionSchema>;
