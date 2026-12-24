CREATE TABLE "client_message" (
	"id" uuid PRIMARY KEY NOT NULL,
	"client_id" uuid NOT NULL REFERENCES "client_profile"("id") ON DELETE CASCADE,
	"author" text NOT NULL,
	"author_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
	"body" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_message_valid" CHECK ("author" in ('client', 'staff') AND length(btrim("body")) BETWEEN 1 AND 2000 AND length("idempotency_key") BETWEEN 1 AND 100)
);--> statement-breakpoint
CREATE UNIQUE INDEX "client_message_request_unique" ON "client_message" ("author_user_id", "idempotency_key");--> statement-breakpoint
CREATE INDEX "client_message_thread_idx" ON "client_message" ("client_id", "created_at", "id");--> statement-breakpoint
CREATE TABLE "client_message_read" (
	"client_id" uuid PRIMARY KEY NOT NULL REFERENCES "client_profile"("id") ON DELETE CASCADE,
	"client_read_at" timestamp with time zone,
	"staff_read_at" timestamp with time zone
);--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sync_record_live_view AFTER INSERT OR UPDATE OR DELETE ON "client_message"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync_record_live_view('messages');--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sync_record_live_view AFTER INSERT OR UPDATE OR DELETE ON "client_message_read"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sync_record_live_view('messages');
