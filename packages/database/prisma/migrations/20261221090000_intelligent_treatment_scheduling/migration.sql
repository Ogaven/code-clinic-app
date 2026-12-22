-- Additive. Existing appointments stay unallocated.
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "schedulingResourceIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "schedulingEvidence" JSONB;

-- All overlapping live writes (including carriers, imported and manual
-- calendar pathways) are serialized with the pilot confirmation transaction.
-- Legacy writes remain unchanged unless they would undermine a verified
-- reservation. Unallocated concurrent visits have unknown resource demand.
CREATE OR REPLACE FUNCTION codeclinic_guard_intelligent_booking() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  new_live boolean;
  old_live boolean;
BEGIN
  new_live := NEW.status::text NOT IN ('CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','NO_SHOW','IMPORTED');
  IF TG_OP = 'UPDATE' THEN
    old_live := OLD.status::text NOT IN ('CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','NO_SHOW','IMPORTED');
    IF NEW."schedulingResourceIds" IS DISTINCT FROM OLD."schedulingResourceIds" OR NEW."schedulingEvidence" IS DISTINCT FROM OLD."schedulingEvidence" THEN
      RAISE EXCEPTION 'STAGE6_RESERVATION_IMMUTABLE: cancel and book a new verified slot' USING ERRCODE='23514';
    END IF;
    IF cardinality(OLD."schedulingResourceIds") > 0 AND new_live AND
      (NOT old_live OR NEW."startAt" IS DISTINCT FROM OLD."startAt" OR NEW."endAt" IS DISTINCT FROM OLD."endAt" OR NEW."doctorId" IS DISTINCT FROM OLD."doctorId" OR NEW."patientId" IS DISTINCT FROM OLD."patientId" OR NEW."serviceId" IS DISTINCT FROM OLD."serviceId" OR NEW."treatmentPlanId" IS DISTINCT FROM OLD."treatmentPlanId") THEN
      RAISE EXCEPTION 'STAGE6_RESERVATION_IMMUTABLE: cancel and book a new verified slot' USING ERRCODE='23514';
    END IF;
    IF NEW."startAt" IS NOT DISTINCT FROM OLD."startAt" AND NEW."endAt" IS NOT DISTINCT FROM OLD."endAt" AND NEW."doctorId" IS NOT DISTINCT FROM OLD."doctorId" AND NEW."patientId" IS NOT DISTINCT FROM OLD."patientId" AND NEW."serviceId" IS NOT DISTINCT FROM OLD."serviceId" AND new_live = old_live THEN
      RETURN NEW;
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(74206121);
  IF NOT new_live THEN RETURN NEW; END IF;
  IF cardinality(NEW."schedulingResourceIds") > 0 AND (NEW."schedulingEvidence" IS NULL OR NEW."treatmentPlanId" IS NULL OR NEW."endAt" <= NEW."startAt") THEN
    RAISE EXCEPTION 'STAGE6_RESERVATION_INVALID' USING ERRCODE='23514';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "appointments" a WHERE a.id <> NEW.id
      AND a.status::text NOT IN ('CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','NO_SHOW','IMPORTED')
      AND a."startAt" < NEW."endAt" AND a."endAt" > NEW."startAt"
      AND (cardinality(a."schedulingResourceIds") > 0 OR cardinality(NEW."schedulingResourceIds") > 0)
      AND (cardinality(a."schedulingResourceIds") = 0 OR cardinality(NEW."schedulingResourceIds") = 0 OR a."doctorId" = NEW."doctorId" OR a."patientId" = NEW."patientId" OR a."schedulingResourceIds" && NEW."schedulingResourceIds")
  ) THEN
    RAISE EXCEPTION 'STAGE6_RESOURCE_CONFLICT: use an available verified slot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS codeclinic_intelligent_booking_guard ON "appointments";
CREATE TRIGGER codeclinic_intelligent_booking_guard BEFORE INSERT OR UPDATE OF "startAt","endAt","doctorId","patientId","serviceId","treatmentPlanId","status","schedulingResourceIds","schedulingEvidence" ON "appointments"
FOR EACH ROW EXECUTE FUNCTION codeclinic_guard_intelligent_booking();

-- Serialize availability edits with verification, before their row locks.
-- Existing bookings remain visible and must be reviewed before changing shifts.
CREATE OR REPLACE FUNCTION codeclinic_lock_scheduling_availability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(74206121);
  RETURN NULL;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['working_hours','doctor_schedules','special_days','blocked_times'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS codeclinic_scheduling_availability_lock ON %I', t);
    EXECUTE format('CREATE TRIGGER codeclinic_scheduling_availability_lock BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION codeclinic_lock_scheduling_availability()', t);
  END LOOP;
END $$;
