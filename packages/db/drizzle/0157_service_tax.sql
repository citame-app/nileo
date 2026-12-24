-- Services carry VAT like products. A null rate means the salon default applies.
ALTER TABLE "service" ADD COLUMN "tax_basis_points" integer;--> statement-breakpoint
ALTER TABLE "service" ADD CONSTRAINT "service_tax_valid" CHECK ("tax_basis_points" IS NULL OR "tax_basis_points" BETWEEN 0 AND 10000);--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "default_service_tax_basis_points" integer DEFAULT 2100 NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "default_product_tax_basis_points" integer DEFAULT 2100 NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_default_tax_valid" CHECK ("default_service_tax_basis_points" BETWEEN 0 AND 10000 AND "default_product_tax_basis_points" BETWEEN 0 AND 10000);
