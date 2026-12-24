-- Every price a service has had, so offers can disclose the lowest price of the previous
-- 30 days (Spanish retail law art. 20, EU Directive 2019/2161). Written by a trigger, so
-- web, desktop sync, imports and SQL maintenance all record it.
CREATE TABLE "service_price_history" (
	"id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	"service_id" uuid NOT NULL REFERENCES "service"("id") ON DELETE cascade,
	"price_cents" integer NOT NULL,
	"price_type" text NOT NULL,
	"currency" text NOT NULL,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "service_price_history_service_idx" ON "service_price_history" ("service_id", "valid_from");--> statement-breakpoint
INSERT INTO "service_price_history" ("service_id", "price_cents", "price_type", "currency", "valid_from")
SELECT "id", "price_cents", "price_type", "currency", "created_at" FROM "service";--> statement-breakpoint
CREATE FUNCTION service_price_history_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.price_cents IS DISTINCT FROM OLD.price_cents
     OR NEW.price_type IS DISTINCT FROM OLD.price_type
     OR NEW.currency IS DISTINCT FROM OLD.currency THEN
    INSERT INTO service_price_history (service_id, price_cents, price_type, currency, valid_from)
    VALUES (NEW.id, NEW.price_cents, NEW.price_type, NEW.currency, clock_timestamp());
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER service_price_history_record AFTER INSERT OR UPDATE ON "service"
FOR EACH ROW EXECUTE FUNCTION service_price_history_record();
