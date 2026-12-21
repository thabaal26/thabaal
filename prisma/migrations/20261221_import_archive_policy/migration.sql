-- Additive migration: per-batch archived-customer handling policy & durable commit audit summary
-- Idempotent and safe to run multiple times; zero destructive DDL.
ALTER TABLE "ImportBatch" ADD COLUMN IF NOT EXISTS "archivedPolicy" TEXT;
ALTER TABLE "ImportBatch" ADD COLUMN IF NOT EXISTS "commitSummary" JSONB;
