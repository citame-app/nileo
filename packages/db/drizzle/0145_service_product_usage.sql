CREATE TABLE "service_product_usage" (
	"service_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"quantity" numeric NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "service_product_usage_service_id_product_id_pk" PRIMARY KEY("service_id","product_id"),
	CONSTRAINT "service_product_usage_quantity_valid" CHECK ("quantity" > 0 and "quantity" <= 9999 and scale("quantity") <= 3)
);--> statement-breakpoint
ALTER TABLE "service_product_usage" ADD CONSTRAINT "service_product_usage_service_id_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."service"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_product_usage" ADD CONSTRAINT "service_product_usage_product_id_retail_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."retail_product"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_product_usage_product_idx" ON "service_product_usage" USING btree ("product_id");--> statement-breakpoint
CREATE TABLE "product_usage_carry" (
	"product_id" uuid PRIMARY KEY NOT NULL,
	"carry" numeric DEFAULT '0' NOT NULL,
	CONSTRAINT "product_usage_carry_valid" CHECK ("carry" >= 0 and "carry" < 1)
);--> statement-breakpoint
ALTER TABLE "product_usage_carry" ADD CONSTRAINT "product_usage_carry_product_id_retail_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."retail_product"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE TABLE "appointment_product_usage" (
	"id" uuid PRIMARY KEY NOT NULL,
	"appointment_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"quantity" numeric NOT NULL,
	"units" integer NOT NULL,
	"deducted" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	CONSTRAINT "appointment_product_usage_valid" CHECK ("quantity" > 0 and "units" >= 0 and "deducted" between 0 and "units")
);--> statement-breakpoint
ALTER TABLE "appointment_product_usage" ADD CONSTRAINT "appointment_product_usage_appointment_id_appointment_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointment_product_usage" ADD CONSTRAINT "appointment_product_usage_product_id_retail_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."retail_product"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "appointment_product_usage_active" ON "appointment_product_usage" USING btree ("appointment_id","product_id") WHERE "appointment_product_usage"."reversed_at" is null;--> statement-breakpoint
CREATE INDEX "appointment_product_usage_product_idx" ON "appointment_product_usage" USING btree ("product_id");
