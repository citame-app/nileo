CREATE TABLE fiscal_delivery (
  invoice_id uuid PRIMARY KEY REFERENCES fiscal_invoice(id),
  environment text NOT NULL CHECK (environment IN ('test','production')),
  sequence integer NOT NULL CONSTRAINT fiscal_delivery_sequence_unique UNIQUE,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome text
);
--> statement-breakpoint
CREATE INDEX fiscal_delivery_waiting ON fiscal_delivery(sequence) WHERE finished_at IS NULL;
