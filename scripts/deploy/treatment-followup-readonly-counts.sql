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
           AND u."isActive" AND (u.role = 'ADMIN' OR (u.role = 'RECEPTIONIST'
             AND coalesce(u.permissions, '{}') !~ '"treatmentPipeline"[[:space:]]*:[[:space:]]*false'))) AS has_owner,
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
  count(*) FILTER (WHERE is_routine AND is_current AND has_owner AND nullif(btrim("nextAction"), '') IS NOT NULL) AS current_with_owner_and_next_action,
  count(*) FILTER (WHERE is_routine AND is_current AND NOT has_owner) AS current_without_valid_owner,
  count(*) FILTER (WHERE is_routine AND is_current AND nullif(btrim("nextAction"), '') IS NULL) AS current_without_next_action,
  count(*) FILTER (WHERE "patientDecision" = 'Declined') AS declined_by_patient,
  count(*) FILTER (WHERE "patientDecision" = 'Deferred') AS deferred_by_patient
FROM unresolved;
-- Workspace queues and targets, mirroring GET /pipeline/treatment exactly.
-- Kampala is fixed UTC+3; stored timestamps are UTC without a time zone.
WITH bounds AS (
  SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now_utc,
         date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Kampala') - interval '3 hours' AS today_start,
         date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Kampala') + interval '21 hours' AS tomorrow_start,
         date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Kampala') - interval '29 days 3 hours' AS window_start
), queue AS (
  SELECT p."followUpAt" FROM treatment_plans p
  WHERE p."followUpAt" IS NOT NULL AND p.status NOT IN ('Completed', 'Cancelled', 'Declined')
    AND NOT p."clinicalReviewRequired" AND coalesce(p."patientDecision", '') NOT IN ('Declined', 'Deferred')
), deadlines AS (
  SELECT e."eventType", e."createdAt",
         ((e."previousValues"->>'followUpAt')::timestamptz AT TIME ZONE 'UTC') AS previous_deadline,
         e."newValues" ? 'followUpAt' AS changes_deadline,
         e."newValues"->>'followUpAt' IS DISTINCT FROM e."previousValues"->>'followUpAt' AS deadline_changed
  FROM treatment_follow_up_events e
  WHERE jsonb_typeof(e."previousValues") = 'object' AND jsonb_typeof(e."previousValues"->'followUpAt') = 'string'
), assessed AS (
  SELECT
    (SELECT count(*) FROM queue, bounds WHERE "followUpAt" < now_utc AND "followUpAt" >= window_start) AS overdue_open,
    count(*) FILTER (WHERE "eventType" = 'FOLLOW_UP_COMPLETED') AS completed,
    count(*) FILTER (WHERE "eventType" = 'FOLLOW_UP_COMPLETED' AND "createdAt" <= previous_deadline) AS completed_on_time,
    count(*) FILTER (WHERE "eventType" <> 'FOLLOW_UP_COMPLETED' AND changes_deadline AND deadline_changed AND "createdAt" > previous_deadline) AS changed_after_elapsed
  FROM deadlines, bounds
  WHERE previous_deadline >= window_start AND previous_deadline <= now_utc
)
SELECT
  (SELECT count(*) FROM queue, bounds WHERE "followUpAt" >= today_start AND "followUpAt" < tomorrow_start) AS due_today_kampala,
  (SELECT count(*) FROM queue, bounds WHERE "followUpAt" < now_utc) AS overdue_all_time,
  (SELECT count(*) FROM queue, bounds WHERE "followUpAt" >= tomorrow_start) AS upcoming_after_today,
  overdue_open + completed + changed_after_elapsed AS on_time_denominator_30d,
  completed_on_time AS on_time_numerator_30d,
  overdue_open AS on_time_denominator_overdue_open
FROM assessed;
SELECT
  count(*) FILTER (WHERE "patientDecision" IS NULL) AS decision_not_recorded,
  count(*) FILTER (WHERE "patientDecision" = 'Accepted') AS decision_accepted,
  count(*) FILTER (WHERE "patientDecision" = 'Partially Accepted') AS decision_partially_accepted,
  count(*) FILTER (WHERE "patientDecision" = 'Undecided') AS decision_undecided,
  count(*) FILTER (WHERE "patientDecision" = 'Deferred' AND "deferredContactAt" IS NOT NULL) AS deferred_with_patient_agreed_contact,
  count(*) FILTER (WHERE "patientDecision" = 'Undecided' AND nullif(btrim("nextAction"), '') IS NULL
    AND NOT "clinicalReviewRequired") AS undecided_without_next_action_or_hold,
  count(*) FILTER (WHERE status NOT IN ('Completed', 'Cancelled', 'Declined')
    AND NOT EXISTS (SELECT 1 FROM patients pt WHERE pt.id = treatment_plans."patientId" AND pt."isActive")) AS ineligible_inactive_patient
FROM treatment_plans;
\endif
COMMIT;
