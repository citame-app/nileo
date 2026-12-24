CREATE TABLE "chain_centre" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"sealed_key" text NOT NULL,
	"key_prefix" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"address" text,
	"show_in_booking" boolean DEFAULT true NOT NULL,
	"created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "chain_centre_url_unique" UNIQUE("url"),
	CONSTRAINT "chain_centre_valid" CHECK (length(btrim("name")) between 1 and 80
        and "url" ~ '^https://[^/?#]+$'
        and ("last_error" is null or "last_error" in ('unreachable', 'rejected', 'invalid', 'not_shared')))
);
