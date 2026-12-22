import "server-only";
import { db } from "./db";
import type { DbClient } from "./meta-payment";
import {
  evaluateCustomerFrequency,
  ROLLING_7D_MS,
  type CustomerFrequencyEvaluation,
} from "./marketing-frequency-shared";

export * from "./marketing-frequency-shared";

const CHUNK_SIZE = 2000;

type RawTouchRow = {
  customerId: string;
  messageId: string;
  ts: Date;
};

/**
 * Loads deduplicated logical marketing touch timestamps per customer across ALL numbers,
 * WABAs, and portfolios for this tenant over the rolling 7-day UTC window.
 *
 * Counts:
 * - Confirmed submitted/delivered/read marketing messages (`SENT`, `DELIVERED`, `READ`)
 * - In-flight or ambiguous `MessageDeliveryAttempt` reservations (`SUBMITTING`, `UNKNOWN`, `ACCEPTED`)
 *
 * Never double-counts retries of the same logical `messageId`.
 * Never counts ordinary UTILITY / AUTHENTICATION / service replies.
 */
export async function loadTenantMarketingTouchTimestamps(
  clientId: string,
  customerIds: readonly string[],
  now = new Date(),
  options?: { tx?: DbClient; excludeMessageId?: string | null },
): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  const uniqueIds = [...new Set(customerIds.filter(Boolean))];
  if (!uniqueIds.length) return result;

  const client = options?.tx ?? db;
  const excludeId = options?.excludeMessageId ?? null;
  const cutoff = new Date(now.getTime() - ROLLING_7D_MS);

  // Track logical messageId -> earliest/representative timestamp so retries never double-count.
  const seenLogical = new Map<string, { customerId: string; tsMs: number }>();

  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const slice = uniqueIds.slice(i, i + CHUNK_SIZE);
    const [sentMessages, inflightAttempts] = await Promise.all([
      client.message.findMany({
        where: {
          customerId: { in: slice },
          customer: { clientId },
          status: { in: ["SENT", "DELIVERED", "READ"] },
          sentAt: { gt: cutoff, lte: now },
          template: { category: "MARKETING" },
          ...(excludeId ? { id: { not: excludeId } } : {}),
        },
        select: { id: true, customerId: true, sentAt: true },
      }),
      client.messageDeliveryAttempt.findMany({
        where: {
          clientId,
          status: { in: ["SUBMITTING", "UNKNOWN", "ACCEPTED"] },
          createdAt: { gt: cutoff, lte: now },
          message: {
            customerId: { in: slice },
            template: { category: "MARKETING" },
            ...(excludeId ? { id: { not: excludeId } } : {}),
          },
        },
        select: {
          messageId: true,
          submittedAt: true,
          createdAt: true,
          message: { select: { customerId: true } },
        },
      }),
    ]);

    const rows: RawTouchRow[] = [];
    for (const m of sentMessages) {
      if (m.sentAt) rows.push({ customerId: m.customerId, messageId: m.id, ts: m.sentAt });
    }
    for (const a of inflightAttempts) {
      rows.push({
        customerId: a.message.customerId,
        messageId: a.messageId,
        ts: a.submittedAt ?? a.createdAt,
      });
    }

    const nowMs = now.getTime();
    for (const r of rows) {
      const tsMs = r.ts.getTime();
      if (tsMs > nowMs) continue;
      const prev = seenLogical.get(r.messageId);
      // Prefer the earliest authoritative timestamp for this logical message
      if (!prev || tsMs < prev.tsMs) {
        seenLogical.set(r.messageId, { customerId: r.customerId, tsMs });
      }
    }
  }

  for (const { customerId, tsMs } of seenLogical.values()) {
    const arr = result.get(customerId);
    if (arr) arr.push(tsMs);
    else result.set(customerId, [tsMs]);
  }
  return result;
}

/**
 * Returns tenant-wide rolling 24h/7d frequency evaluations for the given customers.
 */
export async function getCustomerFrequencyMap(
  clientId: string,
  customerIds: readonly string[],
  now = new Date(),
  options?: { tx?: DbClient; excludeMessageId?: string | null },
): Promise<Map<string, CustomerFrequencyEvaluation>> {
  const tsMap = await loadTenantMarketingTouchTimestamps(clientId, customerIds, now, options);
  const out = new Map<string, CustomerFrequencyEvaluation>();
  const nowMs = now.getTime();
  for (const id of customerIds) {
    out.set(id, evaluateCustomerFrequency(tsMap.get(id) ?? [], nowMs));
  }
  return out;
}

/**
 * Fast, locked check for one customer inside the dispatcher's atomic claim transaction.
 */
export async function evaluateSingleCustomerFrequencyInTx(
  tx: DbClient,
  clientId: string,
  customerId: string,
  now = new Date(),
  excludeMessageId?: string | null,
): Promise<CustomerFrequencyEvaluation> {
  const tsMap = await loadTenantMarketingTouchTimestamps(clientId, [customerId], now, {
    tx,
    excludeMessageId,
  });
  return evaluateCustomerFrequency(tsMap.get(customerId) ?? [], now.getTime());
}
