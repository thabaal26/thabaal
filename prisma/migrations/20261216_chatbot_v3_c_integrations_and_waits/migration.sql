-- Chatbot Builder V3-C: Pre-Registered Tenant HTTP Connectors, Durable Bot Wait Jobs & WhatsApp Flows Keypair
-- Additive transactional migration matching prisma/schema.prisma cleanly.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- 1. Optional encrypted RSA private key per WhatsApp number for WhatsApp Flows endpoint decryption
ALTER TABLE "WhatsAppNumber" ADD COLUMN IF NOT EXISTS "flowPrivateKeyEnc" TEXT;

-- 2. Tenant-owned HTTPS webhook / CRM action connector registry (SSRF + DNS-rebinding hardened)
CREATE TABLE IF NOT EXISTS "TenantHttpConnection" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "allowedHosts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "allowedMethods" TEXT[] NOT NULL DEFAULT ARRAY['POST']::TEXT[],
    "encryptedSecret" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TenantHttpConnection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantHttpConnection_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TenantHttpConnection_clientId_name_key" ON "TenantHttpConnection"("clientId", "name");
CREATE INDEX IF NOT EXISTS "TenantHttpConnection_clientId_active_idx" ON "TenantHttpConnection"("clientId", "active");

-- 3. Durable async timer / wait continuation jobs processed by dispatcher via FOR UPDATE SKIP LOCKED
CREATE TABLE IF NOT EXISTS "BotScheduledJob" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "flowId" TEXT NOT NULL,
    "flowVersion" INTEGER NOT NULL,
    "nodeId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "runAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BotScheduledJob_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BotScheduledJob_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "BotScheduledJob_idempotencyKey_key" ON "BotScheduledJob"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "BotScheduledJob_runAt_status_idx" ON "BotScheduledJob"("runAt", "status");
CREATE INDEX IF NOT EXISTS "BotScheduledJob_clientId_sessionId_status_idx" ON "BotScheduledJob"("clientId", "sessionId", "status");

COMMIT;
