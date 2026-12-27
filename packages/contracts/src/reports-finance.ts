import { z } from "zod";
import { idSchema, localDateSchema } from "./common";
import { reportQuerySchema } from "./reports";

const count = z.number().int().min(0);
const cents = z.number().int();

/* Fiscal report by VAT rate -------------------------------------------------------------- */

/** Where the figures come from: issued invoices, settled receipts that were never invoiced, or both. */
export const reportFiscalSourceSchema = z.enum(["invoices", "receipts", "mixed", "none"]);
export type ReportFiscalSource = z.infer<typeof reportFiscalSourceSchema>;
/** F1 full, F2 simplified, R1/R5 rectifying; receipts when not invoiced. */
export const reportFiscalDocumentKindSchema = z.enum([
  "F1",
  "F2",
  "R1",
  "R5",
  "receipt",
  "receipt_refund",
]);
export type ReportFiscalDocumentKind = z.infer<typeof reportFiscalDocumentKindSchema>;
const fiscalAmounts = z.object({
  /** Taxable base (amount without VAT); negative for corrections. */
  baseCents: cents,
  taxCents: cents,
  /** Base plus VAT. */
  totalCents: cents,
  /** Documents with at least one line at this rate. */
  documents: count,
});
export const reportFiscalRateSchema = fiscalAmounts.extend({
  taxBasisPoints: z.number().int().min(0).max(10000),
});
export type ReportFiscalRate = z.infer<typeof reportFiscalRateSchema>;
export const reportFiscalSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  timezone: z.string(),
  source: reportFiscalSourceSchema,
  /** Highest rate first. */
  rates: z.array(reportFiscalRateSchema),
  byKind: z.array(fiscalAmounts.extend({ kind: reportFiscalDocumentKindSchema })),
  totals: fiscalAmounts,
  /** Full invoices (F3) issued to replace simplified ones: the sale already counts once. */
  replacements: count,
});
export type ReportFiscal = z.infer<typeof reportFiscalSchema>;

/* Twelve-month trend with a forecast for the current month ---------------------------------- */

export const reportTrendQuerySchema = z.object({
  /** Last month of the window (salon time); the current month by default. */
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  staffId: idSchema.optional(),
});
export type ReportTrendQuery = z.infer<typeof reportTrendQuerySchema>;
export const reportTrendMonthSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  /** Appointments that were not cancelled (booked, completed and no-shows). */
  appointments: count,
  completed: count,
  /** External collections net of refunds (EUR); null without access to financial reports. */
  netCollectedCents: cents.nullable(),
});
export type ReportTrendMonth = z.infer<typeof reportTrendMonthSchema>;
export const reportTrendForecastSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  /** Appointments held so far this month plus those still booked until its end. */
  appointments: count,
  /** Collected so far plus the value of the appointments still booked this month. */
  netCollectedCents: cents.nullable(),
  bookedValueCents: cents.nullable(),
  /** Booked appointments whose final price is still unknown, left out of the value. */
  pendingPriceAppointments: count,
});
export type ReportTrendForecast = z.infer<typeof reportTrendForecastSchema>;
export const reportTrendSchema = z.object({
  timezone: z.string(),
  months: z.array(reportTrendMonthSchema).length(12),
  /** Present when the window ends in the current month. */
  forecast: reportTrendForecastSchema.nullable(),
});
export type ReportTrend = z.infer<typeof reportTrendSchema>;

/* Tips per professional --------------------------------------------------------------------- */

export const reportTipsRowSchema = z.object({
  /** The receipt's professional; null when the receipt has none. */
  staffId: idSchema.nullable(),
  displayName: z.string().nullable(),
  tipsCents: count,
  /** Receipts with a tip. */
  receipts: count,
  averageCents: count,
});
export type ReportTipsRow = z.infer<typeof reportTipsRowSchema>;
export const reportTipsSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  totalCents: count,
  receipts: count,
  rows: z.array(reportTipsRowSchema),
});
export type ReportTips = z.infer<typeof reportTipsSchema>;

/* Income per professional and payment method ---------------------------------------------- */

export const reportStaffMethodSchema = z.object({
  method: z.string(),
  /** Name of a counter method the salon added; null for the built-in ones. */
  methodLabel: z.string().nullable(),
  netCents: z.number().int(),
});
export const reportStaffMethodsRowSchema = z.object({
  /** Null when neither the receipt nor the line names a professional. */
  staffId: idSchema.nullable(),
  displayName: z.string().nullable(),
  totalCents: z.number().int(),
  /** Collected minus refunded, one amount per entry of `methods`, in the same order. */
  netCents: z.array(z.number().int()),
});
export const reportStaffMethodsSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  totalCents: z.number().int(),
  methods: z.array(reportStaffMethodSchema),
  rows: z.array(reportStaffMethodsRowSchema),
});
export type ReportStaffMethods = z.infer<typeof reportStaffMethodsSchema>;

/* Clients at risk ------------------------------------------------------------------------- */

/** A client is at risk when the time since the last visit exceeds this multiple of their average interval. */
export const CLIENT_AT_RISK_FACTOR = 1.5;
export const CLIENT_AT_RISK_MIN_VISITS = 2;
export const REPORT_AT_RISK_LIMIT = 500;
export const reportClientAtRiskSchema = z.object({
  clientId: idSchema,
  name: z.string(),
  visits: count,
  firstVisit: localDateSchema,
  lastVisit: localDateSchema,
  averageIntervalDays: z.number().min(0),
  daysSinceLastVisit: count,
  /** Days beyond the expected return date (average interval × factor). */
  overdueDays: count,
});
export type ReportClientAtRisk = z.infer<typeof reportClientAtRiskSchema>;
export const reportWaitlistLeadSchema = z.object({
  entryId: idSchema,
  clientId: idSchema,
  name: z.string(),
  serviceNames: z.array(z.string()),
  fromDate: localDateSchema,
  toDate: localDateSchema,
  state: z.enum(["waiting", "offered", "expired", "unavailable"]),
  createdAt: z.iso.datetime(),
});
export type ReportWaitlistLead = z.infer<typeof reportWaitlistLeadSchema>;
export const reportClientsAtRiskSchema = z.object({
  asOf: localDateSchema,
  factor: z.number().positive(),
  minVisits: z.number().int().positive(),
  clients: z.array(reportClientAtRiskSchema),
  clientsTotal: count,
  waitlist: z.array(reportWaitlistLeadSchema),
  waitlistTotal: count,
});
export type ReportClientsAtRisk = z.infer<typeof reportClientsAtRiskSchema>;

/* Discounts --------------------------------------------------------------------------------- */

/** manual includes the client's personal discount; code is a promotion applied with a code. */
export const reportDiscountSourceSchema = z.enum([
  "manual",
  "promotion",
  "code",
  "points",
  "membership",
]);
export type ReportDiscountSource = z.infer<typeof reportDiscountSourceSchema>;
const discountAmounts = z.object({ amountCents: count, count });
export const reportDiscountsSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  totalCents: count,
  /** Settled receipts with a discount. */
  receipts: count,
  bySource: z.array(discountAmounts.extend({ source: reportDiscountSourceSchema })),
  byPromotion: z.array(
    discountAmounts.extend({
      source: reportDiscountSourceSchema,
      name: z.string(),
      code: z.string().nullable(),
    }),
  ),
  byStaff: z.array(
    discountAmounts.extend({ staffId: idSchema.nullable(), displayName: z.string().nullable() }),
  ),
  byItem: z.array(
    discountAmounts.extend({
      kind: z.string(),
      itemId: idSchema.nullable(),
      name: z.string(),
    }),
  ),
});
export type ReportDiscounts = z.infer<typeof reportDiscountsSchema>;

/* Receivables ------------------------------------------------------------------------------- */

export const receivableBuckets = ["0_30", "31_60", "61_90", "over_90"] as const;
export const receivableBucketSchema = z.enum(receivableBuckets);
export type ReceivableBucket = z.infer<typeof receivableBucketSchema>;
export function receivableBucketOf(ageDays: number): ReceivableBucket {
  if (ageDays <= 30) return "0_30";
  if (ageDays <= 60) return "31_60";
  if (ageDays <= 90) return "61_90";
  return "over_90";
}
export const reportReceivableRowSchema = z.object({
  kind: z.enum(["appointment", "cancellation_fee"]),
  id: idSchema,
  appointmentId: idSchema,
  clientId: idSchema,
  clientName: z.string(),
  staffId: idSchema.nullable(),
  /** Local date of the appointment the amount comes from. */
  date: localDateSchema,
  ageDays: count,
  bucket: receivableBucketSchema,
  /** Null while the final price is unknown. */
  amountCents: count.nullable(),
  description: z.string(),
});
export type ReportReceivableRow = z.infer<typeof reportReceivableRowSchema>;
export const reportReceivablesSchema = z.object({
  asOf: localDateSchema,
  from: localDateSchema,
  to: localDateSchema,
  totalCents: count,
  unknownAmounts: count,
  buckets: z.array(z.object({ bucket: receivableBucketSchema, amountCents: count, items: count })),
  rows: z.array(reportReceivableRowSchema),
});
export type ReportReceivables = z.infer<typeof reportReceivablesSchema>;

/** Same filters as the summary; only past dates count for receivables. */
export const reportFinanceQuerySchema = reportQuerySchema;
