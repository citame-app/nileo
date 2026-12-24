-- Marketing: yearly campaigns (a fixed date or the nth weekday of a month), a preferred local
-- delivery slot, and an index for booking attribution after each sent delivery.
ALTER TABLE "marketing_campaign" ADD COLUMN "annual_rule" jsonb;--> statement-breakpoint
ALTER TABLE "marketing_campaign" ADD COLUMN "send_window" text;--> statement-breakpoint
ALTER TABLE "marketing_campaign" DROP CONSTRAINT "marketing_campaign_valid";--> statement-breakpoint
ALTER TABLE "marketing_campaign" ADD CONSTRAINT "marketing_campaign_valid" CHECK ("channel" in ('email','sms','optimized') and "trigger" in ('manual','first_visit','inactive','birthday','annual') and "status" in ('draft','scheduled','active','completed','cancelled') and "version">0 and "delay_minutes" between 0 and 525600 and "birthday_lead_days" between 0 and 30);--> statement-breakpoint
ALTER TABLE "marketing_campaign" ADD CONSTRAINT "marketing_campaign_annual_valid" CHECK (("trigger" = 'annual') = ("annual_rule" is not null) and ("annual_rule" is null or jsonb_typeof("annual_rule") = 'object') and ("send_window" is null or "send_window" in ('morning','afternoon','evening')));--> statement-breakpoint
CREATE INDEX "marketing_delivery_attribution_idx" ON "marketing_delivery" ("client_id","sent_at") WHERE "status" = 'sent';--> statement-breakpoint
-- Happy Hours: every timed promotion becomes a weekly schedule with one window carrying the
-- promotion's own discount. The legacy fields stay as the first window for older clients.
UPDATE "promotion" SET "terms" = jsonb_set("terms", '{timing,windows}', jsonb_build_array(jsonb_build_object('weekdays', "terms"->'timing'->'weekdays', 'startMinute', "terms"->'timing'->'startMinute', 'endMinute', "terms"->'timing'->'endMinute', 'value', "terms"->'value'))) WHERE jsonb_typeof("terms") = 'object' AND jsonb_typeof("terms"->'timing') = 'object' AND NOT ("terms"->'timing' ? 'windows');
