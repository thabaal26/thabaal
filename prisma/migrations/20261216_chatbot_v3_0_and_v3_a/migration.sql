-- Chatbot Builder V3-0 & V3-A Global Multi-Tenant Foundation
-- Additive transactional migration: Client global identity, immutable BotFlowVersion, append-only BotNodeMetric, isolated BotSandboxToken.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- 1. Independent global localization identity on Client
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "countryCode" TEXT NOT NULL DEFAULT 'IN';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "defaultLocale" TEXT NOT NULL DEFAULT 'en-IN';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "defaultCurrency" TEXT NOT NULL DEFAULT 'INR';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata';
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "enabledLocales" TEXT[] NOT NULL DEFAULT ARRAY['en-IN', 'ta-IN']::TEXT[];

-- 2. Immutable published flow snapshots & rollback history (V3-0)
CREATE TABLE IF NOT EXISTS "BotFlowVersion" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "flowId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "graphHash" TEXT NOT NULL,
    "publishedGraph" JSONB NOT NULL,
    "translations" JSONB,
    "assetManifest" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "publishedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotFlowVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotFlowVersion_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BotFlowVersion_flowId_fkey" FOREIGN KEY ("flowId") REFERENCES "BotFlow"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotFlowVersion_flowId_version_key" ON "BotFlowVersion"("flowId", "version");
CREATE INDEX IF NOT EXISTS "BotFlowVersion_clientId_flowId_createdAt_idx" ON "BotFlowVersion"("clientId", "flowId", "createdAt");

-- 3. Append-only per-node workflow telemetry (V3-0)
CREATE TABLE IF NOT EXISTS "BotNodeMetric" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "flowId" TEXT NOT NULL,
    "flowVersion" INTEGER NOT NULL,
    "nodeId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "inboundEventId" TEXT,
    "event" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "locale" TEXT,
    "metadata" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotNodeMetric_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotNodeMetric_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotNodeMetric_idempotencyKey_key" ON "BotNodeMetric"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "BotNodeMetric_clientId_flowId_flowVersion_nodeId_occurredAt_idx" ON "BotNodeMetric"("clientId", "flowId", "flowVersion", "nodeId", "occurredAt");
CREATE INDEX IF NOT EXISTS "BotNodeMetric_clientId_sessionId_idx" ON "BotNodeMetric"("clientId", "sessionId");

-- 4. Server-side nonced real-phone Draft Sandbox session attempts (V3-A)
CREATE TABLE IF NOT EXISTS "BotSandboxToken" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "flowId" TEXT NOT NULL,
    "draftVersion" INTEGER NOT NULL,
    "managerUserId" TEXT NOT NULL,
    "allowedTesterPhone" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "sessionState" JSONB,
    "consumedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotSandboxToken_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotSandboxToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotSandboxToken_tokenHash_key" ON "BotSandboxToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "BotSandboxToken_clientId_allowedTesterPhone_expiresAt_idx" ON "BotSandboxToken"("clientId", "allowedTesterPhone", "expiresAt");

COMMIT;
