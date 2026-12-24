CREATE TABLE fiscal_journal (
 position integer PRIMARY KEY,
 occurred_at timestamptz NOT NULL,
 invoice_id uuid UNIQUE REFERENCES fiscal_invoice(id),
 event text NOT NULL,
 previous_hash text,
 hash text NOT NULL,
 document text NOT NULL,
 signed_record text
);
--> statement-breakpoint
CREATE TRIGGER fiscal_journal_immutable BEFORE UPDATE OR DELETE ON fiscal_journal FOR EACH ROW EXECUTE FUNCTION fiscal_action_immutable();
