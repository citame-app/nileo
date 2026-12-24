import { sql } from "drizzle-orm";
import { boolean, check, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./helpers";

/** Single-row table (id is pinned to 1) holding salon-wide configuration. */
export const salonSettings = pgTable(
  "salon_settings",
  {
    id: integer().primaryKey().default(1),
    name: text().notNull(),
    /** IANA timezone; every local-time computation (hours, slots) uses it. */
    timezone: text().notNull(),
    slotGranularityMinutes: integer().notNull().default(15),
    minNoticeMinutes: integer().notNull().default(60),
    maxDaysAhead: integer().notNull().default(60),
    onlineBookingEnabled: boolean().notNull().default(true),
    /** Lead of the first reminder before the start, in minutes; null disables it. */
    reminderFirstLeadMinutes: integer().default(1440),
    /** Lead of the second reminder, in minutes; null disables it. */
    reminderSecondLeadMinutes: integer().default(120),
    /** Email owners and managers when products cross their minimum stock. */
    lowStockAlerts: boolean().notNull().default(true),
    /** Hours after a completed visit for the automatic review email; null is off. */
    reviewRequestDelayHours: integer(),
    /** When automatic review emails were switched on: earlier visits are never asked. */
    reviewRequestsSince: timestamp({ withTimezone: true }),
    /** VAT for services without their own rate, in basis points (2100 = 21 %). */
    defaultServiceTaxBasisPoints: integer().notNull().default(2100),
    /** VAT proposed for new products that do not state one. */
    defaultProductTaxBasisPoints: integer().notNull().default(2100),
    /** Indirect tax of the salon's territory: IVA (peninsula and Balearics), IGIC (Canaries) or IPSI (Ceuta and Melilla). */
    taxRegime: text().$type<"iva" | "igic" | "ipsi">().notNull().default("iva"),
    /** Cash drawers that may be open at the same time. */
    maxOpenCashDrawers: integer().notNull().default(1),
    /** Each professional counts their own drawer. */
    cashDrawerPerStaff: boolean().notNull().default(false),
    /** Whether the counter offers a tip field. */
    tipsEnabled: boolean().notNull().default(true),
    /** Free text printed at the end of receipts, invoices and receipt emails. */
    receiptFooter: text(),
    /** Online bookings wait for the salon to accept or reject them. */
    onlineApprovalRequired: boolean().notNull().default(false),
    /** Hours a pending online booking waits before it is rejected automatically; null never. */
    onlineApprovalExpiryHours: integer(),
    /** Online slots only next to other appointments or to the start or end of a shift or break. */
    avoidBookingGaps: boolean().notNull().default(false),
    /** Minimum hours before the start for a client to reschedule online; null means no limit. */
    clientRescheduleMinHours: integer(),
    businessProfile: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("salon_settings_singleton", sql`${t.id} = 1`),
    check(
      "salon_settings_review_request_delay",
      sql`${t.reviewRequestDelayHours} is null or ${t.reviewRequestDelayHours} in (2, 6, 24, 48, 72)`,
    ),
    check("salon_settings_granularity_positive", sql`${t.slotGranularityMinutes} > 0`),
    check("salon_settings_min_notice_non_negative", sql`${t.minNoticeMinutes} >= 0`),
    check("salon_settings_max_days_positive", sql`${t.maxDaysAhead} > 0`),
    check("salon_settings_reminder_first_positive", sql`${t.reminderFirstLeadMinutes} > 0`),
    check("salon_settings_reminder_second_positive", sql`${t.reminderSecondLeadMinutes} > 0`),
    check(
      "salon_settings_receipt_footer_valid",
      sql`${t.receiptFooter} is null or length(${t.receiptFooter}) between 1 and 500`,
    ),
    check("salon_settings_tax_regime_valid", sql`${t.taxRegime} in ('iva', 'igic', 'ipsi')`),
    check("salon_settings_cash_drawers_valid", sql`${t.maxOpenCashDrawers} between 1 and 20`),
    check(
      "salon_settings_online_approval_expiry_valid",
      sql`${t.onlineApprovalExpiryHours} is null or ${t.onlineApprovalExpiryHours} between 1 and 168`,
    ),
    check(
      "salon_settings_client_reschedule_valid",
      sql`${t.clientRescheduleMinHours} is null or ${t.clientRescheduleMinHours} between 1 and 720`,
    ),
    check(
      "salon_settings_default_tax_valid",
      sql`${t.defaultServiceTaxBasisPoints} between 0 and 10000 and ${t.defaultProductTaxBasisPoints} between 0 and 10000`,
    ),
  ],
);
