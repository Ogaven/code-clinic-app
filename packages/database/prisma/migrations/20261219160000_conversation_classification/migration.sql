BEGIN;

ALTER TABLE "leads" ADD COLUMN "acquisitionCategory" TEXT NOT NULL DEFAULT 'NEW_PATIENT',
 ADD COLUMN "acquisitionReviewedBy" TEXT, ADD COLUMN "acquisitionReviewedAt" TIMESTAMP(3);
-- Historical conversations were treated as acquisition by default. Preserve
-- all records and stage history, but withhold them from verified reporting.
UPDATE "leads" SET "acquisitionCategory" = 'PENDING'
 WHERE "source" IN ('WHATSAPP','FACEBOOK','INSTAGRAM','WEBSITE','VOICE','SMS')
 AND COALESCE("provider",'') NOT IN ('META_LEAD_ADS','WEBSITE_FORM','MANUAL');
CREATE INDEX "leads_acquisitionCategory_idx" ON "leads"("acquisitionCategory");
ALTER TABLE "ai_conversations" ADD COLUMN "enquiryCategory" TEXT NOT NULL DEFAULT 'PENDING',
 ADD COLUMN "enquiryReviewedBy" TEXT, ADD COLUMN "enquiryReviewedAt" TIMESTAMP(3),
 ADD COLUMN "acquisitionLeadId" TEXT;
CREATE INDEX "ai_conversations_enquiryCategory_updatedAt_idx" ON "ai_conversations"("enquiryCategory","updatedAt");

COMMIT;
