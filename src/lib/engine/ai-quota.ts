/**
 * 4-Layer Atomic AI & Voice STT Quota Governance (V3-B1 / V3-B2 + Batch 4 Lease Ledger):
 * 1. Daily token budget per tenant
 * 2. Requests-per-minute (RPM) per tenant
 * 3. Concurrent in-flight AI executions per tenant (per-call TenantAiReservation leases — crash safe!)
 * 4. Process-wide provider concurrency cap
 *
 * Crash recovery policy:
 * - Expired RESERVED leases (never sent to provider) -> RELEASED (frees concurrency + token reserve).
 * - Expired IN_FLIGHT leases (may have hit provider) -> UNKNOWN (frees concurrency slot so tenant is
 *   never deadlocked, while conservatively keeping reservedTokens counted for the UTC day!).
 */

import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "../db";

export const GLOBAL_PROVIDER_CONCURRENCY_CAP = 12;
export const DEFAULT_RESERVATION_LEASE_MS = 90_000;
let globalInFlightCount = 0;

export type AiQuotaReservation = {
  reservationId: string;
  requestKey: string;
  clientId: string;
  quotaDate: string;
  estimatedTokens: number;
};

function quotaDateUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Reclaims expired per-call reservations for one tenant inside an active transaction.
 * RESERVED -> RELEASED (never hit provider); IN_FLIGHT -> UNKNOWN (frees slot, holds token reserve).
 */
async function reclaimExpiredLeasesTx(
  tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
  clientId: string,
  quotaDate: string,
  now: Date,
): Promise<void> {
  await tx.tenantAiReservation.updateMany({
    where: { clientId, quotaDate, status: "RESERVED", leaseExpiresAt: { lte: now } },
    data: { status: "RELEASED", resolvedAt: now },
  });
  await tx.tenantAiReservation.updateMany({
    where: { clientId, quotaDate, status: "IN_FLIGHT", leaseExpiresAt: { lte: now } },
    data: { status: "UNKNOWN", resolvedAt: now },
  });
}

/**
 * Atomically checks and reserves AI tokens, RPM window, and concurrency slots for one tenant.
 */
export async function reserveAiQuota(opts: {
  clientId: string;
  requestKey?: string;
  estimatedTokens?: number;
  dailyTokenLimit?: number;
  rpmLimit?: number;
  maxConcurrent?: number;
  leaseMs?: number;
  now?: Date;
}): Promise<
  | { ok: true; reservation: AiQuotaReservation }
  | { ok: false; reason: "provider_busy" | "concurrent_limit" | "rpm_limit" | "daily_token_budget" }
> {
  if (globalInFlightCount >= GLOBAL_PROVIDER_CONCURRENCY_CAP) {
    return { ok: false, reason: "provider_busy" };
  }

  const now = opts.now ?? new Date();
  const qDate = quotaDateUtc(now);
  const est = Math.max(50, Math.min(8000, Math.round(opts.estimatedTokens ?? 1200)));
  const dailyLimit = Math.max(1000, opts.dailyTokenLimit ?? 50_000);
  const rpmLimit = Math.max(1, opts.rpmLimit ?? 20);
  const maxConc = Math.max(1, opts.maxConcurrent ?? 3);
  const leaseMs = Math.max(5_000, Math.min(5 * 60_000, opts.leaseMs ?? DEFAULT_RESERVATION_LEASE_MS));
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const reqKey = opts.requestKey?.trim() || `ai_${randomUUID().replace(/-/g, "")}`;
  const resId = `air_${randomUUID().replace(/-/g, "").slice(0, 20)}`;

  const txOutcome = await db.$transaction(async (tx) => {
    const rowId = `aiu_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    await tx.$executeRaw`
      INSERT INTO "TenantAiUsage" ("id", "clientId", "quotaDate", "windowStartedAt", "updatedAt")
      VALUES (${rowId}, ${opts.clientId}, ${qDate}, ${now}, NOW())
      ON CONFLICT ("clientId", "quotaDate") DO NOTHING
    `;

    // Serialize all quota decisions for (clientId, quotaDate) on the aggregate row lock
    const rows = await tx.$queryRaw<
      {
        id: string;
        windowStartedAt: Date;
        windowRequests: number;
      }[]
    >`
      SELECT "id", "windowStartedAt", "windowRequests"
      FROM "TenantAiUsage"
      WHERE "clientId" = ${opts.clientId} AND "quotaDate" = ${qDate}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { ok: false as const, reason: "daily_token_budget" as const };

    // Reclaim any crashed/expired leases before computing live concurrency & reserved budget
    await reclaimExpiredLeasesTx(tx, opts.clientId, qDate, now);

    // Derive authoritative counts straight from per-call reservation ledger (zero counter drift!)
    const aggRows = await tx.$queryRaw<
      { activeCount: bigint; heldTokens: bigint; completedTokens: bigint }[]
    >`
      SELECT
        COUNT(*) FILTER (WHERE "status" IN ('RESERVED', 'IN_FLIGHT')) AS "activeCount",
        COALESCE(SUM("reservedTokens") FILTER (WHERE "status" IN ('RESERVED', 'IN_FLIGHT', 'UNKNOWN')), 0) AS "heldTokens",
        COALESCE(SUM(COALESCE("actualTokens", 0)) FILTER (WHERE "status" = 'COMPLETED'), 0) AS "completedTokens"
      FROM "TenantAiReservation"
      WHERE "clientId" = ${opts.clientId} AND "quotaDate" = ${qDate}
    `;
    const activeCount = Number(aggRows[0]?.activeCount ?? 0);
    const heldTokens = Number(aggRows[0]?.heldTokens ?? 0);
    const completedTokens = Number(aggRows[0]?.completedTokens ?? 0);

    const windowExpired = now.getTime() - new Date(row.windowStartedAt).getTime() >= 60_000;
    const curWinReqs = windowExpired ? 0 : row.windowRequests;
    const nextWinStart = windowExpired ? now : new Date(row.windowStartedAt);

    if (activeCount >= maxConc) {
      return { ok: false as const, reason: "concurrent_limit" as const };
    }
    if (curWinReqs >= rpmLimit) {
      return { ok: false as const, reason: "rpm_limit" as const };
    }
    if (completedTokens + heldTokens + est > dailyLimit) {
      return { ok: false as const, reason: "daily_token_budget" as const };
    }

    await tx.tenantAiReservation.create({
      data: {
        id: resId,
        clientId: opts.clientId,
        quotaDate: qDate,
        requestKey: reqKey,
        reservedTokens: est,
        status: "RESERVED",
        leaseExpiresAt,
        heartbeatAt: now,
        createdAt: now,
      },
    });

    await tx.$executeRaw`
      UPDATE "TenantAiUsage"
      SET "requestCount" = "requestCount" + 1,
          "windowStartedAt" = ${nextWinStart},
          "windowRequests" = ${curWinReqs + 1},
          "reservedTokens" = ${heldTokens + est},
          "activeInFlight" = ${activeCount + 1},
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
      reservationId: resId,
      requestKey: reqKey,
      clientId: opts.clientId,
      quotaDate: qDate,
      estimatedTokens: est,
    },
  };
}

/** Transitions a reservation right before dispatching the external LLM request. */
export async function markAiInFlight(reservation: AiQuotaReservation, now = new Date()): Promise<void> {
  await db.tenantAiReservation
    .updateMany({
      where: { id: reservation.reservationId, clientId: reservation.clientId, status: "RESERVED" },
      data: { status: "IN_FLIGHT", heartbeatAt: now },
    })
    .catch(() => {});
}

/** Extends the lease for legitimate long-running AI calls. */
export async function heartbeatAiReservation(
  reservation: AiQuotaReservation,
  leaseMs = DEFAULT_RESERVATION_LEASE_MS,
  now = new Date(),
): Promise<void> {
  await db.tenantAiReservation
    .updateMany({
      where: {
        id: reservation.reservationId,
        clientId: reservation.clientId,
        status: { in: ["RESERVED", "IN_FLIGHT"] },
      },
      data: { heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + leaseMs) },
    })
    .catch(() => {});
}

/**
 * Releases reserved capacity & settles actual consumed tokens idempotently.
 * - "completed": records actual tokens consumed (default).
 * - "released": call definitely never hit provider; returns both slot and token reserve.
 * - "unknown": ambiguous timeout; frees concurrency slot while keeping token reserve counted.
 */
export async function settleAiQuota(
  reservation: AiQuotaReservation,
  actualTokensUsed: number,
  outcome: "completed" | "released" | "unknown" = "completed",
  now = new Date(),
): Promise<void> {
  globalInFlightCount = Math.max(0, globalInFlightCount - 1);
  const actual = Math.max(0, Math.min(20_000, Math.round(actualTokensUsed)));
  const targetStatus = outcome === "released" ? "RELEASED" : outcome === "unknown" ? "UNKNOWN" : "COMPLETED";

  await db
    .$transaction(async (tx) => {
      const updated = await tx.tenantAiReservation.updateMany({
        where: {
          id: reservation.reservationId,
          clientId: reservation.clientId,
          status: { in: ["RESERVED", "IN_FLIGHT"] },
        },
        data: {
          status: targetStatus,
          ...(targetStatus === "COMPLETED" ? { actualTokens: actual } : {}),
          resolvedAt: now,
        },
      });
      if (!updated.count) return;

      const aggRows = await tx.$queryRaw<
        { activeCount: bigint; heldTokens: bigint; completedTokens: bigint }[]
      >`
        SELECT
          COUNT(*) FILTER (WHERE "status" IN ('RESERVED', 'IN_FLIGHT')) AS "activeCount",
          COALESCE(SUM("reservedTokens") FILTER (WHERE "status" IN ('RESERVED', 'IN_FLIGHT', 'UNKNOWN')), 0) AS "heldTokens",
          COALESCE(SUM(COALESCE("actualTokens", 0)) FILTER (WHERE "status" = 'COMPLETED'), 0) AS "completedTokens"
        FROM "TenantAiReservation"
        WHERE "clientId" = ${reservation.clientId} AND "quotaDate" = ${reservation.quotaDate}
      `;
      await tx.$executeRaw`
        UPDATE "TenantAiUsage"
        SET "reservedTokens" = ${Number(aggRows[0]?.heldTokens ?? 0)},
            "actualTokens" = ${Number(aggRows[0]?.completedTokens ?? 0)},
            "activeInFlight" = ${Number(aggRows[0]?.activeCount ?? 0)},
            "updatedAt" = NOW()
        WHERE "clientId" = ${reservation.clientId} AND "quotaDate" = ${reservation.quotaDate}
      `;
    })
    .catch((err) => {
      console.warn("[ai-quota] settle failed:", err instanceof Error ? err.message : String(err));
    });
}

/** Reclaims stale leases across all tenants (useful from cron housekeeping). */
export async function reclaimAllExpiredAiLeases(now = new Date()): Promise<{ released: number; unknown: number }> {
  const [released, unknown] = await Promise.all([
    db.tenantAiReservation.updateMany({
      where: { status: "RESERVED", leaseExpiresAt: { lte: now } },
      data: { status: "RELEASED", resolvedAt: now },
    }),
    db.tenantAiReservation.updateMany({
      where: { status: "IN_FLIGHT", leaseExpiresAt: { lte: now } },
      data: { status: "UNKNOWN", resolvedAt: now },
    }),
  ]);
  return { released: released.count, unknown: unknown.count };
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
