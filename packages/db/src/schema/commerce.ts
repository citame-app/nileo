import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { clientProfile } from "./client";
import { giftCard } from "./gift-card";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";
import { retailProduct } from "./inventory-product";
import { passMandate, passPeriod } from "./pass";
import { staffProfile } from "./staff";

export const checkoutStatus = pgEnum("checkout_status", [
  "open",
  "paid",
  "partially_refunded",
  "refunded",
  "void",
]);
export const paymentStatus = pgEnum("payment_status", [
  "pending",
  "succeeded",
  "failed",
  "reconciliation",
]);
export const refundStatus = pgEnum("refund_status", [
  "requested",
  "dispatched",
  "succeeded",
  "failed",
  "reconciliation",
]);
export const paymentMethod = pgEnum("payment_method", [
  "cash",
  "external_card",
  "online_card",
  "online_bizum",
  "gift_card",
  "package",
  "membership",
  "chain",
  /** A configured counter method of kind "other" (transfer, PayPal...). */
  "external_other",
]);
/** Counter methods the owner can enable, rename and add. Built-ins keep their payment method. */
export const counterPaymentMethod = pgTable(
  "counter_payment_method",
  {
    id: primaryId(),
    builtin: text().$type<"cash" | "external_card">(),
    /** Null for a built-in keeps its translated default label. */
    name: text(),
    kind: text().$type<"cash" | "card" | "other">().notNull(),
    enabled: boolean().notNull().default(true),
    position: integer().notNull().default(0),
    /** Card terminal or cash machine that receives the amount when the method is chosen. */
    terminalUrl: text(),
    /** Its signing secret, sealed. */
    terminalSecret: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "counter_payment_method_terminal_valid",
      sql`(${t.terminalUrl} is null) = (${t.terminalSecret} is null) and (${t.terminalUrl} is null or length(${t.terminalUrl}) between 1 and 2000)`,
    ),
    unique("counter_payment_method_builtin_unique").on(t.builtin),
    check(
      "counter_payment_method_builtin_valid",
      sql`${t.builtin} is null or (${t.builtin} = 'cash' and ${t.kind} = 'cash') or (${t.builtin} = 'external_card' and ${t.kind} = 'card')`,
    ),
    check("counter_payment_method_kind_valid", sql`${t.kind} in ('cash', 'card', 'other')`),
    check(
      "counter_payment_method_name_valid",
      sql`(${t.name} is null and ${t.builtin} is not null) or length(btrim(${t.name})) between 1 and 60`,
    ),
    check("counter_payment_method_position_valid", sql`${t.position} between 0 and 1000`),
  ],
);
export const checkout = pgTable(
  "checkout",
  {
    id: primaryId(),
    appointmentId: uuid().references(() => appointment.id),
    clientId: uuid().references(() => clientProfile.id),
    staffId: uuid().references(() => staffProfile.id),
    currency: text().notNull().default("EUR"),
    status: checkoutStatus().notNull().default("open"),
    pricingVersion: integer().notNull().default(1),
    subtotalCents: integer().notNull(),
    discountCents: integer().notNull().default(0),
    /** Discount the operator asked for, before membership discounts. */
    manualDiscountCents: integer().notNull().default(0),
    tipCents: integer().notNull().default(0),
    taxCents: integer().notNull().default(0),
    totalCents: integer().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    fulfilledAt: timestamptz(),
    supersededAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("checkout_actor_idempotency_unique").on(t.createdBy, t.idempotencyKey),
    uniqueIndex("checkout_active_appointment_unique")
      .on(t.appointmentId)
      .where(sql`${t.status} <> 'void' and ${t.supersededAt} is null`),
    index("checkout_appointment_history_idx")
      .on(t.appointmentId)
      .where(sql`${t.appointmentId} is not null`),
    index("checkout_client_idx").on(t.clientId),
    index("checkout_appointment_settlement_idx")
      .on(t.fulfilledAt, t.id)
      .where(sql`${t.appointmentId} is not null and ${t.fulfilledAt} is not null`),
    index("checkout_created_idx").on(t.createdAt),
    check(
      "checkout_superseded_refund",
      sql`${t.supersededAt} is null or (${t.appointmentId} is not null and ${t.status} = 'refunded')`,
    ),
    check(
      "checkout_money_valid",
      sql`${t.currency} = 'EUR' and ${t.subtotalCents} >= 0 and ${t.discountCents} between 0 and ${t.subtotalCents} and ${t.tipCents} >= 0 and ${t.taxCents} >= 0 and ${t.totalCents} = ${t.subtotalCents} - ${t.discountCents} + ${t.tipCents} and ${t.totalCents} <= 999999999`,
    ),
  ],
);
export const activeAppointmentCheckout = sql`${checkout.status} <> 'void' and ${checkout.supersededAt} is null`;
export const checkoutLine = pgTable(
  "checkout_line",
  {
    id: primaryId(),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    kind: text().notNull(),
    productId: uuid().references(() => retailProduct.id),
    giftCardId: uuid()
      .references(() => giftCard.id)
      .unique(),
    passPeriodId: uuid()
      .references(() => passPeriod.id)
      .unique(),
    membershipPeriodId: uuid().references(() => passPeriod.id),
    serviceId: uuid(),
    /** Professional credited with the line; null keeps the receipt's seller. */
    staffId: uuid().references(() => staffProfile.id),
    description: text().notNull(),
    quantity: integer().notNull(),
    unitAmountCents: integer().notNull(),
    pricePending: boolean().notNull().default(false),
    minimumUnitAmountCents: integer().notNull().default(0),
    unitCostCents: integer(),
    discountCents: integer().notNull().default(0),
    taxCents: integer().notNull().default(0),
    taxBasisPoints: integer().notNull().default(0),
    /** Added at the counter to an appointment's booked services. */
    extra: boolean().notNull().default(false),
    /** Price of a booked service before it was changed at the counter. */
    adjustedFromCents: integer(),
    createdAt: createdAt(),
  },
  (t) => [
    index("checkout_line_checkout_idx").on(t.checkoutId),
    index("checkout_line_staff_idx")
      .on(t.staffId)
      .where(sql`${t.staffId} is not null`),
    check(
      "checkout_line_price_minimum",
      sql`${t.minimumUnitAmountCents} between 0 and ${t.unitAmountCents} and (not ${t.pricePending} or ${t.kind}='service')`,
    ),
    check(
      "checkout_line_valid",
      sql`${t.quantity} between 1 and 1000 and ${t.unitAmountCents} between 0 and 999999999 and ${t.taxBasisPoints} between 0 and 10000`,
    ),
  ],
);
export const cashSession = pgTable(
  "cash_session",
  {
    id: primaryId(),
    openingCents: integer().notNull(),
    openedBy: text().references(() => user.id, { onDelete: "set null" }),
    openedAt: createdAt(),
    closedBy: text().references(() => user.id, { onDelete: "set null" }),
    closedAt: timestamptz(),
    countedCents: integer(),
    expectedCents: integer(),
    /** Label of the drawer when several can be open ("Recepción", "Caja 2"). */
    name: text(),
    /** Professional who owns the drawer, when the salon counts one per professional. */
    staffId: uuid().references(() => staffProfile.id),
    reopenedAt: timestamptz(),
    reopenedBy: text().references(() => user.id, { onDelete: "set null" }),
    reopenCount: integer().notNull().default(0),
  },
  (t) => [
    uniqueIndex("cash_session_one_open_per_staff")
      .on(t.staffId)
      .where(sql`${t.closedAt} is null and ${t.staffId} is not null`),
    check(
      "cash_session_name_valid",
      sql`${t.name} is null or length(btrim(${t.name})) between 1 and 60`,
    ),
    check(
      "cash_session_nonnegative",
      sql`${t.openingCents} >= 0 and (${t.countedCents} is null or ${t.countedCents} >= 0)`,
    ),
  ],
);
export const visitPayment = pgTable(
  "visit_payment",
  {
    id: primaryId(),
    actorUserId: text().references(() => user.id, { onDelete: "set null" }),
    groupId: uuid().notNull(),
    groupSource: text().notNull(),
    method: paymentMethod().notNull(),
    counterMethodId: uuid().references(() => counterPaymentMethod.id),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("visit_payment_actor_idempotency_unique").on(t.actorUserId, t.idempotencyKey),
    check("visit_payment_group_source_valid", sql`${t.groupSource} in ('itinerary', 'import')`),
    check(
      "visit_payment_manual_tender",
      sql`${t.method} in ('cash', 'external_card', 'external_other')`,
    ),
  ],
);
export const checkoutPayment = pgTable(
  "checkout_payment",
  {
    id: primaryId(),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    visitPaymentId: uuid().references(() => visitPayment.id),
    method: paymentMethod().notNull(),
    /** Configured counter method used, when the cashier picked one. */
    counterMethodId: uuid().references(() => counterPaymentMethod.id),
    /** The counter method's name when the payment was taken, for receipts and reports. */
    methodLabel: text(),
    status: paymentStatus().notNull().default("pending"),
    amountCents: integer().notNull(),
    currency: text().notNull().default("EUR"),
    giftCardId: uuid().references(() => giftCard.id),
    mandateRequested: boolean().notNull().default(false),
    merchantInitiated: boolean().notNull().default(false),
    recurringMandateId: uuid().references(() => passMandate.id),
    bankOrder: text().unique(),
    /** Online provider holding `bankOrder` (redsys, stripe, addon); null for manual tenders. */
    provider: text(),
    /** Provider id of the capture used for refunds (Stripe intent, Addon PASREF). */
    providerReference: text(),
    bankResponse: text(),
    authorizationCode: text(),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    cashSessionId: uuid().references(() => cashSession.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("checkout_payment_idempotency_unique").on(t.checkoutId, t.idempotencyKey),
    unique("checkout_payment_visit_receipt_unique").on(t.visitPaymentId, t.checkoutId),
    index("checkout_payment_checkout_idx").on(t.checkoutId),
    check(
      "checkout_payment_money_valid",
      sql`${t.amountCents} between 1 and 999999999 and ${t.currency} = 'EUR'`,
    ),
    check(
      "checkout_payment_method_label_valid",
      sql`${t.methodLabel} is null or length(${t.methodLabel}) between 1 and 60`,
    ),
    check(
      "checkout_payment_provider_valid",
      sql`(${t.method} in ('online_card', 'online_bizum')) = (${t.provider} is not null) and (${t.provider} is null or ${t.provider} ~ '^[a-z][a-z0-9_]{1,31}$') and (${t.providerReference} is null or length(${t.providerReference}) between 1 and 255)`,
    ),
  ],
);
export const checkoutRefund = pgTable(
  "checkout_refund",
  {
    id: primaryId(),
    paymentId: uuid()
      .notNull()
      .references(() => checkoutPayment.id),
    amountCents: integer().notNull(),
    status: refundStatus().notNull().default("requested"),
    cancelledAt: timestamptz(),
    reason: text().notNull(),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("checkout_refund_idempotency_unique").on(t.paymentId, t.idempotencyKey),
    index("checkout_refund_payment_idx").on(t.paymentId),
    check("checkout_refund_amount_positive", sql`${t.amountCents} between 1 and 999999999`),
    check(
      "checkout_refund_cancellation_state",
      sql`${t.cancelledAt} is null or ${t.status} = 'failed'`,
    ),
  ],
);
export const cashMovement = pgTable(
  "cash_movement",
  {
    id: primaryId(),
    sessionId: uuid()
      .notNull()
      .references(() => cashSession.id),
    amountCents: integer().notNull(),
    kind: text().notNull(),
    reason: text().notNull(),
    paymentId: uuid().references(() => checkoutPayment.id),
    refundId: uuid().references(() => checkoutRefund.id),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("cash_movement_idempotency_unique").on(t.sessionId, t.idempotencyKey),
    unique("cash_movement_payment_unique").on(t.paymentId),
    unique("cash_movement_refund_unique").on(t.refundId),
    check("cash_movement_nonzero", sql`${t.amountCents} <> 0`),
  ],
);
