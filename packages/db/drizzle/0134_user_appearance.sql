CREATE TABLE "user_appearance" (
	"user_id" text PRIMARY KEY NOT NULL REFERENCES "user"("id") ON DELETE cascade,
	"theme_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
