-- Synthetic, clearly fictitious rows used only in disposable rehearsal databases.
-- Represents pre-Stage-1 treatment plans: scheduled, historical and terminal.
INSERT INTO patients (id, "firstName", "lastName", phone, "updatedAt")
VALUES ('rehearsal-patient-1', 'Synthetic', 'Rehearsal', '+256700000001', now());
INSERT INTO treatment_plans (id, "patientId", status, "followUpAt", "createdAt", "updatedAt") VALUES
  ('rehearsal-scheduled', 'rehearsal-patient-1', 'Planned', now() + interval '2 days', now() - interval '5 days', now()),
  ('rehearsal-historical', 'rehearsal-patient-1', 'Planned', NULL, now() - interval '400 days', now() - interval '300 days'),
  ('rehearsal-completed', 'rehearsal-patient-1', 'Completed', NULL, now() - interval '90 days', now() - interval '60 days');
