import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { checkout, checkoutLine } from "./commerce";
import { createdAt, primaryId, updatedAt } from "./helpers";
import { staffProfile } from "./staff";
export const appointmentDirectCost = pgTable(
  "appointment_direct_cost",
  {
    appointmentId: uuid()
      .primaryKey()
      .references(() => appointment.id),
    labourCents: integer(),
    materialsCents: integer(),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "appointment_direct_cost_valid",
      sql`(${t.labourCents} is null or ${t.labourCents} between 0 and 999999999)
        and (${t.materialsCents} is null or ${t.materialsCents} between 0 and 999999999)
        and ${t.version} > 0`,
    ),
  ],
);
export const commissionPolicy = pgTable(
  "commission_policy",
  {
    staffId: uuid()
      .primaryKey()
      .references(() => staffProfile.id),
    /** Null rates follow the team default in `commission_default`. */
    serviceBasisPoints: integer(),
    productBasisPoints: integer(),
    giftCardBasisPoints: integer(),
    packageBasisPoints: integer(),
    membershipBasisPoints: integer(),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "commission_policy_rates_valid",
      sql`coalesce(${t.serviceBasisPoints}, 0) between 0 and 10000 and coalesce(${t.productBasisPoints}, 0) between 0 and 10000 and coalesce(${t.giftCardBasisPoints}, 0) between 0 and 10000 and coalesce(${t.packageBasisPoints}, 0) between 0 and 10000 and coalesce(${t.membershipBasisPoints}, 0) between 0 and 10000 and ${t.version} > 0`,
    ),
  ],
);
/** Team-wide commission rates; each professional may override any of them. */
export const commissionDefault = pgTable(
  "commission_default",
  {
    id: integer().primaryKey().default(1),
    serviceBasisPoints: integer().notNull().default(0),
    productBasisPoints: integer().notNull().default(0),
    giftCardBasisPoints: integer().notNull().default(0),
    packageBasisPoints: integer().notNull().default(0),
    membershipBasisPoints: integer().notNull().default(0),
    version: integer().notNull().default(1),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("commission_default_singleton", sql`${t.id} = 1 and ${t.version} > 0`),
    check(
      "commission_default_rates_valid",
      sql`${t.serviceBasisPoints} between 0 and 10000 and ${t.productBasisPoints} between 0 and 10000 and ${t.giftCardBasisPoints} between 0 and 10000 and ${t.packageBasisPoints} between 0 and 10000 and ${t.membershipBasisPoints} between 0 and 10000`,
    ),
  ],
);
export const commissionAccrual = pgTable(
  "commission_accrual",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    checkoutLineId: uuid()
      .notNull()
      .references(() => checkoutLine.id)
      .unique(),
    basisCents: integer().notNull(),
    rateBasisPoints: integer().notNull(),
    earnedCents: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("commission_accrual_staff_created_idx").on(t.staffId, t.createdAt),
    index("commission_accrual_checkout_idx").on(t.checkoutId),
    check(
      "commission_accrual_money_valid",
      sql`${t.basisCents} between 0 and 999999999 and ${t.rateBasisPoints} between 0 and 10000 and ${t.earnedCents} between 0 and ${t.basisCents}`,
    ),
  ],
);
export const commissionPayout = pgTable(
  "commission_payout",
  {
    id: primaryId(),
    staffId: uuid()
      .notNull()
      .references(() => staffProfile.id),
    amountCents: integer().notNull(),
    reference: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("commission_payout_staff_key_unique").on(t.staffId, t.idempotencyKey),
    index("commission_payout_staff_created_idx").on(t.staffId, t.createdAt),
    check("commission_payout_positive", sql`${t.amountCents} between 1 and 999999999`),
  ],
);
