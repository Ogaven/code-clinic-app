ALTER TABLE "ai_usage_logs"
  ADD COLUMN "provider" TEXT,
  ADD COLUMN "workload" TEXT,
  ADD COLUMN "durationMs" INTEGER;
