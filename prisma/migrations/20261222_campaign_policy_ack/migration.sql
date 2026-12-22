-- Additive migration: durable, append-only audit table for cross-number marketing risk acknowledgments.
-- Idempotent and safe to run multiple times; zero destructive DDL; stores zero raw phone numbers.
CREATE TABLE IF NOT EXISTS "CampaignPolicyAck" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "campaignRunId" TEXT,
    "actorUserId" TEXT NOT NULL,
    "riskPolicyVersion" TEXT NOT NULL,
    "strategy" TEXT NOT NULL,
    "marketingGapScope" TEXT NOT NULL,
    "selectedSenderIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sourceCampaignId" TEXT,
    "crossNumberRecentCount" INTEGER NOT NULL DEFAULT 0,
    "frequencyWarningCount" INTEGER NOT NULL DEFAULT 0,
    "portfolioCapacitySnapshot" INTEGER,
    "audienceFingerprint" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignPolicyAck_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "CampaignPolicyAck_clientId_campaignId_acceptedAt_idx"
  ON "CampaignPolicyAck"("clientId", "campaignId", "acceptedAt");
CREATE INDEX IF NOT EXISTS "CampaignPolicyAck_campaignRunId_idx"
  ON "CampaignPolicyAck"("campaignRunId");

DO $$ BEGIN
  ALTER TABLE "CampaignPolicyAck"
    ADD CONSTRAINT "CampaignPolicyAck_clientId_fkey"
    FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  ALTER TABLE "CampaignPolicyAck"
    ADD CONSTRAINT "CampaignPolicyAck_campaignId_fkey"
    FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
