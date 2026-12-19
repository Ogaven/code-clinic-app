BEGIN;

-- Restore only historical acquisitions backed by an explicit staff booking
-- verification, a unique linked newly registered patient, and a real booking.
-- Never infer identity from a phone number, patient name or message alone.
-- Do not change stages, appointments, patient records, or send communications.
WITH evidence AS (
  SELECT DISTINCT ON (l.id) l.id AS lead_id, h.id AS history_id, h."changedBy" AS staff_id
    FROM leads l
    JOIN patients p ON p.id = l."convertedToPatientId"
    JOIN lead_stage_history h ON h."leadId" = l.id
    JOIN users u ON u.id = h."changedBy"
   WHERE l."acquisitionCategory" = 'PENDING'
     AND l."acquisitionReviewedAt" IS NULL
     AND l."acquisitionReviewedBy" IS NULL
     AND l.status = 'CONVERTED' AND l.stage = 'CONVERTED'
     AND h.trigger = 'MANUAL' AND h."toStage" = 'CONVERTED'
     AND h.reason = 'staff_verified_patient_booking'
     AND p."patientType" = 'NEW' AND p."importSource" IS NULL
     AND p."createdAt" >= l."createdAt" AND p."createdAt" <= h."changedAt"
     AND NOT EXISTS (SELECT 1 FROM leads other WHERE other."convertedToPatientId" = p.id AND other.id <> l.id)
     AND EXISTS (SELECT 1 FROM appointments a WHERE a."patientId" = p.id
       AND a."createdAt" >= p."createdAt" AND a."createdAt" <= h."changedAt"
       AND a.status NOT IN ('CANCELLED','NO_SHOW'))
   ORDER BY l.id, h."changedAt" DESC, h.id
), restored AS (
  UPDATE leads l
     SET "acquisitionCategory" = 'NEW_PATIENT', "acquisitionReviewedAt" = now(), "updatedAt" = now()
    FROM evidence e
   WHERE l.id = e.lead_id AND l."acquisitionCategory" = 'PENDING'
   RETURNING l.id, e.history_id, e.staff_id
)
INSERT INTO audit_logs (id, action, resource, "resourceId", "entityType", "entityId", "actionType", "fieldChanges", metadata)
SELECT md5('verified-acquisition-recovery:' || id), 'UPDATE', 'LEAD', id, 'LEAD', id, 'STATUS_CHANGE',
       '{"before":{"category":"PENDING"},"after":{"category":"NEW_PATIENT"}}',
       json_build_object('reason','historical_staff_verified_booking_and_new_registration','stageHistoryId',history_id,'originalStaffId',staff_id)::text
  FROM restored;

COMMIT;
