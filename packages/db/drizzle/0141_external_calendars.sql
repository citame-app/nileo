CREATE TABLE "external_calendar" (
	"id" uuid PRIMARY KEY NOT NULL,
	"staff_id" uuid NOT NULL REFERENCES "staff_profile"("id"),
	"label" text NOT NULL,
	"sealed_url" text NOT NULL,
	"host" text NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_attempt_at" timestamp with time zone,
	"last_error" text,
	"busy_count" integer DEFAULT 0 NOT NULL,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_calendar_valid" CHECK (length(btrim("label")) between 1 and 60 and "busy_count" >= 0)
);--> statement-breakpoint
CREATE INDEX "external_calendar_staff_idx" ON "external_calendar" ("staff_id");--> statement-breakpoint
ALTER TABLE "time_off" ADD COLUMN "external_calendar_id" uuid REFERENCES "external_calendar"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX "time_off_external_idx" ON "time_off" ("external_calendar_id", "starts_at") WHERE "external_calendar_id" is not null and "deleted_at" is null;
