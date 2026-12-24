CREATE TYPE "public"."push_platform" AS ENUM('ios', 'android', 'macos', 'windows', 'linux');--> statement-breakpoint
CREATE TYPE "public"."push_provider" AS ENUM('fcm', 'apns');--> statement-breakpoint
CREATE TYPE "public"."push_notice_kind" AS ENUM('new', 'rescheduled', 'cancelled');--> statement-breakpoint
CREATE TABLE "push_device" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"platform" "push_platform" NOT NULL,
	"provider" "push_provider" NOT NULL,
	"token" text NOT NULL,
	"app_device_id" uuid,
	"locale" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	"disabled_reason" text,
	CONSTRAINT "push_device_token_unique" UNIQUE("provider","token"),
	CONSTRAINT "push_device_valid" CHECK ("locale" in ('en', 'es-ES') and length("token") between 1 and 4096)
);--> statement-breakpoint
CREATE INDEX "push_device_user_idx" ON "push_device" ("user_id");--> statement-breakpoint
CREATE TABLE "push_preference" (
	"user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
	"kind" "push_notice_kind" NOT NULL,
	"enabled" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_preference_user_id_kind_pk" PRIMARY KEY("user_id","kind")
);--> statement-breakpoint
CREATE TABLE "push_job" (
	"id" uuid PRIMARY KEY NOT NULL,
	"device_id" uuid NOT NULL REFERENCES "push_device"("id") ON DELETE CASCADE,
	"notice_id" uuid NOT NULL REFERENCES "audit_log"("id") ON DELETE CASCADE,
	"kind" "push_notice_kind" NOT NULL,
	"appointment_id" uuid,
	"scheduled_for" timestamp with time zone NOT NULL,
	"status" "reminder_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"provider_message_id" text,
	"locked_until" timestamp with time zone,
	"locked_by" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_job_once_per_device" UNIQUE("device_id","notice_id")
);--> statement-breakpoint
CREATE INDEX "push_job_due_idx" ON "push_job" ("scheduled_for") WHERE "status" in ('pending', 'processing');
