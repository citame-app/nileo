-- Fiscal regime of the salon's territory (IVA, IGIC or IPSI) and exemption causes for 0 % items;
-- invoices keep the regime they were issued under.
ALTER TABLE "salon_settings" ADD COLUMN "tax_regime" text DEFAULT 'iva' NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_tax_regime_valid" CHECK ("tax_regime" in ('iva', 'igic', 'ipsi'));--> statement-breakpoint
ALTER TABLE "service" ADD COLUMN "tax_exemption" text;--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_tax_exemption_valid" CHECK ("tax_exemption" is null or "tax_exemption" in ('E1','E2','E3','E4','E5','E6'));--> statement-breakpoint
ALTER TABLE "retail_product" ADD COLUMN "tax_exemption" text;--> statement-breakpoint
ALTER TABLE "retail_product" ADD CONSTRAINT "retail_product_tax_exemption_valid" CHECK ("tax_exemption" is null or "tax_exemption" in ('E1','E2','E3','E4','E5','E6'));--> statement-breakpoint
ALTER TABLE "fiscal_invoice" ADD COLUMN "tax_regime" text DEFAULT 'iva' NOT NULL;--> statement-breakpoint
-- Cash drawers: several may be open at once (up to the salon's maximum), optionally one per
-- professional, and a closed drawer can be reopened with a reason.
ALTER TABLE "salon_settings" ADD COLUMN "max_open_cash_drawers" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "cash_drawer_per_staff" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_cash_drawers_valid" CHECK ("max_open_cash_drawers" between 1 and 20);--> statement-breakpoint
DROP INDEX "cash_session_one_open";--> statement-breakpoint
ALTER TABLE "cash_session" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "cash_session" ADD COLUMN "staff_id" uuid REFERENCES "staff_profile"("id");--> statement-breakpoint
ALTER TABLE "cash_session" ADD COLUMN "reopened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cash_session" ADD COLUMN "reopened_by" text REFERENCES "user"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "cash_session" ADD COLUMN "reopen_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "cash_session" ADD CONSTRAINT "cash_session_name_valid" CHECK ("name" is null or length(btrim("name")) between 1 and 60);--> statement-breakpoint
CREATE UNIQUE INDEX "cash_session_one_open_per_staff" ON "cash_session" ("staff_id") WHERE "closed_at" is null and "staff_id" is not null;
