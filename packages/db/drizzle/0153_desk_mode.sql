CREATE TABLE "desk_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"idle_minutes" integer DEFAULT 2 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_settings_singleton" CHECK ("desk_settings"."id"),
	CONSTRAINT "desk_settings_idle_valid" CHECK ("desk_settings"."idle_minutes" between 1 and 60)
);
--> statement-breakpoint
CREATE TABLE "desk_pin" (
	"staff_id" uuid PRIMARY KEY NOT NULL,
	"sealed" text NOT NULL,
	"lookup" text NOT NULL,
	"salt" text NOT NULL,
	"hash" text NOT NULL,
	"iterations" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "desk_pin_lookup_unique" UNIQUE("lookup"),
	CONSTRAINT "desk_pin_iterations_valid" CHECK ("desk_pin"."iterations" >= 10000)
);
--> statement-breakpoint
ALTER TABLE "desk_pin" ADD CONSTRAINT "desk_pin_staff_id_staff_profile_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profile"("id") ON DELETE cascade ON UPDATE no action;
