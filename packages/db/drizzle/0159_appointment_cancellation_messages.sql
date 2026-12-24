-- Why the salon cancelled an appointment and what it told the client, plus an optional message
-- sent with the confirmation. All nullable: older appointments carry none of them.
ALTER TABLE "appointment" ADD COLUMN "cancellation_reason" text;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "cancellation_note" text;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "client_message" text;--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_cancellation_reason_valid" CHECK ("cancellation_reason" is null or "cancellation_reason" in ('client_request', 'salon_issue', 'staff_unavailable', 'duplicate', 'other'));--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_cancellation_note_valid" CHECK ("cancellation_note" is null or length("cancellation_note") between 1 and 500);--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_client_message_valid" CHECK ("client_message" is null or length("client_message") between 1 and 500);--> statement-breakpoint
CREATE TABLE "user_calendar_preference" (
	"user_id" text PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE cascade,
	"default_view" text NOT NULL,
	"density" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_calendar_preference_view_valid" CHECK ("default_view" in ('day', 'week', 'month', 'list', 'resources')),
	CONSTRAINT "user_calendar_preference_density_valid" CHECK ("density" in ('compact', 'normal'))
);
