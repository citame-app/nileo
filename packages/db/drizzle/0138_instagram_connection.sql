CREATE TABLE "instagram_connection" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"sealed_token" text NOT NULL,
	"account_id" text NOT NULL,
	"username" text NOT NULL,
	"expires_at" timestamp with time zone,
	"refreshed_at" timestamp with time zone NOT NULL,
	"connected_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instagram_connection_singleton" CHECK ("id" = 1),
	CONSTRAINT "instagram_connection_valid" CHECK ("account_id" ~ '^\d{1,40}$' AND length("username") BETWEEN 1 AND 64 AND "sealed_token" ~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$')
);
