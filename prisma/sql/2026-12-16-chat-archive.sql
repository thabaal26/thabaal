-- Additive migration for WhatsApp-style Archived Chats + Analytics & Campaign Exclusion Controls

ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchivedAt" TIMESTAMP(3);
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchivedBy" TEXT;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchiveLabel" TEXT;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchiveKeepArchived" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchiveExcludeAnalytics" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "chatArchiveExcludeCampaigns" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS "Customer_clientId_chatArchivedAt_idx"
  ON "Customer"("clientId", "chatArchivedAt");
