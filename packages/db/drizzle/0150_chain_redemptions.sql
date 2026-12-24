ALTER TYPE "payment_method" ADD VALUE IF NOT EXISTS 'chain';--> statement-breakpoint
CREATE TABLE "chain_redemption" (
	"id" uuid PRIMARY KEY NOT NULL,
	"api_key_id" uuid,
	"centre_name" text NOT NULL,
	"centre_url" text NOT NULL,
	"kind" text,
	"gift_card_id" uuid REFERENCES "gift_card"("id"),
	"pass_unit_id" uuid REFERENCES "pass_unit"("id"),
	"client_id" uuid REFERENCES "client_profile"("id"),
	"points" integer,
	"value_cents" integer DEFAULT 0 NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	CONSTRAINT "chain_redemption_valid" CHECK ("status" in ('redeemed', 'reversed') and "value_cents" between 0 and 999999999
        and ("kind" is null or "kind" in ('gift_card', 'pass', 'points'))
        and ("status" = 'reversed' or ("kind" is not null and "value_cents" > 0))
        and ("kind" is distinct from 'gift_card' or "gift_card_id" is not null)
        and ("kind" is distinct from 'pass' or "pass_unit_id" is not null)
        and ("kind" is distinct from 'points' or ("client_id" is not null and "points" > 0)))
);--> statement-breakpoint
CREATE INDEX "chain_redemption_created_idx" ON "chain_redemption" ("created_at");--> statement-breakpoint
CREATE TABLE "chain_payment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"centre_id" uuid REFERENCES "chain_centre"("id") ON DELETE SET NULL,
	"centre_name" text NOT NULL,
	"checkout_id" uuid NOT NULL REFERENCES "checkout"("id"),
	"payment_id" uuid REFERENCES "checkout_payment"("id"),
	"kind" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"requested_cents" integer NOT NULL,
	"value_cents" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redeemed_at" timestamp with time zone,
	"reversed_at" timestamp with time zone,
	CONSTRAINT "chain_payment_payment_id_unique" UNIQUE("payment_id"),
	CONSTRAINT "chain_payment_actor_key_unique" UNIQUE("created_by","idempotency_key"),
	CONSTRAINT "chain_payment_valid" CHECK ("status" in ('pending', 'redeemed', 'failed', 'reversing', 'reversed')
        and "kind" in ('gift_card', 'pass', 'points')
        and "requested_cents" between 1 and 999999999
        and ("value_cents" is null or "value_cents" between 0 and "requested_cents")
        and "attempts" >= 0
        and ("status" <> 'redeemed' or ("payment_id" is not null and "value_cents" > 0)))
);--> statement-breakpoint
CREATE INDEX "chain_payment_checkout_idx" ON "chain_payment" ("checkout_id");--> statement-breakpoint
CREATE INDEX "chain_payment_redeemed_idx" ON "chain_payment" ("redeemed_at");--> statement-breakpoint
CREATE INDEX "chain_payment_open_idx" ON "chain_payment" ("last_attempt_at") WHERE "status" in ('pending', 'reversing');--> statement-breakpoint
ALTER TABLE "gift_card_movement" ALTER COLUMN "checkout_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "gift_card_movement" ADD CONSTRAINT "gift_card_movement_checkout_valid" CHECK ("checkout_id" is not null or "event_key" like 'chain-%');
