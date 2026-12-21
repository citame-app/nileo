import { z } from "zod";
import { idSchema, instantSchema, localDateSchema } from "./common";

/**
 * Money the online payment provider pays out to the salon's bank. Stripe lists its payouts and
 * the charges, refunds and fees in each one; Redsys and Addon Payments settle through the bank,
 * so the salon reconciles their settlement file by hand ("conciliación manual").
 */
export const payoutModeSchema = z.enum(["provider", "manual", "none"]);
export type PayoutMode = z.infer<typeof payoutModeSchema>;

export const providerPayoutSchema = z.object({
  id: z.string().min(1).max(255),
  amountCents: z.number().int(),
  currency: z.string(),
  /** Provider status, such as paid, pending, in_transit, canceled or failed. */
  status: z.string(),
  arrivalDate: localDateSchema.nullable(),
  createdAt: instantSchema,
  description: z.string().nullable(),
});
export type ProviderPayout = z.infer<typeof providerPayoutSchema>;

export const providerPayoutsSchema = z.object({
  provider: z.enum(["redsys", "stripe", "addon"]).nullable(),
  mode: payoutModeSchema,
  environment: z.enum(["test", "live"]).nullable(),
  balance: z
    .object({ availableCents: z.number().int(), pendingCents: z.number().int() })
    .nullable(),
  payouts: z.array(providerPayoutSchema),
  /** Pass as `after` to read older payouts. */
  nextCursor: z.string().nullable(),
});
export type ProviderPayouts = z.infer<typeof providerPayoutsSchema>;

export const payoutQuerySchema = z.strictObject({
  after: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,255}$/)
    .optional(),
});

/** A Stripe payout id. */
export const payoutIdSchema = z.string().regex(/^po_[A-Za-z0-9]{6,255}$/);

export const payoutTransactionSchema = z.object({
  id: z.string(),
  /** charge, refund, payout, stripe_fee, adjustment… */
  type: z.string(),
  amountCents: z.number().int(),
  feeCents: z.number().int(),
  netCents: z.number().int(),
  createdAt: instantSchema,
  description: z.string().nullable(),
  /** The Citame payment it settles, when it could be matched. */
  paymentId: idSchema.nullable(),
  checkoutId: idSchema.nullable(),
  order: z.string().nullable(),
});
export type PayoutTransaction = z.infer<typeof payoutTransactionSchema>;
export const payoutTransactionsSchema = z.object({
  transactions: z.array(payoutTransactionSchema),
});
export type PayoutTransactions = z.infer<typeof payoutTransactionsSchema>;

/** The bank or provider settlement file (CSV), as text. */
export const SETTLEMENT_CSV_MAX = 1_000_000;
export const settlementImportSchema = z.strictObject({
  csv: z.string().min(1).max(SETTLEMENT_CSV_MAX),
});
export type SettlementImport = z.infer<typeof settlementImportSchema>;

export const settlementRowStatusSchema = z.enum(["matched", "amount_mismatch", "not_found"]);
export const settlementRowSchema = z.object({
  /** 1-based line of the file. */
  line: z.number().int().positive(),
  order: z.string(),
  date: z.string().nullable(),
  amountCents: z.number().int().nullable(),
  status: settlementRowStatusSchema,
  paymentId: idSchema.nullable(),
  checkoutId: idSchema.nullable(),
  paymentAmountCents: z.number().int().nullable(),
  paymentStatus: z.string().nullable(),
});
export type SettlementRow = z.infer<typeof settlementRowSchema>;
export const settlementReconciliationSchema = z.object({
  rows: z.array(settlementRowSchema),
  matched: z.number().int().nonnegative(),
  mismatched: z.number().int().nonnegative(),
  notFound: z.number().int().nonnegative(),
  /** Sum of the amounts read from the file. */
  totalCents: z.number().int(),
  missingTruncated: z.boolean().optional(),
  /** Online payments Citame recorded in the file's dates that the file does not list. */
  missing: z.array(
    z.object({
      paymentId: idSchema,
      checkoutId: idSchema,
      order: z.string(),
      amountCents: z.number().int(),
      createdAt: instantSchema,
    }),
  ),
});
export type SettlementReconciliation = z.infer<typeof settlementReconciliationSchema>;
