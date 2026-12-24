ALTER TABLE "external_calendar" ADD COLUMN "chain_centre_id" uuid REFERENCES "chain_centre"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "external_calendar_chain_idx" ON "external_calendar" ("chain_centre_id") WHERE "chain_centre_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "external_calendar_chain_staff_unique" ON "external_calendar" ("staff_id", "chain_centre_id") WHERE "chain_centre_id" is not null;
