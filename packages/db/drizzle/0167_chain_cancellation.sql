CREATE TABLE "chain_stock_cancellation" (
  "shipment_id" uuid PRIMARY KEY,
  "api_key_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
