-- Counter payment methods the owner can enable, rename and extend (Bizum, transfer, PayPal...).
-- Each one has a kind so the cash drawer and the reports still classify it: a cash-kind method
-- is stored as a `cash` payment, a card-kind one as `external_card`, and the rest as
-- `external_other`. The two built-in rows keep their method; a null name uses the default label.
ALTER TYPE "public"."payment_method" ADD VALUE IF NOT EXISTS 'external_other';--> statement-breakpoint
CREATE TABLE "counter_payment_method" (
	"id" uuid PRIMARY KEY NOT NULL,
	"builtin" text,
	"name" text,
	"kind" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "counter_payment_method_builtin_unique" UNIQUE("builtin"),
	CONSTRAINT "counter_payment_method_builtin_valid" CHECK ("counter_payment_method"."builtin" is null or ("counter_payment_method"."builtin" = 'cash' and "counter_payment_method"."kind" = 'cash') or ("counter_payment_method"."builtin" = 'external_card' and "counter_payment_method"."kind" = 'card')),
	CONSTRAINT "counter_payment_method_kind_valid" CHECK ("counter_payment_method"."kind" in ('cash', 'card', 'other')),
	CONSTRAINT "counter_payment_method_name_valid" CHECK (("counter_payment_method"."name" is null and "counter_payment_method"."builtin" is not null) or length(btrim("counter_payment_method"."name")) between 1 and 60),
	CONSTRAINT "counter_payment_method_position_valid" CHECK ("counter_payment_method"."position" between 0 and 1000)
);
--> statement-breakpoint
INSERT INTO "counter_payment_method" ("id", "builtin", "name", "kind", "position") VALUES
	('01900000-0000-7000-8000-000000000001', 'cash', NULL, 'cash', 0),
	('01900000-0000-7000-8000-000000000002', 'external_card', NULL, 'card', 1);--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD COLUMN "counter_method_id" uuid;--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD COLUMN "method_label" text;--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD CONSTRAINT "checkout_payment_counter_method_id_counter_payment_method_id_fk" FOREIGN KEY ("counter_method_id") REFERENCES "public"."counter_payment_method"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD CONSTRAINT "checkout_payment_method_label_valid" CHECK ("checkout_payment"."method_label" is null or length("checkout_payment"."method_label") between 1 and 60);--> statement-breakpoint
-- Each sale line may name its own professional; null keeps the receipt's seller.
ALTER TABLE "checkout_line" ADD COLUMN "staff_id" uuid;--> statement-breakpoint
ALTER TABLE "checkout_line" ADD CONSTRAINT "checkout_line_staff_id_staff_profile_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profile"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkout_line_staff_idx" ON "checkout_line" USING btree ("staff_id") WHERE "checkout_line"."staff_id" is not null;--> statement-breakpoint
-- Tips can be switched off, and receipts and invoices can carry a footer.
ALTER TABLE "salon_settings" ADD COLUMN "tips_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "receipt_footer" text;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_receipt_footer_valid" CHECK ("receipt_footer" is null or length("receipt_footer") between 1 and 500);--> statement-breakpoint
-- A late cancellation or no-show fee that the deposit did not cover stays pending until it is
-- collected at the counter or waived with a reason. Cards are never charged automatically.
CREATE TABLE "cancellation_fee" (
	"id" uuid PRIMARY KEY NOT NULL,
	"appointment_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"staff_id" uuid,
	"kind" text NOT NULL,
	"fee_cents" integer NOT NULL,
	"covered_cents" integer DEFAULT 0 NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"checkout_id" uuid,
	"waiver_reason" text,
	"waived_by" text,
	"waived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cancellation_fee_appointment_unique" UNIQUE("appointment_id"),
	CONSTRAINT "cancellation_fee_kind_valid" CHECK ("cancellation_fee"."kind" in ('late_cancellation', 'no_show')),
	CONSTRAINT "cancellation_fee_money_valid" CHECK ("cancellation_fee"."amount_cents" between 1 and 999999999 and "cancellation_fee"."covered_cents" >= 0 and "cancellation_fee"."fee_cents" = "cancellation_fee"."covered_cents" + "cancellation_fee"."amount_cents"),
	CONSTRAINT "cancellation_fee_status_valid" CHECK (("cancellation_fee"."status" = 'pending' and "cancellation_fee"."waived_at" is null) or ("cancellation_fee"."status" = 'waived' and "cancellation_fee"."waived_at" is not null and length("cancellation_fee"."waiver_reason") between 3 and 300))
);
--> statement-breakpoint
ALTER TABLE "cancellation_fee" ADD CONSTRAINT "cancellation_fee_appointment_id_appointment_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cancellation_fee" ADD CONSTRAINT "cancellation_fee_client_id_client_profile_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client_profile"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cancellation_fee" ADD CONSTRAINT "cancellation_fee_staff_id_staff_profile_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profile"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cancellation_fee" ADD CONSTRAINT "cancellation_fee_checkout_id_checkout_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "public"."checkout"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cancellation_fee" ADD CONSTRAINT "cancellation_fee_waived_by_user_id_fk" FOREIGN KEY ("waived_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cancellation_fee_pending_idx" ON "cancellation_fee" USING btree ("created_at") WHERE "cancellation_fee"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "cancellation_fee_client_idx" ON "cancellation_fee" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cancellation_fee_checkout_unique" ON "cancellation_fee" USING btree ("checkout_id") WHERE "cancellation_fee"."checkout_id" is not null;
