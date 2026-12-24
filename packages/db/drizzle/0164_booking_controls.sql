-- Booking controls (Booksy parity, 10/12/2026).
--
-- Group bookings: several people booked together in one slot. Each guest keeps a normal
-- appointment (own client, professional and services); `group_booking_id` ties them together.
--
-- Manual confirmation of online bookings: a client booking can wait for the salon. It stays
-- `booked` (so it keeps holding the slot) with `approval_state = 'pending'` until staff accept
-- or reject it, or until `approval_expires_at`, when the worker rejects it automatically.
--
-- Overbooking: staff may book over an occupied slot after an explicit confirmation. Such an
-- appointment is `overbooked`: its professional reservations are inactive, so the capacity
-- constraint ignores it, while the application still treats it as busy time.
--
-- Settings: manual confirmation (+ expiry), "avoid gaps" for online slots and the minimum
-- notice for clients to reschedule online.
ALTER TABLE "salon_settings" ADD COLUMN "online_approval_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "online_approval_expiry_hours" integer;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "avoid_booking_gaps" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD COLUMN "client_reschedule_min_hours" integer;--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_online_approval_expiry_valid" CHECK ("online_approval_expiry_hours" is null or "online_approval_expiry_hours" between 1 and 168);--> statement-breakpoint
ALTER TABLE "salon_settings" ADD CONSTRAINT "salon_settings_client_reschedule_valid" CHECK ("client_reschedule_min_hours" is null or "client_reschedule_min_hours" between 1 and 720);--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "group_booking_id" uuid;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "approval_state" text;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "approval_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointment" ADD COLUMN "overbooked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_approval_valid" CHECK (("approval_state" is null or "approval_state" in ('pending', 'accepted', 'rejected')) and ("approval_expires_at" is null or "approval_state" = 'pending'));--> statement-breakpoint
CREATE INDEX "appointment_group_booking_idx" ON "appointment" USING btree ("group_booking_id") WHERE "appointment"."group_booking_id" is not null;--> statement-breakpoint
CREATE INDEX "appointment_pending_approval_idx" ON "appointment" USING btree ("approval_expires_at") WHERE "appointment"."approval_state" = 'pending';--> statement-breakpoint
CREATE OR REPLACE FUNCTION sob_refresh_staff_work() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE windows jsonb; part jsonb; current_position int:=0; previous_end int:=0; start_offset int; end_offset int;
  cap int; chosen int; lock_staff text; owner_active boolean; range_start timestamptz; range_end timestamptz;
  travel int; window_count int;
BEGIN
  travel := public.sob_travel_minutes(to_jsonb(NEW));
  IF TG_OP='UPDATE' THEN
    IF OLD.work_windows IS DISTINCT FROM NEW.work_windows THEN
      RAISE EXCEPTION 'Booked professional work plans are immutable' USING ERRCODE='23514';
    END IF;
    FOR lock_staff IN SELECT DISTINCT value::text FROM unnest(ARRAY[OLD.staff_id,NEW.staff_id]) value ORDER BY value::text LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(lock_staff,0));
    END LOOP;
    IF OLD.staff_id=NEW.staff_id AND OLD.starts_at=NEW.starts_at AND OLD.ends_at=NEW.ends_at
       AND public.sob_travel_minutes(to_jsonb(OLD))=travel THEN
      IF TG_TABLE_NAME='appointment' THEN
        UPDATE public.staff_reservation SET starts_at=NEW.starts_at WHERE appointment_id=NEW.id;
      ELSE
        UPDATE public.staff_reservation SET starts_at=NEW.starts_at WHERE offer_id=NEW.id;
      END IF;
      RETURN NEW;
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.staff_id::text,0));
  END IF;
  SELECT max_concurrent INTO cap FROM public.staff_profile WHERE id=NEW.staff_id;
  IF TG_TABLE_NAME='appointment' THEN
    DELETE FROM public.staff_reservation WHERE appointment_id=NEW.id;
    owner_active := NEW.status<>'cancelled' AND NEW.deleted_at IS NULL
      AND NOT COALESCE((to_jsonb(NEW)->>'overbooked')::boolean,false);
  ELSE
    DELETE FROM public.staff_reservation WHERE offer_id=NEW.id;
    owner_active := NEW.state='offered';
  END IF;
  windows := public.sob_work_document(NEW.work_windows);
  IF windows IS NULL THEN windows := jsonb_build_array(jsonb_build_object('offsetMinutes',0,'endOffsetMinutes',NULL)); END IF;
  window_count := jsonb_array_length(windows);
  FOR part IN SELECT value FROM jsonb_array_elements(windows) LOOP
    IF jsonb_typeof(part)<>'object' OR (part->>'offsetMinutes') !~ '^[0-9]+$' OR
       (part->>'offsetMinutes') IS NULL OR ((part->>'endOffsetMinutes') IS NOT NULL AND (part->>'endOffsetMinutes') !~ '^[0-9]+$') THEN
      RAISE EXCEPTION 'Invalid professional work-window offsets' USING ERRCODE='23514';
    END IF;
    start_offset := (part->>'offsetMinutes')::int;
    end_offset := (part->>'endOffsetMinutes')::int;
    IF start_offset<previous_end OR (current_position=0 AND start_offset<>0) OR
       (end_offset IS NOT NULL AND (end_offset<=start_offset OR end_offset>100000)) OR
       (end_offset IS NULL AND NEW.work_windows IS NOT NULL) THEN
      RAISE EXCEPTION 'Invalid ordered professional work windows' USING ERRCODE='23514';
    END IF;
    range_start := NEW.starts_at+make_interval(mins=>start_offset);
    range_end := CASE WHEN end_offset IS NULL THEN NEW.ends_at ELSE NEW.starts_at+make_interval(mins=>end_offset) END;
    IF range_end>NEW.ends_at OR range_end<=range_start THEN RAISE EXCEPTION 'Work window exceeds visit' USING ERRCODE='23514'; END IF;
    IF current_position=0 THEN range_start := range_start-make_interval(mins=>travel); END IF;
    IF current_position=window_count-1 THEN range_end := range_end+make_interval(mins=>travel); END IF;
    SELECT unit INTO chosen FROM generate_series(0,cap-1) unit
      WHERE NOT EXISTS(SELECT 1 FROM public.staff_reservation r WHERE r.staff_id=NEW.staff_id AND r.unit_index=unit AND r.active AND r.starts_at<range_end AND r.ends_at>range_start)
      ORDER BY unit LIMIT 1;
    -- The application may recolour interchangeable slots before the deferred constraints run.
    chosen := COALESCE(chosen,0);
    INSERT INTO public.staff_reservation(id,staff_id,appointment_id,offer_id,position,unit_index,offset_minutes,end_offset_minutes,starts_at,ends_at,active)
      VALUES(gen_random_uuid(),NEW.staff_id,CASE WHEN TG_TABLE_NAME='appointment' THEN NEW.id ELSE NULL END,
        CASE WHEN TG_TABLE_NAME='waitlist_offer' THEN NEW.id ELSE NULL END,current_position,chosen,start_offset,end_offset,range_start,range_end,owner_active);
    previous_end := COALESCE(end_offset,0); current_position := current_position+1;
  END LOOP;
  IF range_end IS DISTINCT FROM NEW.ends_at+make_interval(mins=>travel) THEN RAISE EXCEPTION 'A frozen work plan must retain final work and cleanup' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION sob_align_staff_reservation() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE owner_start timestamptz; owner_end timestamptz; owner_staff uuid; owner_active boolean; windows jsonb; part jsonb;
  travel int:=0; last_position int:=0;
BEGIN
  IF TG_OP='UPDATE' AND ROW(NEW.appointment_id,NEW.offer_id,NEW.position) IS DISTINCT FROM ROW(OLD.appointment_id,OLD.offer_id,OLD.position) THEN
    RAISE EXCEPTION 'Professional reservation identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.appointment_id IS NOT NULL THEN
    SELECT starts_at,ends_at,staff_id,status<>'cancelled' AND deleted_at IS NULL AND NOT overbooked,work_windows,travel_minutes
      INTO owner_start,owner_end,owner_staff,owner_active,windows,travel FROM public.appointment WHERE id=NEW.appointment_id;
  ELSE
    SELECT starts_at,ends_at,staff_id,state='offered',work_windows
      INTO owner_start,owner_end,owner_staff,owner_active,windows FROM public.waitlist_offer WHERE id=NEW.offer_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Professional reservation owner not found' USING ERRCODE='23503'; END IF;
  travel := COALESCE(travel,0);
  windows := public.sob_work_document(windows);
  IF windows IS NULL THEN
    IF NEW.position<>0 THEN RAISE EXCEPTION 'Invalid full-window position' USING ERRCODE='23514'; END IF;
    NEW.offset_minutes := 0; NEW.end_offset_minutes := NULL;
  ELSE
    part := windows -> NEW.position;
    IF part IS NULL THEN RAISE EXCEPTION 'Invalid work-window position' USING ERRCODE='23514'; END IF;
    NEW.offset_minutes := (part->>'offsetMinutes')::int;
    NEW.end_offset_minutes := (part->>'endOffsetMinutes')::int;
    last_position := jsonb_array_length(windows)-1;
  END IF;
  NEW.staff_id := owner_staff;
  NEW.starts_at := owner_start + make_interval(mins=>NEW.offset_minutes);
  NEW.ends_at := CASE WHEN NEW.end_offset_minutes IS NULL THEN owner_end ELSE owner_start+make_interval(mins=>NEW.end_offset_minutes) END;
  IF NEW.position=0 THEN NEW.starts_at := NEW.starts_at-make_interval(mins=>travel); END IF;
  IF NEW.position=last_position THEN NEW.ends_at := NEW.ends_at+make_interval(mins=>travel); END IF;
  NEW.active := owner_active AND NOT NEW.released;
  IF NEW.starts_at < owner_start-make_interval(mins=>travel) OR NEW.ends_at > owner_end+make_interval(mins=>travel) THEN
    RAISE EXCEPTION 'Professional reservation exceeds its owner' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER "appointment_staff_work" ON "appointment";--> statement-breakpoint
CREATE TRIGGER appointment_staff_work AFTER INSERT OR UPDATE OF staff_id,starts_at,ends_at,status,deleted_at,work_windows,travel_minutes,overbooked ON appointment
FOR EACH ROW EXECUTE FUNCTION sob_refresh_staff_work();
