BEGIN;

ALTER TABLE "treatment_follow_up_events"
  DROP CONSTRAINT "treatment_follow_up_events_treatmentPlanId_fkey",
  ADD CONSTRAINT "treatment_follow_up_events_treatmentPlanId_fkey"
    FOREIGN KEY ("treatmentPlanId") REFERENCES "treatment_plans"("id")
    ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE FUNCTION prevent_treatment_follow_up_event_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Treatment follow-up history is append-only';
END;
$$;

CREATE TRIGGER treatment_follow_up_events_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "treatment_follow_up_events"
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_treatment_follow_up_event_mutation();

COMMIT;
