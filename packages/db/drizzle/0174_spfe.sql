-- PRE submissions are never commercial delivery receipts.
CREATE TABLE fiscal_spfe_pre (
  id uuid PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES fiscal_b2b(message_id),
  action text NOT NULL,
  state text NOT NULL CHECK(state IN ('pending','accepted','rejected','unknown')),
  created_at timestamptz NOT NULL DEFAULT now(),
  response text,
  UNIQUE(message_id,action)
);
