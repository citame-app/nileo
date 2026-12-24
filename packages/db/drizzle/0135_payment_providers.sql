-- Online card and Bizum payments are no longer tied to Redsys: the provider is stored per payment.
ALTER TYPE "payment_method" RENAME VALUE 'redsys_card' TO 'online_card';--> statement-breakpoint
ALTER TYPE "payment_method" RENAME VALUE 'redsys_bizum' TO 'online_bizum';--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD COLUMN "provider_reference" text;--> statement-breakpoint
UPDATE "checkout_payment" SET "provider" = 'redsys' WHERE "method" IN ('online_card', 'online_bizum');--> statement-breakpoint
ALTER TABLE "checkout_payment" ADD CONSTRAINT "checkout_payment_provider_valid" CHECK (
  ("method" IN ('online_card', 'online_bizum')) = ("provider" IS NOT NULL)
  AND ("provider" IS NULL OR "provider" ~ '^[a-z][a-z0-9_]{1,31}$')
  AND ("provider_reference" IS NULL OR length("provider_reference") BETWEEN 1 AND 255)
);
