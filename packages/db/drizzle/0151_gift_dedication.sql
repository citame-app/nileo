ALTER TABLE "gift_card" ADD COLUMN "recipient_name" text;--> statement-breakpoint
ALTER TABLE "gift_card" ADD COLUMN "sender_name" text;--> statement-breakpoint
ALTER TABLE "gift_card" ADD COLUMN "gift_message" text;--> statement-breakpoint
ALTER TABLE "gift_card" ADD COLUMN "recipient_email" text;--> statement-breakpoint
ALTER TABLE "gift_card" ADD COLUMN "send_on" text;--> statement-breakpoint
ALTER TABLE "gift_card" ADD COLUMN "recipient_notified_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "gift_card_recipient_due_idx" ON "gift_card" ("send_on","id") WHERE "recipient_email" is not null and "recipient_notified_at" is null and "status" = 'active';
