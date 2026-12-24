ALTER TABLE fiscal_delivery DROP CONSTRAINT fiscal_delivery_pkey, DROP CONSTRAINT fiscal_delivery_sequence_unique, ADD PRIMARY KEY(sequence), ADD COLUMN response text;
--> statement-breakpoint
UPDATE fiscal_delivery d SET response=i.aeat_response FROM fiscal_invoice i WHERE i.id=d.invoice_id;
--> statement-breakpoint
CREATE TABLE fiscal_action (
 sequence integer PRIMARY KEY REFERENCES fiscal_delivery(sequence),
 invoice_id uuid NOT NULL REFERENCES fiscal_invoice(id),
 operation text NOT NULL CHECK(operation IN ('correct','cancel')),
 request_id uuid NOT NULL UNIQUE,
 actor_id text NOT NULL,
 description text,
 reason text NOT NULL,
 previous_hash text NOT NULL,
 hash text NOT NULL,
 stamp text NOT NULL,
 payload text NOT NULL
);
--> statement-breakpoint
CREATE FUNCTION fiscal_action_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'immutable fiscal action' USING ERRCODE='check_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER fiscal_action_immutable BEFORE UPDATE OR DELETE ON fiscal_action FOR EACH ROW EXECUTE FUNCTION fiscal_action_immutable();
