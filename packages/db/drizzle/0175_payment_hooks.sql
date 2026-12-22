-- Payment connections (22/12/2026).
--
-- A counter method can be connected to a card terminal or a cash machine: choosing it sends the
-- amount to `terminal_url`, and `terminal_charge` follows that attempt until the device answers.
-- `payment_hook` lists the addresses told about every confirmed payment or refund. A trigger fills
-- its outbox in the same transaction as the payment, so no way of charging can skip it.
--
-- Receipts of an appointment can be revised before they are paid: `extra` marks what was added to
-- the booked services and `manual_discount_cents` keeps the discount the operator asked for.
ALTER TABLE "counter_payment_method" ADD COLUMN "terminal_url" text;--> statement-breakpoint
ALTER TABLE "counter_payment_method" ADD COLUMN "terminal_secret" text;--> statement-breakpoint
ALTER TABLE "counter_payment_method" ADD CONSTRAINT "counter_payment_method_terminal_valid" CHECK (("terminal_url" is null) = ("terminal_secret" is null) and ("terminal_url" is null or length("terminal_url") between 1 and 2000));--> statement-breakpoint
ALTER TABLE "checkout" ADD COLUMN "manual_discount_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "checkout_line" ADD COLUMN "extra" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE "terminal_charge" (
  "id" uuid PRIMARY KEY NOT NULL,
  "checkout_id" uuid NOT NULL REFERENCES "checkout"("id"),
  "counter_method_id" uuid NOT NULL REFERENCES "counter_payment_method"("id"),
  "amount_cents" integer NOT NULL,
  "status" text DEFAULT 'waiting' NOT NULL,
  "reference" text,
  "message" text,
  "payment_id" uuid REFERENCES "checkout_payment"("id"),
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "created_by" text REFERENCES "user"("id") ON DELETE set null,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "terminal_charge_idempotency_unique" UNIQUE("checkout_id","idempotency_key"),
  CONSTRAINT "terminal_charge_valid" CHECK ("amount_cents" between 1 and 999999999 and "status" in ('waiting', 'approved', 'declined', 'cancelled', 'expired', 'failed', 'unrecorded', 'resolved'))
);--> statement-breakpoint
CREATE UNIQUE INDEX "terminal_charge_waiting_unique" ON "terminal_charge" ("checkout_id") WHERE "status" = 'waiting';--> statement-breakpoint
CREATE TABLE "payment_hook" (
  "id" uuid PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "url" text NOT NULL,
  "secret" text NOT NULL,
  "events" text[] NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" text REFERENCES "user"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "payment_hook_valid" CHECK (length(btrim("name")) between 1 and 60 and length("url") between 1 and 2000 and cardinality("events") > 0 and "events" <@ array['payment.succeeded', 'payment.refunded'])
);--> statement-breakpoint
CREATE TABLE "payment_hook_delivery" (
  "id" uuid PRIMARY KEY NOT NULL,
  "hook_id" uuid NOT NULL REFERENCES "payment_hook"("id") ON DELETE cascade,
  "event" text NOT NULL,
  "payment_id" uuid NOT NULL REFERENCES "checkout_payment"("id") ON DELETE cascade,
  "refund_id" uuid REFERENCES "checkout_refund"("id") ON DELETE cascade,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now(),
  "delivered_at" timestamp with time zone,
  "response_status" integer,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "payment_hook_delivery_due_idx" ON "payment_hook_delivery" ("next_attempt_at") WHERE "next_attempt_at" is not null;--> statement-breakpoint
CREATE INDEX "payment_hook_delivery_hook_idx" ON "payment_hook_delivery" ("hook_id","created_at");--> statement-breakpoint
CREATE FUNCTION sob_enqueue_payment_hooks() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NULL; END IF;
  IF TG_TABLE_NAME = 'checkout_payment' THEN
    INSERT INTO public.payment_hook_delivery (id, hook_id, event, payment_id)
      SELECT gen_random_uuid(), h.id, 'payment.succeeded', NEW.id
      FROM public.payment_hook h WHERE h.enabled AND 'payment.succeeded' = ANY(h.events);
  ELSE
    INSERT INTO public.payment_hook_delivery (id, hook_id, event, payment_id, refund_id)
      SELECT gen_random_uuid(), h.id, 'payment.refunded', NEW.payment_id, NEW.id
      FROM public.payment_hook h WHERE h.enabled AND 'payment.refunded' = ANY(h.events);
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER checkout_payment_hooks AFTER INSERT OR UPDATE OF status ON "checkout_payment" FOR EACH ROW WHEN (NEW.status = 'succeeded') EXECUTE FUNCTION sob_enqueue_payment_hooks();--> statement-breakpoint
CREATE TRIGGER checkout_refund_hooks AFTER INSERT OR UPDATE OF status ON "checkout_refund" FOR EACH ROW WHEN (NEW.status = 'succeeded') EXECUTE FUNCTION sob_enqueue_payment_hooks();
