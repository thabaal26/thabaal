-- Multi-Number Marketing Gap Scope & Immutable CampaignRun Sender Snapshots
-- Additive, idempotent transactional migration. Zero destructive DDL.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- 1. Client-level internal marketing gap scope (PORTFOLIO default | PER_NUMBER explicit admin opt-in)
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "marketingGapScope" TEXT NOT NULL DEFAULT 'PORTFOLIO';

-- 2. Split-child lineage so ONCE campaigns never re-send parent-reached recipients under a child campaign ID
ALTER TABLE "Campaign" ADD COLUMN IF NOT EXISTS "originCampaignId" TEXT;

-- 3. Immutable per-run execution context snapshots (effective sender, gap scope, gap hours)
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "effectiveSenderId" TEXT;
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "marketingGapScopeSnapshot" TEXT;
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "marketingGapHoursSnapshot" INTEGER;

COMMIT;
