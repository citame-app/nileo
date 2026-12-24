-- Fire pending sync events first: an ALTER TABLE cannot run while the table has queued triggers.
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" IMMEDIATE;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "review_request_delay_hours" integer;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "review_requests_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_review_request_delay" CHECK ("salon_settings"."review_request_delay_hours" is null or "salon_settings"."review_request_delay_hours" in (2, 6, 24, 48, 72));--> statement-breakpoint
-- The sweep looks for completed visits that ended in a recent window.
CREATE INDEX IF NOT EXISTS "appointment_completed_ends_at_idx" ON "appointment" ("ends_at") WHERE "status" = 'completed' AND "deleted_at" IS NULL;--> statement-breakpoint
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" DEFERRED;
