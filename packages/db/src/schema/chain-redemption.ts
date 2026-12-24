import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";
import { chainCentre } from "./chain";
import { clientProfile } from "./client";
import { checkout, checkoutPayment } from "./commerce";
import { giftCard } from "./gift-card";
import { createdAt, timestamptz } from "./helpers";
import { passUnit } from "./pass-ledger";

export type ChainRedeemKind = "gift_card" | "pass" | "points";

/**
 * A balance of this centre spent in another centre of the chain. The id is the other centre's, so
 * a retried request is a no-op; a reversal of an unknown id leaves a "reversed" row with no kind,
 * so a late request with that id is refused.
 */
export const chainRedemption = pgTable(
  "chain_redemption",
  {
    id: uuid().primaryKey(),
    apiKeyId: uuid(),
    centreName: text().notNull(),
    centreUrl: text().notNull(),
    kind: text().$type<ChainRedeemKind>(),
    giftCardId: uuid().references(() => giftCard.id),
    passUnitId: uuid().references(() => passUnit.id),
    clientId: uuid().references(() => clientProfile.id),
    points: integer(),
    valueCents: integer().notNull().default(0),
    label: text().notNull().default(""),
    status: text().$type<"redeemed" | "reversed">().notNull(),
    createdAt: createdAt(),
    reversedAt: timestamptz(),
  },
  (t) => [
    index("chain_redemption_created_idx").on(t.createdAt),
    check(
      "chain_redemption_valid",
      sql`${t.status} in ('redeemed', 'reversed') and ${t.valueCents} between 0 and 999999999
        and (${t.kind} is null or ${t.kind} in ('gift_card', 'pass', 'points'))
        and (${t.status} = 'reversed' or (${t.kind} is not null and ${t.valueCents} > 0))
        and (${t.kind} is distinct from 'gift_card' or ${t.giftCardId} is not null)
        and (${t.kind} is distinct from 'pass' or ${t.passUnitId} is not null)
        and (${t.kind} is distinct from 'points' or (${t.clientId} is not null and ${t.points} > 0))`,
    ),
  ],
);

export type ChainPaymentStatus = "pending" | "redeemed" | "failed" | "reversing" | "reversed";

/** A payment here with a balance of another centre, which owes this one its value. */
export const chainPayment = pgTable(
  "chain_payment",
  {
    id: uuid().primaryKey(),
    centreId: uuid().references(() => chainCentre.id, { onDelete: "set null" }),
    centreName: text().notNull(),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    paymentId: uuid()
      .references(() => checkoutPayment.id)
      .unique(),
    kind: text().$type<ChainRedeemKind>().notNull(),
    label: text().notNull().default(""),
    requestedCents: integer().notNull(),
    valueCents: integer(),
    status: text().$type<ChainPaymentStatus>().notNull().default("pending"),
    lastError: text(),
    attempts: integer().notNull().default(0),
    lastAttemptAt: timestamptz(),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    redeemedAt: timestamptz(),
    reversedAt: timestamptz(),
  },
  (t) => [
    unique("chain_payment_actor_key_unique").on(t.createdBy, t.idempotencyKey),
    index("chain_payment_checkout_idx").on(t.checkoutId),
    index("chain_payment_redeemed_idx").on(t.redeemedAt),
    index("chain_payment_open_idx")
      .on(t.lastAttemptAt)
      .where(sql`${t.status} in ('pending', 'reversing')`),
    check(
      "chain_payment_valid",
      sql`${t.status} in ('pending', 'redeemed', 'failed', 'reversing', 'reversed')
        and ${t.kind} in ('gift_card', 'pass', 'points')
        and ${t.requestedCents} between 1 and 999999999
        and (${t.valueCents} is null or ${t.valueCents} between 0 and ${t.requestedCents})
        and ${t.attempts} >= 0
        and (${t.status} <> 'redeemed' or (${t.paymentId} is not null and ${t.valueCents} > 0))`,
    ),
  ],
);
