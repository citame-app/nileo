ALTER TABLE "service_staff" ADD COLUMN "price_cents" integer;--> statement-breakpoint
ALTER TABLE "service_staff" ADD CONSTRAINT "service_staff_price_valid" CHECK ("price_cents" IS NULL OR "price_cents" >= 0);
