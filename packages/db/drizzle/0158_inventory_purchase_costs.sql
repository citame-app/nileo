-- Purchase price per delivery line: the product keeps its last purchase price and a weighted average.
ALTER TABLE "retail_product" ADD COLUMN "last_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "retail_product" ADD COLUMN "last_cost_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "retail_product" ADD COLUMN "average_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "retail_product" ADD CONSTRAINT "retail_product_purchase_cost_valid" CHECK (("retail_product"."last_cost_cents" is null) = ("retail_product"."last_cost_at" is null) and ("retail_product"."last_cost_cents" is null or "retail_product"."last_cost_cents" between 0 and 999999999) and ("retail_product"."average_cost_cents" is null or "retail_product"."average_cost_cents" between 0 and 999999999));--> statement-breakpoint
-- Supplier orders can carry the agreed unit cost, which prefills the delivery line.
ALTER TABLE "purchase_order_line" ADD COLUMN "unit_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "purchase_order_line" ADD CONSTRAINT "purchase_order_line_cost_valid" CHECK ("purchase_order_line"."unit_cost_cents" is null or "purchase_order_line"."unit_cost_cents" between 0 and 999999999);--> statement-breakpoint
-- Typed reasons for manual adjustments; legacy rows keep a null code and their free-text reason.
ALTER TABLE "stock_movement" ADD COLUMN "reason_code" text;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "client_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD COLUMN "staff_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_client_id_client_profile_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."client_profile"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_staff_id_staff_profile_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_profile"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_reason_code_valid" CHECK ("stock_movement"."reason_code" is null or "stock_movement"."reason_code" in ('receipt', 'internal_use', 'breakage', 'expired', 'gift', 'count_correction', 'other'));--> statement-breakpoint
ALTER TABLE "stock_movement" ADD CONSTRAINT "stock_movement_usage_people_valid" CHECK (("stock_movement"."client_id" is null and "stock_movement"."staff_id" is null) or "stock_movement"."kind" = 'consume');--> statement-breakpoint
CREATE INDEX "stock_movement_reason_code_idx" ON "stock_movement" USING btree ("reason_code") WHERE "stock_movement"."reason_code" is not null;
