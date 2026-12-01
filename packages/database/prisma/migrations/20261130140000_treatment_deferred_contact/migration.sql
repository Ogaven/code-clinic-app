ALTER TABLE "treatment_plans" ADD COLUMN "deferredContactAt" TIMESTAMP(3);

ALTER TABLE "treatment_plans"
  ADD CONSTRAINT "treatment_plans_deferred_contact_decision_check"
  CHECK ("deferredContactAt" IS NULL OR "patientDecision" IS NOT DISTINCT FROM 'Deferred');
