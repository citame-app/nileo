CREATE TABLE "client_family_member" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL REFERENCES "client_profile"("id") ON DELETE CASCADE,
	"name" text NOT NULL,
	"relationship" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_family_member_valid" CHECK (length(btrim("name")) between 1 and 120 and "relationship" in ('child', 'partner', 'parent', 'relative', 'friend', 'other'))
);--> statement-breakpoint
CREATE INDEX "client_family_member_client_idx" ON "client_family_member" ("client_id");--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "attendee_id" uuid REFERENCES "client_family_member"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "attendee_name" text;--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_attendee_valid" CHECK (("attendee_id" is null or "attendee_name" is not null) and ("attendee_name" is null or length(btrim("attendee_name")) between 1 and 120));
