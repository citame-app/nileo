CREATE TABLE "payment_settings" (
  "id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
  "revision" integer NOT NULL,
  "ciphertext" text NOT NULL,
  "updated_by" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "payment_settings_singleton" CHECK ("id" = 1),
  CONSTRAINT "payment_settings_revision_positive" CHECK ("revision" > 0)
);
