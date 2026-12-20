/**
 * 4-Layer Atomic AI & Voice STT Quota Governance (V3-B1 / V3-B2):
 * 1. Daily token budget per tenant
 * 2. Requests-per-minute (RPM) per tenant
 * 3. Concurrent in-flight AI executions per tenant
 * 4. Process-wide provider concurrency cap
 * Uses PostgreSQL FOR UPDATE row locking ("reserve first, settle later") with zero external Redis deps.
 */

import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "../db";

export const GLOBAL_PROVIDER_CONCURRENCY_CAP = 12;
let globalInFlightCount = 0;

export type AiQuotaReservation = {
  reservationId: string;
  clientId: string;
  quotaDate: string;
  estimatedTokens: number;
};

function quotaDateUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Atomically checks and reserves AI tokens, RPM window, and concurrency slots for one tenant.
 */
export async function reserveAiQuota(opts: {
  clientId: string;
  estimatedTokens?: number;
  dailyTokenLimit?: number;
  rpmLimit?: number;
  maxConcurrent?: number;
  now?: Date;
}): Promise<{ ok: true; reservation: AiQuotaReservation } | { ok: false; reason: "provider_busy" | "concurrent_limit" | "rpm_limit" | "daily_token_budget" }> {
  if (globalInFlightCount >= GLOBAL_PROVIDER_CONCURRENCY_CAP) {
    return { ok: false, reason: "provider_busy" };
  }

  const now = opts.now ?? new Date();
  const qDate = quotaDateUtc(now);
  const est = Math.max(50, Math.min(8000, Math.round(opts.estimatedTokens ?? 1200)));
  const dailyLimit = Math.max(1000, opts.dailyTokenLimit ?? 50_000);
  const rpmLimit = Math.max(1, opts.rpmLimit ?? 20);
  const maxConc = Math.max(1, opts.maxConcurrent ?? 3);

  const txOutcome = await db.$transaction(async (tx) => {
    const rowId = `aiu_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    await tx.$executeRaw`
      INSERT INTO "TenantAiUsage" ("id", "clientId", "quotaDate", "windowStartedAt", "updatedAt")
      VALUES (${rowId}, ${opts.clientId}, ${qDate}, ${now}, NOW())
      ON CONFLICT ("clientId", "quotaDate") DO NOTHING
    `;

    const rows = await tx.$queryRaw<
      {
        id: string;
        windowStartedAt: Date;
        windowRequests: number;
        reservedTokens: number;
        actualTokens: number;
        activeInFlight: number;
      }[]
    >`
      SELECT "id", "windowStartedAt", "windowRequests", "reservedTokens", "actualTokens", "activeInFlight"
      FROM "TenantAiUsage"
      WHERE "clientId" = ${opts.clientId} AND "quotaDate" = ${qDate}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { ok: false as const, reason: "daily_token_budget" as const };

    const windowExpired = now.getTime() - new Date(row.windowStartedAt).getTime() >= 60_000;
    const curWinReqs = windowExpired ? 0 : row.windowRequests;
    const nextWinStart = windowExpired ? now : new Date(row.windowStartedAt);

    if (row.activeInFlight >= maxConc) {
      return { ok: false as const, reason: "concurrent_limit" as const };
    }
    if (curWinReqs >= rpmLimit) {
      return { ok: false as const, reason: "rpm_limit" as const };
    }
    if (row.actualTokens + row.reservedTokens + est > dailyLimit) {
      return { ok: false as const, reason: "daily_token_budget" as const };
    }

    await tx.$executeRaw`
      UPDATE "TenantAiUsage"
      SET "requestCount" = "requestCount" + 1,
          "windowStartedAt" = ${nextWinStart},
          "windowRequests" = ${curWinReqs + 1},
          "reservedTokens" = "reservedTokens" + ${est},
          "activeInFlight" = "activeInFlight" + 1,
          "updatedAt" = NOW()
      WHERE "id" = ${row.id}
    `;

    return { ok: true as const };
  });

  if (!txOutcome.ok) return txOutcome;

  globalInFlightCount++;
  return {
    ok: true,
    reservation: {
      reservationId: randomUUID(),
      clientId: opts.clientId,
      quotaDate: qDate,
      estimatedTokens: est,
    },
  };
}

/** Releases reserved capacity & settles actual consumed tokens after provider returns or fails. */
export async function settleAiQuota(reservation: AiQuotaReservation, actualTokensUsed: number): Promise<void> {
  globalInFlightCount = Math.max(0, globalInFlightCount - 1);
  const actual = Math.max(0, Math.min(20_000, Math.round(actualTokensUsed)));

  await db.$executeRaw`
    UPDATE "TenantAiUsage"
    SET "reservedTokens" = GREATEST(0, "reservedTokens" - ${reservation.estimatedTokens}),
        "actualTokens" = "actualTokens" + ${actual},
        "activeInFlight" = GREATEST(0, "activeInFlight" - 1),
        "updatedAt" = NOW()
    WHERE "clientId" = ${reservation.clientId} AND "quotaDate" = ${reservation.quotaDate}
  `.catch((err) => {
    console.warn("[ai-quota] settle failed:", err instanceof Error ? err.message : String(err));
  });
}

/** Atomically reserves daily voice transcription seconds for one tenant. */
export async function reserveVoiceQuota(opts: {
  clientId: string;
  estimatedSeconds: number;
  dailyMinutesLimit?: number;
  now?: Date;
}): Promise<{ ok: true } | { ok: false; reason: "voice_daily_limit" }> {
  const now = opts.now ?? new Date();
  const qDate = quotaDateUtc(now);
  const sec = Math.max(5, Math.min(300, Math.round(opts.estimatedSeconds)));
  const capSeconds = Math.max(1, opts.dailyMinutesLimit ?? 30) * 60;

  return db.$transaction(async (tx) => {
    const rowId = `aiu_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    await tx.$executeRaw`
      INSERT INTO "TenantAiUsage" ("id", "clientId", "quotaDate", "windowStartedAt", "updatedAt")
      VALUES (${rowId}, ${opts.clientId}, ${qDate}, ${now}, NOW())
      ON CONFLICT ("clientId", "quotaDate") DO NOTHING
    `;

    const rows = await tx.$queryRaw<{ id: string; voiceSeconds: number }[]>`
      SELECT "id", "voiceSeconds"
      FROM "TenantAiUsage"
      WHERE "clientId" = ${opts.clientId} AND "quotaDate" = ${qDate}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row || row.voiceSeconds + sec > capSeconds) {
      return { ok: false as const, reason: "voice_daily_limit" as const };
    }

    await tx.$executeRaw`
      UPDATE "TenantAiUsage"
      SET "voiceSeconds" = "voiceSeconds" + ${sec},
          "updatedAt" = NOW()
      WHERE "id" = ${row.id}
    `;
    return { ok: true as const };
  });
}
