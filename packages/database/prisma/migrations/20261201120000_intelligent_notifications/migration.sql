-- Intelligent notifications: additive, nullable columns only. Existing rows
-- and every existing writer are unaffected.
ALTER TABLE "notifications"
  ADD COLUMN "category" TEXT,
  ADD COLUMN "priority" TEXT,
  ADD COLUMN "dedupeKey" TEXT,
  ADD COLUMN "context" TEXT;

CREATE INDEX "notifications_userId_dedupeKey_idx" ON "notifications"("userId", "dedupeKey");
