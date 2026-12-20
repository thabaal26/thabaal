-- Multi-Tenant Chatbot Builder & Vertical Automation Foundation
-- Additive schema migration: BotFlow, BotKnowledgeItem, Client settings, Conversation locked session state, EngineDecision flow links.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- 1. Client automation & privacy settings
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "automationLocale" TEXT NOT NULL DEFAULT 'AUTO';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "tenantLlmEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "enabledBlueprints" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- 2. EngineDecision attribution links
ALTER TABLE "EngineDecision" ADD COLUMN IF NOT EXISTS "flowId" TEXT;
ALTER TABLE "EngineDecision" ADD COLUMN IF NOT EXISTS "nodeId" TEXT;

-- 3. Multi-tenant BotFlow
CREATE TABLE IF NOT EXISTS "BotFlow" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "triggerType" TEXT NOT NULL,
    "keywords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "matchMode" TEXT NOT NULL DEFAULT 'contains',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "priority" INTEGER NOT NULL DEFAULT 100,
    "draftGraph" JSONB NOT NULL,
    "publishedGraph" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotFlow_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotFlow_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotFlow_id_clientId_key" ON "BotFlow"("id", "clientId");
CREATE INDEX IF NOT EXISTS "BotFlow_clientId_status_priority_idx" ON "BotFlow"("clientId", "status", "priority");

-- 4. Strictly tenant-scoped FAQ / Knowledge entries
CREATE TABLE IF NOT EXISTS "BotKnowledgeItem" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "keywords" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "answer" TEXT NOT NULL,
    "mediaAssetId" TEXT,
    "locale" TEXT NOT NULL DEFAULT 'EN',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotKnowledgeItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotKnowledgeItem_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "BotKnowledgeItem_clientId_enabled_locale_idx" ON "BotKnowledgeItem"("clientId", "enabled", "locale");

-- 5. Conversation locked flow session state + composite tenant-scoped FK
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "activeFlowId" TEXT;
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "activeNodeId" TEXT;
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "flowState" JSONB;
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "flowExpiresAt" TIMESTAMP(3);
ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "flowRetryCount" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "Conversation_clientId_flowExpiresAt_idx" ON "Conversation"("clientId", "flowExpiresAt");
CREATE INDEX IF NOT EXISTS "Conversation_activeFlowId_clientId_idx" ON "Conversation"("activeFlowId", "clientId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'Conversation_activeFlowId_clientId_fkey'
    ) THEN
        ALTER TABLE "Conversation"
            ADD CONSTRAINT "Conversation_activeFlowId_clientId_fkey"
            FOREIGN KEY ("activeFlowId", "clientId") REFERENCES "BotFlow"("id", "clientId")
            ON DELETE NO ACTION ON UPDATE CASCADE;
    END IF;
END $$;

COMMIT;
