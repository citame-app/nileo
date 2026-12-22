-- Counter improvements for appointments (22/12/2026).
--
-- `adjusted_from_cents` keeps the booked price of a service whose price was changed at the counter.
-- A visit with several receipts can be paid with any counter method, and its whole balance can go
-- to a terminal in one charge: `visit_checkout_ids` are the receipts that charge pays.
ALTER TABLE "checkout_line" ADD COLUMN "adjusted_from_cents" integer;--> statement-breakpoint
ALTER TABLE "visit_payment" ADD COLUMN "counter_method_id" uuid REFERENCES "counter_payment_method"("id");--> statement-breakpoint
ALTER TABLE "visit_payment" DROP CONSTRAINT "visit_payment_manual_tender";--> statement-breakpoint
ALTER TABLE "visit_payment" ADD CONSTRAINT "visit_payment_manual_tender" CHECK ("method" in ('cash', 'external_card', 'external_other'));--> statement-breakpoint
ALTER TABLE "terminal_charge" ADD COLUMN "visit_appointment_id" uuid REFERENCES "appointment"("id");--> statement-breakpoint
ALTER TABLE "terminal_charge" ADD COLUMN "visit_checkout_ids" uuid[];--> statement-breakpoint
ALTER TABLE "terminal_charge" ADD CONSTRAINT "terminal_charge_visit_valid" CHECK (("visit_appointment_id" is null) = ("visit_checkout_ids" is null) and ("visit_checkout_ids" is null or "checkout_id" = any("visit_checkout_ids")));
