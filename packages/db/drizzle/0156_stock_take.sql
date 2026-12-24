CREATE TYPE "public"."stock_take_status" AS ENUM('draft', 'finished');--> statement-breakpoint
CREATE TABLE "stock_take" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" integer GENERATED ALWAYS AS IDENTITY (sequence name "stock_take_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"status" "stock_take_status" DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"warehouse_id" uuid,
	"warehouse_name" text,
	"counted_on" date NOT NULL,
	"include_empty" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_by" text,
	"updated_by" text,
	"finished_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"difference_units" integer,
	"difference_cost_cents" bigint,
	"products_missing_cost" integer,
	CONSTRAINT "stock_take_number_unique" UNIQUE("number"),
	CONSTRAINT "stock_take_version_positive" CHECK ("stock_take"."version" > 0),
	CONSTRAINT "stock_take_note_valid" CHECK ("stock_take"."note" is null or length("stock_take"."note") between 1 and 500),
	CONSTRAINT "stock_take_finished_valid" CHECK (("stock_take"."status" = 'finished') = ("stock_take"."finished_at" is not null and "stock_take"."difference_units" is not null and "stock_take"."products_missing_cost" is not null))
);
--> statement-breakpoint
CREATE TABLE "stock_take_line" (
	"stock_take_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"counted" integer NOT NULL,
	"expected" integer NOT NULL,
	"recorded_quantity" integer,
	"quantity_delta" integer,
	"unit_cost_cents" integer,
	CONSTRAINT "stock_take_line_stock_take_id_product_id_pk" PRIMARY KEY("stock_take_id","product_id"),
	CONSTRAINT "stock_take_line_quantities_valid" CHECK ("stock_take_line"."counted" between 0 and 999999999 and "stock_take_line"."expected" between 0 and 999999999)
);
--> statement-breakpoint
ALTER TABLE "stock_take" ADD CONSTRAINT "stock_take_warehouse_id_inventory_warehouse_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."inventory_warehouse"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_take" ADD CONSTRAINT "stock_take_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_take" ADD CONSTRAINT "stock_take_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_take" ADD CONSTRAINT "stock_take_finished_by_user_id_fk" FOREIGN KEY ("finished_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_take_line" ADD CONSTRAINT "stock_take_line_stock_take_id_stock_take_id_fk" FOREIGN KEY ("stock_take_id") REFERENCES "public"."stock_take"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_take_line" ADD CONSTRAINT "stock_take_line_product_id_retail_product_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."retail_product"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_take_status_number_idx" ON "stock_take" USING btree ("status","number");
