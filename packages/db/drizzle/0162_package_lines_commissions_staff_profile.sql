-- Packages and memberships hold their visits in lines: each line is a pool of uses shared by its
-- services. A plan with one line over all its services keeps the original shared-pool behaviour,
-- so every existing plan and sold pass becomes exactly that single line. `included_uses` and
-- `service_ids` remain as the totals (sum of uses, union of services) that refunds and discounts read.
ALTER TABLE "benefit_plan" ADD COLUMN "lines" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "benefit_plan" ADD COLUMN "internal_note" text;--> statement-breakpoint
ALTER TABLE "benefit_plan" ADD CONSTRAINT "benefit_plan_internal_note_valid" CHECK ("benefit_plan"."internal_note" is null or length("benefit_plan"."internal_note") between 1 and 1000);--> statement-breakpoint
ALTER TABLE "pass_contract" ADD COLUMN "lines" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "benefit_plan" SET "lines" = jsonb_build_array(jsonb_build_object('serviceIds', to_jsonb("service_ids"), 'uses', "included_uses")) WHERE "included_uses" > 0;--> statement-breakpoint
UPDATE "pass_contract" SET "lines" = jsonb_build_array(jsonb_build_object('serviceIds', to_jsonb("service_ids"), 'uses', "included_uses")) WHERE "included_uses" > 0;--> statement-breakpoint
ALTER TABLE "pass_unit" ADD COLUMN "line_index" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pass_unit" ADD CONSTRAINT "pass_unit_line_index_valid" CHECK ("pass_unit"."line_index" between 0 and 49);--> statement-breakpoint
-- Commission rates per sale kind. A null staff rate follows the team default.
ALTER TABLE "commission_policy" ALTER COLUMN "service_basis_points" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_policy" ALTER COLUMN "product_basis_points" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "commission_policy" ADD COLUMN "gift_card_basis_points" integer;--> statement-breakpoint
ALTER TABLE "commission_policy" ADD COLUMN "package_basis_points" integer;--> statement-breakpoint
ALTER TABLE "commission_policy" ADD COLUMN "membership_basis_points" integer;--> statement-breakpoint
ALTER TABLE "commission_policy" DROP CONSTRAINT "commission_policy_rates_valid";--> statement-breakpoint
ALTER TABLE "commission_policy" ADD CONSTRAINT "commission_policy_rates_valid" CHECK (coalesce("commission_policy"."service_basis_points", 0) between 0 and 10000 and coalesce("commission_policy"."product_basis_points", 0) between 0 and 10000 and coalesce("commission_policy"."gift_card_basis_points", 0) between 0 and 10000 and coalesce("commission_policy"."package_basis_points", 0) between 0 and 10000 and coalesce("commission_policy"."membership_basis_points", 0) between 0 and 10000 and "commission_policy"."version" > 0);--> statement-breakpoint
CREATE TABLE "commission_default" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"service_basis_points" integer DEFAULT 0 NOT NULL,
	"product_basis_points" integer DEFAULT 0 NOT NULL,
	"gift_card_basis_points" integer DEFAULT 0 NOT NULL,
	"package_basis_points" integer DEFAULT 0 NOT NULL,
	"membership_basis_points" integer DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commission_default_singleton" CHECK ("commission_default"."id" = 1 and "commission_default"."version" > 0),
	CONSTRAINT "commission_default_rates_valid" CHECK ("commission_default"."service_basis_points" between 0 and 10000 and "commission_default"."product_basis_points" between 0 and 10000 and "commission_default"."gift_card_basis_points" between 0 and 10000 and "commission_default"."package_basis_points" between 0 and 10000 and "commission_default"."membership_basis_points" between 0 and 10000)
);
--> statement-breakpoint
-- Staff profile: job title and public description, agenda visibility and online booking.
ALTER TABLE "staff_profile" ADD COLUMN "job_title" text;--> statement-breakpoint
ALTER TABLE "staff_profile" ADD COLUMN "bio" text;--> statement-breakpoint
ALTER TABLE "staff_profile" ADD COLUMN "calendar_visible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_profile" ADD COLUMN "online_bookable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "staff_profile" ADD CONSTRAINT "staff_profile_public_text_valid" CHECK (("staff_profile"."job_title" is null or length("staff_profile"."job_title") between 1 and 80) and ("staff_profile"."bio" is null or length("staff_profile"."bio") between 1 and 1000));--> statement-breakpoint
-- Resources may keep their own weekly hours; null follows the professionals' hours only.
ALTER TABLE "resource_pool" ADD COLUMN "weekly_hours" jsonb;
