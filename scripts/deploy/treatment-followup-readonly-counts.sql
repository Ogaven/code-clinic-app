-- Matches the legacy Overview queue and Treatment Pipeline Needs Review badge.
-- Results are clinic-wide aggregates. Run with psql -X -v ON_ERROR_STOP=1.
BEGIN READ ONLY;
SELECT
  count(*) AS treatment_plans,
  count(*) FILTER (WHERE "followUpAt" IS NOT NULL
    AND status NOT IN ('Completed', 'Cancelled', 'Declined')) AS legacy_overview_outstanding,
  count(*) FILTER (WHERE (stage = 'Consulted'
    AND "createdAt" < CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '60 days')
    OR (stage IN ('Accepted & Unscheduled', 'Accepted & Scheduled', 'Treatment Presented', 'Follow-up Due')
    AND "updatedAt" < CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - interval '90 days')) AS legacy_pipeline_needs_review,
  count(*) FILTER (WHERE status NOT IN ('Completed', 'Cancelled', 'Declined')) AS clinically_nonterminal,
  count(*) FILTER (WHERE status = 'Completed') AS completed,
  count(*) FILTER (WHERE status = 'Cancelled') AS cancelled,
  count(*) FILTER (WHERE status = 'Declined') AS clinical_status_declined,
  count(*) FILTER (WHERE "doctorId" IS NULL) AS without_presenting_dentist
FROM treatment_plans;
-- Prisma's treatment plan timestamps are stored in UTC without a time zone.
SELECT count(*) AS candidate_duplicate_groups
FROM (
  SELECT "patientId", "serviceId", "toothNumber", "doctorId", notes
  FROM treatment_plans
  WHERE status NOT IN ('Completed', 'Cancelled', 'Declined')
  GROUP BY "patientId", "serviceId", "toothNumber", "doctorId", notes
  HAVING count(*) > 1
) AS candidates;
-- Stage 1 fields only exist after the core migration.
SELECT to_regclass('public.treatment_follow_up_events') IS NOT NULL AS has_coordination_schema \gset
\if :has_coordination_schema
WITH unresolved AS (
  SELECT p.*,
         EXISTS (SELECT 1 FROM users u WHERE u.id = p."coordinatorId"
           AND u."isActive" AND u.role IN ('ADMIN', 'RECEPTIONIST')) AS has_owner,
         ("followUpAt" IS NOT NULL
           OR "createdAt" >= date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Kampala') - interval '29 days 3 hours'
           OR EXISTS (SELECT 1 FROM treatment_follow_up_events e WHERE e."treatmentPlanId" = p.id AND e."eventType" IN ('CLINICAL_REVIEW_CLEARED', 'FOLLOW_UP_COMPLETED', 'FOLLOW_UP_RESCHEDULED', 'FOLLOW_UP_DISMISSED'))) AS is_current,
         (NOT "clinicalReviewRequired" AND coalesce("patientDecision", '') NOT IN ('Declined', 'Deferred')) AS is_routine
  FROM treatment_plans p WHERE status NOT IN ('Completed', 'Cancelled', 'Declined')
)
SELECT
  count(*) FILTER (WHERE is_routine AND "followUpAt" IS NOT NULL) AS outstanding_scheduled,
  count(*) FILTER (WHERE is_routine AND is_current) AS current_unresolved_routine,
  count(*) FILTER (WHERE is_routine AND NOT is_current) AS historical_review_candidates,
  count(*) FILTER (WHERE "clinicalReviewRequired") AS explicit_clinical_holds,
  count(*) FILTER (WHERE is_routine AND is_current AND NOT has_owner) AS current_without_valid_owner,
  count(*) FILTER (WHERE is_routine AND is_current AND nullif(btrim("nextAction"), '') IS NULL) AS current_without_next_action,
  count(*) FILTER (WHERE "patientDecision" = 'Declined') AS declined_by_patient,
  count(*) FILTER (WHERE "patientDecision" = 'Deferred') AS deferred_by_patient
FROM unresolved;
\endif
COMMIT;
