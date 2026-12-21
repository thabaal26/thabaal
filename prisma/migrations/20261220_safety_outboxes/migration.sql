-- Idempotent additive migration: safety outboxes, chunk receipt tracking, AI reservation leases, and Razorpay cancellation outbox.

-- 1. RazorpayRecord durable async cancellation outbox columns
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelStatus" TEXT;
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelMode" TEXT;
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelReason" TEXT;
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelRequestedAt" TIMESTAMP(3);
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelNextRetryAt" TIMESTAMP(3);
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "cancelLastError" TEXT;
ALTER TABLE "RazorpayRecord" ADD COLUMN IF NOT EXISTS "supersededByRef" TEXT;
CREATE INDEX IF NOT EXISTS "RazorpayRecord_kind_cancelStatus_cancelNextRetryAt_idx"
  ON "RazorpayRecord" ("kind", "cancelStatus", "cancelNextRetryAt");

-- 2. BotScheduledJob pinned effective sender
ALTER TABLE "BotScheduledJob" ADD COLUMN IF NOT EXISTS "effectiveSenderId" TEXT;

-- 3. TenantAiReservation per-call lease ledger
CREATE TABLE IF NOT EXISTS "TenantAiReservation" (
  "id" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "quotaDate" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "reservedTokens" INTEGER NOT NULL,
  "actualTokens" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'RESERVED',
  "leaseExpiresAt" TIMESTAMP(3) NOT NULL,
  "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "TenantAiReservation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "TenantAiReservation_requestKey_key"
  ON "TenantAiReservation" ("requestKey");
CREATE INDEX IF NOT EXISTS "TenantAiReservation_clientId_quotaDate_status_idx"
  ON "TenantAiReservation" ("clientId", "quotaDate", "status");
CREATE INDEX IF NOT EXISTS "TenantAiReservation_status_leaseExpiresAt_idx"
  ON "TenantAiReservation" ("status", "leaseExpiresAt");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'TenantAiReservation_clientId_fkey') THEN
    ALTER TABLE "TenantAiReservation"
      ADD CONSTRAINT "TenantAiReservation_clientId_fkey"
      FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 4. BotActionOutbox durable outbound delivery intents
CREATE TABLE IF NOT EXISTS "BotActionOutbox" (
  "id" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "flowId" TEXT NOT NULL,
  "flowVersion" INTEGER NOT NULL,
  "nodeId" TEXT NOT NULL,
  "actionIndex" INTEGER NOT NULL,
  "actionKind" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "effectiveSenderId" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 3,
  "leaseUntil" TIMESTAMP(3),
  "providerMessageId" TEXT,
  "lastError" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "BotActionOutbox_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "BotActionOutbox_idempotencyKey_key"
  ON "BotActionOutbox" ("idempotencyKey");
CREATE INDEX IF NOT EXISTS "BotActionOutbox_status_leaseUntil_idx"
  ON "BotActionOutbox" ("status", "leaseUntil");
CREATE INDEX IF NOT EXISTS "BotActionOutbox_jobId_idx"
  ON "BotActionOutbox" ("jobId");
CREATE INDEX IF NOT EXISTS "BotActionOutbox_clientId_status_idx"
  ON "BotActionOutbox" ("clientId", "status");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BotActionOutbox_clientId_fkey') THEN
    ALTER TABLE "BotActionOutbox"
      ADD CONSTRAINT "BotActionOutbox_clientId_fkey"
      FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- 5. ImportChunkReceipt completeness ledger
CREATE TABLE IF NOT EXISTS "ImportChunkReceipt" (
  "id" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "fileId" TEXT NOT NULL,
  "chunkIndex" INTEGER NOT NULL,
  "byteOffset" INTEGER NOT NULL,
  "byteLength" INTEGER NOT NULL,
  "checksum" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ImportChunkReceipt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ImportChunkReceipt_batchId_fileId_chunkIndex_key"
  ON "ImportChunkReceipt" ("batchId", "fileId", "chunkIndex");
CREATE INDEX IF NOT EXISTS "ImportChunkReceipt_fileId_idx"
  ON "ImportChunkReceipt" ("fileId");
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ImportChunkReceipt_fileId_fkey') THEN
    ALTER TABLE "ImportChunkReceipt"
      ADD CONSTRAINT "ImportChunkReceipt_fileId_fkey"
      FOREIGN KEY ("fileId") REFERENCES "ImportFile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
