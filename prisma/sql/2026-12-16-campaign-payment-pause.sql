-- Additive migration for Meta Payment/Eligibility Auto-Pause & Per-Attempt Delivery Ledger

ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "pauseReason" TEXT;
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "pausedErrorCode" INTEGER;
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "pausedError" TEXT;
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "pausedAt" TIMESTAMP(3);
ALTER TABLE "CampaignRun" ADD COLUMN IF NOT EXISTS "pausedWabaId" TEXT;

CREATE INDEX IF NOT EXISTS "CampaignRun_status_pauseReason_idx"
  ON "CampaignRun"("status", "pauseReason");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'MessageAttemptStatus') THEN
    CREATE TYPE "MessageAttemptStatus" AS ENUM (
      'PREPARED',
      'SUBMITTING',
      'ACCEPTED',
      'DELIVERED',
      'READ',
      'FAILED',
      'UNKNOWN'
    );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "MessageDeliveryAttempt" (
  "id" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "attemptNumber" INTEGER NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "provider" "Provider" NOT NULL DEFAULT 'META',
  "providerMessageId" TEXT,
  "requestSha256" TEXT,
  "status" "MessageAttemptStatus" NOT NULL DEFAULT 'PREPARED',
  "errorCode" INTEGER,
  "error" TEXT,
  "fbtraceId" TEXT,
  "submittedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "MessageDeliveryAttempt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "MessageDeliveryAttempt_idempotencyKey_key"
  ON "MessageDeliveryAttempt"("idempotencyKey");

CREATE UNIQUE INDEX IF NOT EXISTS "MessageDeliveryAttempt_providerMessageId_key"
  ON "MessageDeliveryAttempt"("providerMessageId");

CREATE UNIQUE INDEX IF NOT EXISTS "MessageDeliveryAttempt_messageId_attemptNumber_key"
  ON "MessageDeliveryAttempt"("messageId", "attemptNumber");

CREATE INDEX IF NOT EXISTS "MessageDeliveryAttempt_clientId_messageId_status_idx"
  ON "MessageDeliveryAttempt"("clientId", "messageId", "status");

CREATE INDEX IF NOT EXISTS "MessageDeliveryAttempt_providerMessageId_idx"
  ON "MessageDeliveryAttempt"("providerMessageId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MessageDeliveryAttempt_messageId_fkey') THEN
    ALTER TABLE "MessageDeliveryAttempt"
      ADD CONSTRAINT "MessageDeliveryAttempt_messageId_fkey"
      FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
