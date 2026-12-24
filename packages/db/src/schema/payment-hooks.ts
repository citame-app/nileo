import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { appointment } from "./appointment";
import { user } from "./auth";
import { checkout, checkoutPayment, checkoutRefund, counterPaymentMethod } from "./commerce";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";

/** One amount sent to a card terminal or cash machine, until the device answers. */
export const terminalCharge = pgTable(
  "terminal_charge",
  {
    id: primaryId(),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    counterMethodId: uuid()
      .notNull()
      .references(() => counterPaymentMethod.id),
    amountCents: integer().notNull(),
    /**
     * `unrecorded`: the device collected the money but the receipt could not take it;
     * `resolved`: someone reviewed that case.
     */
    status: text()
      .$type<
        | "waiting"
        | "approved"
        | "declined"
        | "cancelled"
        | "expired"
        | "failed"
        | "unrecorded"
        | "resolved"
      >()
      .notNull()
      .default("waiting"),
    reference: text(),
    message: text(),
    paymentId: uuid().references(() => checkoutPayment.id),
    /** One charge for a whole visit: the appointment it started from and every receipt it pays. */
    visitAppointmentId: uuid().references(() => appointment.id),
    visitCheckoutIds: uuid().array(),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    expiresAt: timestamptz().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("terminal_charge_idempotency_unique").on(t.checkoutId, t.idempotencyKey),
    uniqueIndex("terminal_charge_waiting_unique")
      .on(t.checkoutId)
      .where(sql`${t.status} = 'waiting'`),
    check(
      "terminal_charge_visit_valid",
      sql`(${t.visitAppointmentId} is null) = (${t.visitCheckoutIds} is null) and (${t.visitCheckoutIds} is null or ${t.checkoutId} = any(${t.visitCheckoutIds}))`,
    ),
    check(
      "terminal_charge_valid",
      sql`${t.amountCents} between 1 and 999999999 and ${t.status} in ('waiting', 'approved', 'declined', 'cancelled', 'expired', 'failed', 'unrecorded', 'resolved')`,
    ),
  ],
);

/** An address told about confirmed payments and refunds. Migration 0175 fills its outbox. */
export const paymentHook = pgTable(
  "payment_hook",
  {
    id: primaryId(),
    name: text().notNull(),
    url: text().notNull(),
    /** Signing secret, sealed. */
    secret: text().notNull(),
    events: text().array().$type<("payment.succeeded" | "payment.refunded")[]>().notNull(),
    enabled: boolean().notNull().default(true),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "payment_hook_valid",
      sql`length(btrim(${t.name})) between 1 and 60 and length(${t.url}) between 1 and 2000 and cardinality(${t.events}) > 0 and ${t.events} <@ array['payment.succeeded', 'payment.refunded']`,
    ),
  ],
);

export const paymentHookDelivery = pgTable(
  "payment_hook_delivery",
  {
    id: primaryId(),
    hookId: uuid()
      .notNull()
      .references(() => paymentHook.id, { onDelete: "cascade" }),
    event: text().$type<"payment.succeeded" | "payment.refunded">().notNull(),
    paymentId: uuid()
      .notNull()
      .references(() => checkoutPayment.id, { onDelete: "cascade" }),
    refundId: uuid().references(() => checkoutRefund.id, { onDelete: "cascade" }),
    attempts: integer().notNull().default(0),
    /** Null once delivered or given up. */
    nextAttemptAt: timestamptz().defaultNow(),
    deliveredAt: timestamptz(),
    responseStatus: integer(),
    error: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index("payment_hook_delivery_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.nextAttemptAt} is not null`),
    index("payment_hook_delivery_hook_idx").on(t.hookId, t.createdAt),
  ],
);
