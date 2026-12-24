CREATE TABLE "staff_time_entry" (
	"id" uuid PRIMARY KEY NOT NULL,
	"staff_id" uuid NOT NULL REFERENCES "staff_profile"("id") ON DELETE RESTRICT,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"source" text NOT NULL,
	"note" text,
	"correction" text,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staff_time_entry_source_valid" CHECK ("source" in ('web', 'desktop', 'manual')),
	CONSTRAINT "staff_time_entry_span_valid" CHECK ("ended_at" IS NULL OR ("ended_at" > "started_at" AND "ended_at" - "started_at" <= interval '24 hours')),
	CONSTRAINT "staff_time_entry_text_valid" CHECK (coalesce(length("note"), 0) <= 500 AND coalesce(length("correction"), 0) <= 500 AND "version" > 0),
	CONSTRAINT "staff_time_entry_no_overlap" EXCLUDE USING gist ("staff_id" WITH =, tstzrange("started_at", coalesce("ended_at", 'infinity'::timestamptz), '[)') WITH &&)
);--> statement-breakpoint
CREATE UNIQUE INDEX "staff_time_entry_one_open" ON "staff_time_entry" ("staff_id") WHERE "ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "staff_time_entry_started_idx" ON "staff_time_entry" ("started_at", "id");
