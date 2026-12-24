CREATE TABLE "chain_stock_shipment" (
	"id" uuid PRIMARY KEY NOT NULL,
	"centre_id" uuid REFERENCES "chain_centre"("id") ON DELETE SET NULL,
	"centre_name" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"lines" jsonb NOT NULL,
	"note" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_attempt_at" timestamp with time zone,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "chain_stock_shipment_valid" CHECK ("status" in ('pending', 'sending', 'delivered', 'failed', 'cancelled')
        and jsonb_typeof("lines") = 'array' and jsonb_array_length("lines") between 1 and 100
        and "attempts" >= 0 and ("note" is null or length("note") <= 300))
);--> statement-breakpoint
CREATE INDEX "chain_stock_shipment_created_idx" ON "chain_stock_shipment" ("created_at");--> statement-breakpoint
CREATE INDEX "chain_stock_shipment_open_idx" ON "chain_stock_shipment" ("last_attempt_at") WHERE "status" in ('pending', 'sending');--> statement-breakpoint
CREATE TABLE "chain_stock_arrival" (
	"id" uuid PRIMARY KEY NOT NULL,
	"shipment_id" uuid NOT NULL,
	"from_name" text NOT NULL,
	"api_key_id" uuid,
	"lines" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chain_stock_arrival_shipment_id_unique" UNIQUE("shipment_id")
);--> statement-breakpoint
CREATE INDEX "chain_stock_arrival_received_idx" ON "chain_stock_arrival" ("received_at");
