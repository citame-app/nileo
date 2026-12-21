import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { checkout, checkoutRefund } from "./commerce";
import { createdAt, primaryId, timestamptz, updatedAt } from "./helpers";

/** The salon as invoice issuer, and whether fiscal invoices are issued. */
export const fiscalSettings = pgTable(
  "fiscal_settings",
  {
    id: smallint().primaryKey().default(1),
    enabled: boolean().notNull().default(false),
    legalName: text().notNull().default(""),
    taxId: text().notNull().default(""),
    address: text().notNull().default(""),
    simplifiedSeries: text().notNull().default("T"),
    fullSeries: text().notNull().default("F"),
    rectifyingSeries: text().notNull().default("R"),
    /** AEAT environment the QR points to; submission itself stays off without a certificate. */
    environment: text().$type<"test" | "production">().notNull().default("test"),
    /** Receipts settled from this moment on are invoiced. */
    enabledAt: timestamptz(),
    updatedBy: text().references(() => user.id, { onDelete: "set null" }),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("fiscal_settings_singleton", sql`${t.id} = 1`),
    check(
      "fiscal_settings_valid",
      sql`${t.environment} in ('test', 'production')
        and ${t.simplifiedSeries} ~ '^[A-Z0-9]{1,6}$' and ${t.fullSeries} ~ '^[A-Z0-9]{1,6}$'
        and ${t.rectifyingSeries} ~ '^[A-Z0-9]{1,6}$'
        and ${t.simplifiedSeries} <> ${t.fullSeries} and ${t.simplifiedSeries} <> ${t.rectifyingSeries}
        and ${t.fullSeries} <> ${t.rectifyingSeries}
        and (not ${t.enabled} or (length(btrim(${t.legalName})) > 0 and length(${t.taxId}) = 9 and ${t.enabledAt} is not null))`,
    ),
  ],
);

/** Last number used per series and year; incremented under the chain lock, so numbers never skip. */
export const fiscalCounter = pgTable(
  "fiscal_counter",
  {
    series: text().notNull(),
    year: integer().notNull(),
    last: integer().notNull(),
  },
  (t) => [primaryKey({ columns: [t.series, t.year] })],
);

/** Hash of the most recent invoice record: every new record chains to it. */
export const fiscalChain = pgTable(
  "fiscal_chain",
  {
    id: smallint().primaryKey().default(1),
    lastHash: text(),
    lastInvoiceId: uuid(),
    records: integer().notNull().default(0),
  },
  (t) => [check("fiscal_chain_singleton", sql`${t.id} = 1`)],
);

export type FiscalInvoiceKind = "F1" | "F2" | "F3" | "R1" | "R5";

export interface FiscalInvoiceLine {
  description: string;
  quantity: number;
  unitAmountCents: number;
  discountCents: number;
  /** Tax included; negative on rectifying invoices. */
  amountCents: number;
  taxBasisPoints: number;
  taxCents: number;
  /** Exemption cause of a 0 % line (E1–E6); absent means not subject (N1). */
  exemption?: FiscalTaxExemption;
}

export type FiscalTaxExemption = "E1" | "E2" | "E3" | "E4" | "E5" | "E6";
export type FiscalTaxRegime = "iva" | "igic" | "ipsi";

export interface FiscalTaxBreakdown {
  taxBasisPoints: number;
  baseCents: number;
  taxCents: number;
  exemption?: FiscalTaxExemption;
}

export interface FiscalRecipient {
  name: string;
  taxId: string;
  address: string;
}

/**
 * Issued invoices. Rows are immutable once written (a trigger refuses changes) except for the
 * AEAT submission columns; corrections are new rectifying invoices.
 */
export const fiscalInvoice = pgTable(
  "fiscal_invoice",
  {
    id: primaryId(),
    kind: text().$type<FiscalInvoiceKind>().notNull(),
    series: text().notNull(),
    year: integer().notNull(),
    number: integer().notNull(),
    fullNumber: text().notNull(),
    checkoutId: uuid()
      .notNull()
      .references(() => checkout.id),
    refundId: uuid().references(() => checkoutRefund.id),
    /** F3: the simplified invoice it replaces. R1/R5: the invoice it corrects. */
    correctsId: uuid().references((): AnyPgColumn => fiscalInvoice.id),
    issuedAt: timestamptz().notNull(),
    issueDate: date().notNull(),
    issuerName: text().notNull(),
    issuerTaxId: text().notNull(),
    issuerAddress: text().notNull(),
    /** Tax the invoice charges, from the salon's regime when it was issued. */
    taxRegime: text().$type<FiscalTaxRegime>().notNull().default("iva"),
    recipient: jsonb().$type<FiscalRecipient>(),
    lines: jsonb().$type<FiscalInvoiceLine[]>().notNull(),
    breakdown: jsonb().$type<FiscalTaxBreakdown[]>().notNull(),
    totalCents: integer().notNull(),
    taxCents: integer().notNull(),
    /** Position in the hash chain (1, 2, 3...). */
    sequence: integer().notNull(),
    previousHash: text(),
    hash: text().notNull(),
    /** FechaHoraHusoGenRegistro exactly as hashed. */
    recordTimestamp: text().notNull(),
    qrUrl: text().notNull(),
    aeatStatus: text()
      .$type<"not_sent" | "pending" | "accepted" | "rejected" | "review" | "cancelled">()
      .notNull()
      .default("not_sent"),
    aeatPayload: text().notNull(),
    aeatResponse: text(),
    createdBy: text().references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("fiscal_invoice_number_unique").on(t.series, t.year, t.number),
    unique("fiscal_invoice_full_number_unique").on(t.fullNumber),
    unique("fiscal_invoice_sequence_unique").on(t.sequence),
    uniqueIndex("fiscal_invoice_original_unique")
      .on(t.checkoutId)
      .where(sql`${t.kind} in ('F1', 'F2')`),
    uniqueIndex("fiscal_invoice_refund_unique")
      .on(t.refundId)
      .where(sql`${t.refundId} is not null`),
    uniqueIndex("fiscal_invoice_replacement_unique")
      .on(t.correctsId)
      .where(sql`${t.kind} = 'F3'`),
    index("fiscal_invoice_issued_idx").on(t.issuedAt, t.id),
    check(
      "fiscal_invoice_valid",
      sql`${t.kind} in ('F1', 'F2', 'F3', 'R1', 'R5') and ${t.number} > 0
        and (${t.kind} in ('F1', 'F2') or ${t.correctsId} is not null)
        and (${t.kind} in ('R1', 'R5')) = (${t.refundId} is not null)
        and ((${t.kind} in ('F1', 'F3', 'R1')) = (${t.recipient} is not null))
        and (case when ${t.kind} in ('R1', 'R5') then ${t.totalCents} < 0 else ${t.totalCents} > 0 end)`,
    ),
  ],
);

export const fiscalDelivery = pgTable(
  "fiscal_delivery",
  {
    invoiceId: uuid()
      .notNull()
      .references(() => fiscalInvoice.id),
    environment: text().$type<"test" | "production">().notNull(),
    sequence: integer().primaryKey(),
    response: text(),
    attempts: integer().notNull().default(0),
    nextAttempt: timestamptz().notNull().defaultNow(),
    finishedAt: timestamptz(),
    outcome: text(),
  },
  (t) => [
    index("fiscal_delivery_waiting")
      .on(t.sequence)
      .where(sql`${t.finishedAt} is null`),
    check("fiscal_delivery_environment_check", sql`${t.environment} in ('test','production')`),
  ],
);

export const fiscalAction = pgTable(
  "fiscal_action",
  {
    sequence: integer()
      .primaryKey()
      .references(() => fiscalDelivery.sequence),
    invoiceId: uuid()
      .notNull()
      .references(() => fiscalInvoice.id),
    operation: text().$type<"correct" | "cancel">().notNull(),
    requestId: uuid().notNull().unique(),
    actorId: text().notNull(),
    description: text(),
    reason: text().notNull(),
    previousHash: text().notNull(),
    hash: text().notNull(),
    stamp: text().notNull(),
    payload: text().notNull(),
  },
  (t) => [check("fiscal_action_operation_check", sql`${t.operation} in ('correct','cancel')`)],
);

export const fiscalJournal = pgTable("fiscal_journal", {
  position: integer().primaryKey(),
  occurredAt: timestamptz().notNull(),
  invoiceId: uuid()
    .unique()
    .references(() => fiscalInvoice.id),
  event: text().notNull(),
  previousHash: text(),
  hash: text().notNull(),
  document: text().notNull(),
  signedRecord: text(),
});
