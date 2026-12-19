-- Entirely synthetic pre-migration history for positive and negative recovery tests.
INSERT INTO users(id,email,"passwordHash",role,"firstName","lastName","updatedAt")
VALUES ('recovery-staff','recovery-test@example.invalid','not-a-password','ADMIN','Synthetic','Staff',now());
INSERT INTO doctors(id,"userId","updatedAt") VALUES ('recovery-doctor','recovery-staff',now());
INSERT INTO services(id,name,"priceUGX","updatedAt") VALUES ('recovery-service','Synthetic recovery service',0,now());
INSERT INTO patients(id,"firstName","lastName",phone,"patientType","createdAt","updatedAt") VALUES
 ('recovery-new','Synthetic','New','+256700000002','NEW',now()-interval '2 days',now()),
 ('recovery-old','Synthetic','Existing','+256700000003','EXISTING',now()-interval '2 days',now());
INSERT INTO leads(id,source,status,stage,"convertedToPatientId","createdAt","updatedAt") VALUES
 ('recovery-verified','WHATSAPP','CONVERTED','CONVERTED','recovery-new',now()-interval '3 days',now()),
 ('recovery-existing','WHATSAPP','CONVERTED','CONVERTED','recovery-old',now()-interval '3 days',now());
INSERT INTO appointments(id,"patientId","doctorId","serviceId","startAt","endAt",status,"createdAt","updatedAt") VALUES
 ('recovery-new-booking','recovery-new','recovery-doctor','recovery-service',now(),now()+interval '1 hour','CONFIRMED',now()-interval '1 day',now()),
 ('recovery-old-booking','recovery-old','recovery-doctor','recovery-service',now(),now()+interval '1 hour','CONFIRMED',now()-interval '1 day',now());
INSERT INTO lead_stage_history(id,"leadId","toStage","changedAt","changedBy",trigger,reason) VALUES
 ('recovery-staff-new','recovery-verified','CONVERTED',now(),'recovery-staff','MANUAL','staff_verified_patient_booking'),
 ('recovery-staff-old','recovery-existing','CONVERTED',now(),'recovery-staff','MANUAL','staff_verified_patient_booking');
