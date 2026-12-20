-- Chatbot Builder V3-B1 & V3-B2: Grounded Tenant Knowledge Chunks, Atomic AI Quotas & Voice STT Policy
-- Additive transactional migration matching prisma/schema.prisma cleanly.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- 1. Client AI quota & privacy-gated Voice STT defaults (both LLM and Voice strictly default OFF / conservative)
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "aiDailyTokenLimit" INTEGER NOT NULL DEFAULT 50000;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "aiRpmLimit" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "aiMaxConcurrent" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "voiceTranscriptionEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "voiceSttProvider" TEXT NOT NULL DEFAULT 'GROQ_WHISPER';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "voiceDailyMinutesLimit" INTEGER NOT NULL DEFAULT 30;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "voicePolicyVersion" TEXT;

-- 2. Tenant-scoped Knowledge Chunks
CREATE TABLE IF NOT EXISTS "BotKnowledgeChunk" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "sourceItemId" TEXT,
    "sourceVersion" INTEGER NOT NULL DEFAULT 1,
    "languageTag" TEXT NOT NULL DEFAULT 'en-IN',
    "chunkIndex" INTEGER NOT NULL DEFAULT 0,
    "content" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "searchTokens" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "classification" TEXT NOT NULL DEFAULT 'PUBLIC',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotKnowledgeChunk_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotKnowledgeChunk_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotKnowledgeChunk_clientId_contentHash_key" ON "BotKnowledgeChunk"("clientId", "contentHash");
CREATE INDEX IF NOT EXISTS "BotKnowledgeChunk_clientId_languageTag_enabled_idx" ON "BotKnowledgeChunk"("clientId", "languageTag", "enabled");
CREATE INDEX IF NOT EXISTS "BotKnowledgeChunk_searchTokens_idx" ON "BotKnowledgeChunk" USING GIN ("searchTokens");

-- 3. Per-tenant Atomic AI & Voice STT Quota Ledger
CREATE TABLE IF NOT EXISTS "TenantAiUsage" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "quotaDate" TEXT NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "windowRequests" INTEGER NOT NULL DEFAULT 0,
    "reservedTokens" INTEGER NOT NULL DEFAULT 0,
    "actualTokens" INTEGER NOT NULL DEFAULT 0,
    "activeInFlight" INTEGER NOT NULL DEFAULT 0,
    "voiceSeconds" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TenantAiUsage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantAiUsage_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TenantAiUsage_clientId_quotaDate_key" ON "TenantAiUsage"("clientId", "quotaDate");

COMMIT;
