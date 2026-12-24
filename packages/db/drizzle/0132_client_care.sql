-- Client care record: body type and skin/hair details, notes pinned on the 3D body (tattoos,
-- moles, precautions) and IPL sessions. Private to the team; synced to Desktop replicas that ask
-- for it as one `client_care` change per client (see docs/client-care.md).
CREATE TABLE client_care_profile (
  client_id uuid PRIMARY KEY REFERENCES client_profile(id) ON DELETE CASCADE,
  body_type text NOT NULL DEFAULT 'female',
  fitzpatrick smallint,
  hair_color text,
  alerts text NOT NULL DEFAULT '',
  updated_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_care_profile_valid CHECK (
    body_type IN ('female', 'male')
    AND (fitzpatrick IS NULL OR fitzpatrick BETWEEN 1 AND 6)
    AND (hair_color IS NULL OR hair_color IN ('black', 'dark_brown', 'light_brown', 'blond', 'red', 'grey_white'))
    AND length(alerts) <= 2000
  )
);
--> statement-breakpoint
CREATE TABLE client_body_mark (
  id uuid PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES client_profile(id) ON DELETE CASCADE,
  region text NOT NULL,
  x real NOT NULL,
  y real NOT NULL,
  z real NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  note text NOT NULL DEFAULT '',
  avoid_ipl boolean NOT NULL DEFAULT false,
  created_by text REFERENCES "user"(id) ON DELETE SET NULL,
  updated_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT client_body_mark_valid CHECK (
    kind IN ('tattoo', 'mole', 'scar', 'pigmentation', 'precaution', 'other')
    AND region ~ '^[a-z_]{3,20}$'
    AND x BETWEEN -2 AND 2 AND y BETWEEN -1 AND 3 AND z BETWEEN -2 AND 2
    AND length(btrim(label)) BETWEEN 1 AND 80
    AND length(note) <= 2000
  )
);
--> statement-breakpoint
CREATE INDEX client_body_mark_active_client_idx ON client_body_mark (client_id) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE TABLE client_ipl_session (
  id uuid PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES client_profile(id) ON DELETE CASCADE,
  appointment_id uuid REFERENCES appointment(id) ON DELETE SET NULL,
  performed_on date NOT NULL,
  region text NOT NULL,
  fitzpatrick smallint,
  hair_color text,
  filter_nm integer,
  fluence_tenths integer,
  pulse_tenths integer,
  shots integer,
  reaction text NOT NULL DEFAULT 'none',
  next_weeks smallint,
  notes text NOT NULL DEFAULT '',
  created_by text REFERENCES "user"(id) ON DELETE SET NULL,
  updated_by text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT client_ipl_session_valid CHECK (
    region ~ '^[a-z_]{3,20}$'
    AND (fitzpatrick IS NULL OR fitzpatrick BETWEEN 1 AND 6)
    AND (hair_color IS NULL OR hair_color IN ('black', 'dark_brown', 'light_brown', 'blond', 'red', 'grey_white'))
    AND (filter_nm IS NULL OR filter_nm BETWEEN 400 AND 1200)
    AND (fluence_tenths IS NULL OR fluence_tenths BETWEEN 1 AND 600)
    AND (pulse_tenths IS NULL OR pulse_tenths BETWEEN 1 AND 2000)
    AND (shots IS NULL OR shots BETWEEN 0 AND 20000)
    AND reaction IN ('none', 'erythema', 'perifollicular_edema', 'intense', 'burn')
    AND (next_weeks IS NULL OR next_weeks BETWEEN 1 AND 52)
    AND length(notes) <= 2000
  )
);
--> statement-breakpoint
CREATE INDEX client_ipl_session_active_client_idx ON client_ipl_session (client_id, performed_on) WHERE deleted_at IS NULL;
--> statement-breakpoint
-- Any change re-announces the client's whole care record (never a tombstone: removing one mark
-- leaves the record).
CREATE CONSTRAINT TRIGGER sync_record_client_care_profile AFTER INSERT OR UPDATE OR DELETE ON client_care_profile
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync_record_change('client_care', 'client_id', 'parent');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sync_record_client_body_mark AFTER INSERT OR UPDATE OR DELETE ON client_body_mark
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync_record_change('client_care', 'client_id', 'parent');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sync_record_client_ipl_session AFTER INSERT OR UPDATE OR DELETE ON client_ipl_session
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync_record_change('client_care', 'client_id', 'parent');
