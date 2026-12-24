-- Fire pending sync events first: an ALTER TABLE cannot run while the table has queued triggers.
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" IMMEDIATE;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "low_stock_alerts" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "retail_product" ADD COLUMN "low_stock_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "retail_product" ADD COLUMN "low_stock_alerted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "retail_product_low_stock_pending_idx" ON "retail_product" ("low_stock_since") WHERE "low_stock_since" IS NOT NULL AND "low_stock_alerted_at" IS NULL;--> statement-breakpoint
-- Tracks when a product enters the low-stock state (active, available <= threshold). Only a drop
-- in available stock leaves the period unannounced: new products, threshold edits and
-- reactivations are changes the team made on purpose, so they never send an alert.
CREATE FUNCTION sob_track_low_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  available integer := NEW.stock_on_hand - NEW.stock_reserved;
BEGIN
  IF NOT (NEW.active AND available <= NEW.low_stock_threshold) THEN
    NEW.low_stock_since := NULL;
    NEW.low_stock_alerted_at := NULL;
  ELSIF NEW.low_stock_since IS NULL THEN
    NEW.low_stock_since := clock_timestamp();
    IF TG_OP = 'INSERT' OR available >= OLD.stock_on_hand - OLD.stock_reserved THEN
      NEW.low_stock_alerted_at := NEW.low_stock_since;
    ELSE
      NEW.low_stock_alerted_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "retail_product_low_stock" BEFORE INSERT OR UPDATE OF "stock_on_hand", "stock_reserved", "low_stock_threshold", "active" ON "retail_product" FOR EACH ROW EXECUTE FUNCTION sob_track_low_stock();--> statement-breakpoint
UPDATE "retail_product" SET "low_stock_since" = now(), "low_stock_alerted_at" = now() WHERE "active" AND "stock_on_hand" - "stock_reserved" <= "low_stock_threshold";--> statement-breakpoint
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" DEFERRED;
