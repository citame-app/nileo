-- Punches from the Citame app (phones and the NSH desktops) say so in the working-time record.
ALTER TABLE "staff_time_entry" DROP CONSTRAINT "staff_time_entry_source_valid";--> statement-breakpoint
ALTER TABLE "staff_time_entry" ADD CONSTRAINT "staff_time_entry_source_valid" CHECK ("source" in ('web', 'desktop', 'app', 'manual'));
