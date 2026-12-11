ALTER TABLE integration_api_key ADD COLUMN cloud boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE cloud_client (
  subject text PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES client_profile(id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE cloud_visit (
  appointment_id uuid PRIMARY KEY REFERENCES appointment(id) ON DELETE CASCADE,
  subject text NOT NULL REFERENCES cloud_client(subject) ON DELETE CASCADE,
  key_id uuid NOT NULL REFERENCES integration_api_key(id) ON DELETE CASCADE,
  delivered integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX cloud_visit_subject_idx ON cloud_visit(subject);
