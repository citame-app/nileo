import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { clientProfile } from "./client";
import { checkout, checkoutRefund } from "./commerce";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { staffProfile } from "./staff";

export type BookingPolicyTerms = {
  enabled: boolean;
  depositKind: "percent" | "fixed";
  depositValue: number;
  holdMinutes: number;
  cancellationWindowMinutes: number;
  lateCancellationBasisPoints: number;
  noShowBasisPoints: number;
  trustedExempt: boolean;
  cloudContinuity?: { hours: number; margin: number; alerts: boolean };
  cloudCashAllowed?: boolean;
  /** Completed visits after which a client counts as trusted; null or absent is manual only. */
  trustedAfterCompleted?: number | null;
};
export const bookingPolicy = pgTable(
  "booking_policy",
  {
    id: integer().primaryKey().default(1),
    terms: jsonb().$type<BookingPolicyTerms>().notNull(),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
  },
  (t) => [check("booking_policy_singleton", sql`${t.id} = 1 and ${t.version} > 0`)],
);
export const bookingProtection = pgTable(
  "booking_protection",
  {
    appointmentId: uuid()
      .primaryKey()
      .references(() => appointment.id),
    checkoutId: uuid()
      .notNull()
      .unique()
      .references(() => checkout.id),
    state: text()
      .$type<
        "pending" | "confirmed" | "waived" | "completed" | "cancelled" | "expired" | "no_show"
      >()
      .notNull(),
    terms: jsonb().$type<BookingPolicyTerms>().notNull(),
    policyVersion: integer().notNull(),
    depositCents: integer().notNull(),
    feeCents: integer().notNull().default(0),
    expiresAt: timestamptz().notNull(),
    cancellationCutoff: timestamptz().notNull(),
    acceptedBy: text().references(() => user.id, { onDelete: "set null" }),
    acceptedAt: timestamptz(),
    waiverReason: text(),
    finalisedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "booking_protection_money_valid",
      sql`${t.depositCents} between 0 and 999999999 and ${t.feeCents} between 0 and ${t.depositCents}`,
    ),
    check(
      "booking_protection_state_valid",
      sql`${t.state} in ('pending','confirmed','waived','completed','cancelled','expired','no_show')`,
    ),
    index("booking_protection_expiry_idx").on(t.state, t.expiresAt),
  ],
);
export const bookingFeeMovement = pgTable(
  "booking_fee_movement",
  {
    id: primaryId(),
    appointmentId: uuid()
      .notNull()
      .references(() => appointment.id),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    refundId: uuid()
      .unique()
      .references(() => checkoutRefund.id),
    amountCents: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("booking_fee_movement_checkout_idx").on(t.checkoutId),
    check("booking_fee_movement_nonzero", sql`${t.amountCents} <> 0`),
  ],
);

/**
 * A late cancellation or no-show fee the deposit did not cover. It stays pending until a
 * counter receipt (`checkoutId`) collects it or someone waives it with a reason.
 */
export const cancellationFee = pgTable(
  "cancellation_fee",
  {
    id: primaryId(),
    appointmentId: uuid()
      .notNull()
      .references(() => appointment.id),
    clientId: uuid()
      .notNull()
      .references(() => clientProfile.id),
    staffId: uuid().references(() => staffProfile.id),
    kind: text().$type<"late_cancellation" | "no_show">().notNull(),
    /** Whole fee under the accepted terms. */
    feeCents: integer().notNull(),
    /** Part kept from the deposit. */
    coveredCents: integer().notNull().default(0),
    /** Part still owed. */
    amountCents: integer().notNull(),
    status: text().$type<"pending" | "waived">().notNull().default("pending"),
    checkoutId: uuid().references(() => checkout.id),
    waiverReason: text(),
    waivedBy: text().references(() => user.id, { onDelete: "set null" }),
    waivedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("cancellation_fee_appointment_unique").on(t.appointmentId),
    check("cancellation_fee_kind_valid", sql`${t.kind} in ('late_cancellation', 'no_show')`),
    check(
      "cancellation_fee_money_valid",
      sql`${t.amountCents} between 1 and 999999999 and ${t.coveredCents} >= 0 and ${t.feeCents} = ${t.coveredCents} + ${t.amountCents}`,
    ),
    check(
      "cancellation_fee_status_valid",
      sql`(${t.status} = 'pending' and ${t.waivedAt} is null) or (${t.status} = 'waived' and ${t.waivedAt} is not null and length(${t.waiverReason}) between 3 and 300)`,
    ),
    index("cancellation_fee_pending_idx")
      .on(t.createdAt)
      .where(sql`${t.status} = 'pending'`),
    index("cancellation_fee_client_idx").on(t.clientId),
    uniqueIndex("cancellation_fee_checkout_unique")
      .on(t.checkoutId)
      .where(sql`${t.checkoutId} is not null`),
  ],
);
