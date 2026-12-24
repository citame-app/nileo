CREATE TABLE "fiscal_settings" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"legal_name" text DEFAULT '' NOT NULL,
	"tax_id" text DEFAULT '' NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"simplified_series" text DEFAULT 'T' NOT NULL,
	"full_series" text DEFAULT 'F' NOT NULL,
	"rectifying_series" text DEFAULT 'R' NOT NULL,
	"environment" text DEFAULT 'test' NOT NULL,
	"enabled_at" timestamp with time zone,
	"updated_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiscal_settings_singleton" CHECK ("id" = 1),
	CONSTRAINT "fiscal_settings_valid" CHECK ("environment" in ('test', 'production')
		and "simplified_series" ~ '^[A-Z0-9]{1,6}$' and "full_series" ~ '^[A-Z0-9]{1,6}$'
		and "rectifying_series" ~ '^[A-Z0-9]{1,6}$'
		and "simplified_series" <> "full_series" and "simplified_series" <> "rectifying_series"
		and "full_series" <> "rectifying_series"
		and (not "enabled" or (length(btrim("legal_name")) > 0 and length("tax_id") = 9 and "enabled_at" is not null)))
);--> statement-breakpoint
CREATE TABLE "fiscal_counter" (
	"series" text NOT NULL,
	"year" integer NOT NULL,
	"last" integer NOT NULL,
	CONSTRAINT "fiscal_counter_series_year_pk" PRIMARY KEY("series","year")
);--> statement-breakpoint
CREATE TABLE "fiscal_chain" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_hash" text,
	"last_invoice_id" uuid,
	"records" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "fiscal_chain_singleton" CHECK ("id" = 1)
);--> statement-breakpoint
CREATE TABLE "fiscal_invoice" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"series" text NOT NULL,
	"year" integer NOT NULL,
	"number" integer NOT NULL,
	"full_number" text NOT NULL,
	"checkout_id" uuid NOT NULL REFERENCES "checkout"("id"),
	"refund_id" uuid REFERENCES "checkout_refund"("id"),
	"corrects_id" uuid REFERENCES "fiscal_invoice"("id"),
	"issued_at" timestamp with time zone NOT NULL,
	"issue_date" date NOT NULL,
	"issuer_name" text NOT NULL,
	"issuer_tax_id" text NOT NULL,
	"issuer_address" text NOT NULL,
	"recipient" jsonb,
	"lines" jsonb NOT NULL,
	"breakdown" jsonb NOT NULL,
	"total_cents" integer NOT NULL,
	"tax_cents" integer NOT NULL,
	"sequence" integer NOT NULL,
	"previous_hash" text,
	"hash" text NOT NULL,
	"record_timestamp" text NOT NULL,
	"qr_url" text NOT NULL,
	"aeat_status" text DEFAULT 'not_sent' NOT NULL,
	"aeat_payload" text NOT NULL,
	"aeat_response" text,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fiscal_invoice_number_unique" UNIQUE("series","year","number"),
	CONSTRAINT "fiscal_invoice_full_number_unique" UNIQUE("full_number"),
	CONSTRAINT "fiscal_invoice_sequence_unique" UNIQUE("sequence"),
	CONSTRAINT "fiscal_invoice_valid" CHECK ("kind" in ('F1', 'F2', 'F3', 'R1', 'R5') and "number" > 0
		and ("kind" in ('F1', 'F2') or "corrects_id" is not null)
		and ("kind" in ('R1', 'R5')) = ("refund_id" is not null)
		and (("kind" in ('F1', 'F3', 'R1')) = ("recipient" is not null))
		and (case when "kind" in ('R1', 'R5') then "total_cents" < 0 else "total_cents" > 0 end))
);--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_invoice_original_unique" ON "fiscal_invoice" ("checkout_id") WHERE "kind" in ('F1', 'F2');--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_invoice_refund_unique" ON "fiscal_invoice" ("refund_id") WHERE "refund_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "fiscal_invoice_replacement_unique" ON "fiscal_invoice" ("corrects_id") WHERE "kind" = 'F3';--> statement-breakpoint
CREATE INDEX "fiscal_invoice_issued_idx" ON "fiscal_invoice" ("issued_at", "id");--> statement-breakpoint
CREATE FUNCTION fiscal_invoice_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'fiscal invoices cannot be deleted' USING ERRCODE = 'check_violation';
	END IF;
	IF (to_jsonb(NEW) - 'aeat_status' - 'aeat_response') IS DISTINCT FROM (to_jsonb(OLD) - 'aeat_status' - 'aeat_response') THEN
		RAISE EXCEPTION 'fiscal invoices are immutable' USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER fiscal_invoice_immutable BEFORE UPDATE OR DELETE ON "fiscal_invoice"
FOR EACH ROW EXECUTE FUNCTION fiscal_invoice_immutable();
