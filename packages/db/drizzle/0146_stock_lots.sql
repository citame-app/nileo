-- Fire pending sync events first: a trigger cannot be added while the table has queued events.
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" IMMEDIATE;--> statement-breakpoint
CREATE TABLE "stock_lot" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product_id" uuid NOT NULL,
	"code" text,
	"expires_on" date,
	"received_quantity" integer NOT NULL,
	"quantity" integer NOT NULL,
	"receipt_id" uuid,
	"movement_id" uuid,
	"expiry_alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_lot_valid" CHECK (("code" is not null or "expires_on" is not null) and ("code" is null or length(btrim("code")) between 1 and 40) and "received_quantity" between 1 and 999999999 and "quantity" between 0 and "received_quantity")
);--> statement-breakpoint
ALTER TABLE "stock_lot" ADD CONSTRAINT "stock_lot_product_id_retail_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."retail_product"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_lot" ADD CONSTRAINT "stock_lot_receipt_id_stock_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."stock_receipt"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_lot" ADD CONSTRAINT "stock_lot_movement_id_stock_movement_id_fk" FOREIGN KEY ("movement_id") REFERENCES "public"."stock_movement"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_lot_product_idx" ON "stock_lot" USING btree ("product_id","expires_on") WHERE "stock_lot"."quantity" > 0;--> statement-breakpoint
CREATE INDEX "stock_lot_expiry_idx" ON "stock_lot" USING btree ("expires_on") WHERE "stock_lot"."quantity" > 0 and "stock_lot"."expires_on" is not null;--> statement-breakpoint
-- The expiry sweep only reads lots not announced yet, so announced lots leave this index.
CREATE INDEX "stock_lot_expiry_pending_idx" ON "stock_lot" USING btree ("expires_on") WHERE "stock_lot"."quantity" > 0 and "stock_lot"."expires_on" is not null and "stock_lot"."expiry_alerted_at" is null;--> statement-breakpoint
-- Every drop in stock takes units from the lot that expires first, whatever caused it: a sale, salon
-- use, a count or a completed service. Writing off a specific lot sets sob.lot_taken so the drop
-- it causes is not taken from a second lot.
CREATE FUNCTION sob_take_from_lots() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE
  remaining integer := OLD.stock_on_hand - NEW.stock_on_hand;
  lot record;
  taken integer;
BEGIN
  IF current_setting('sob.lot_taken', true) = 'on' THEN
    RETURN NULL;
  END IF;
  FOR lot IN
    SELECT id, quantity FROM stock_lot
    WHERE product_id = NEW.id AND quantity > 0
    ORDER BY expires_on NULLS LAST, created_at, id
    FOR UPDATE
  LOOP
    EXIT WHEN remaining <= 0;
    taken := least(remaining, lot.quantity);
    UPDATE stock_lot SET quantity = quantity - taken WHERE id = lot.id;
    remaining := remaining - taken;
  END LOOP;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "retail_product_take_from_lots" AFTER UPDATE OF "stock_on_hand" ON "retail_product"
FOR EACH ROW WHEN (NEW.stock_on_hand < OLD.stock_on_hand) EXECUTE FUNCTION sob_take_from_lots();--> statement-breakpoint
SET CONSTRAINTS "sync_record_live_view", "sync_record_salon_settings" DEFERRED;
