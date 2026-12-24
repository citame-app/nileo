CREATE TABLE fiscal_b2b (
 seq bigserial PRIMARY KEY,
 message_id uuid NOT NULL UNIQUE,
 reference text NOT NULL,
 direction text NOT NULL CHECK(direction IN ('in','out')),
 state text NOT NULL CHECK(state IN ('invoice','accepted','rejected','paid','partial')),
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(reference,state,message_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fiscal_b2b_once ON fiscal_b2b(reference,state) WHERE state <> 'partial';
--> statement-breakpoint
CREATE TRIGGER fiscal_b2b_immutable BEFORE UPDATE OR DELETE ON fiscal_b2b FOR EACH ROW EXECUTE FUNCTION fiscal_action_immutable();
--> statement-breakpoint
CREATE TABLE fiscal_b2b_receipt (
 message_id uuid PRIMARY KEY REFERENCES fiscal_b2b(message_id),
 receipt text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
