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
COMMIT;
