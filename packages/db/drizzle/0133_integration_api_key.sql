-- Secret keys for integrations (see docs/integrations.md). Only the SHA-256 of a key is kept.
CREATE TABLE integration_api_key (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL,
  created_by text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT integration_api_key_name CHECK (length(name) BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE INDEX integration_api_key_created_idx ON integration_api_key (created_at);
