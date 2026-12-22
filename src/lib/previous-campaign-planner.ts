import "server-only";
import { createHash } from "node:crypto";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { db } from "./db";
import type { DbClient } from "./meta-payment";
import { campaignAudienceWhere } from "./audiences";
import { withCampaignEligibleCustomer } from "./chat-archive";
import { APP_TZ } from "./format";
import { RETRY_AFTER_HOURS, RETRY_UNTIL_DAYS, SKIP_CODES, SKIP_DAYS } from "./held";
import { tierLimit } from "./limits";
import {
  DAY_MS,
  HOUR_MS,
  loadTenantMarketingTouchTimestamps,
  RISK_POLICY_VERSION,
} from "./marketing-frequency";
import {
  evaluateCustomerFrequency,
  computeEffectiveSenderCapacity,
} from "./marketing-frequency-shared";
import { normalizeMarketingGapScope } from "./marketing-gap";
import { normalizePhone } from "./phone";
import { quietUntil } from "./rules";
import { INACTIVE_TAG } from "./schedule";
import { clientNumbers, numberLabel, resolveEffectiveSender } from "./senders";
import { INDIA_GST_RATE, RATES } from "./spend";
import {
  classifySkipErrorForRecovery,
  rankSendersByAffinityPure,
  type CombinedSplitPreview,
  type MultiNumberOpportunityItem,
  type PreviousCampaignStrategy,
  type RecentCampaignSuggestion,
  type SenderAffinityCandidate,
  type SevenWayCounts,
} from "./previous-campaign-planner-shared";

export * from "./previous-campaign-planner-shared";

/** Dedicated server-side cohort cap (separate from manual UI search-picker MAX_HAND_PICKED=500). */
export const MAX_COHORT_IDS = 5000;
const CHUNK_SIZE = 2000;
const STALE_HEALTH_MS = 24 * HOUR_MS;

function isHealthyMarketingSender(n: {
  qualityRating: string | null;
  statusCheckedAt: Date | null;
} | null | undefined): { healthy: boolean; stale: boolean } {
  if (!n) return { healthy: false, stale: true };
  const stale = Boolean(n.statusCheckedAt && Date.now() - n.statusCheckedAt.getTime() > STALE_HEALTH_MS);
  if (stale) return { healthy: false, stale: true };
  const raw = n.qualityRating;
  const rating = (raw || "").toUpperCase();
  if (!raw || rating !== "GREEN") return { healthy: false, stale: !raw || rating === "UNKNOWN" || rating === "NA" };
  return { healthy: true, stale: false };
}

function hasPositiveMarketingConsent(c: {
  optInAt: Date | null;
  optInSource: string | null;
}): boolean {
  return Boolean(
    c.optInAt &&
    c.optInSource &&
    c.optInSource.trim().length > 0 &&
    !c.optInSource.includes("(WhatsApp: Yes)"),
  );
}

/**
 * Resolves the canonical root campaign ID for multi-generation split/recovery lineages
 * (P100 -> C200 -> C300 all resolve to P100), guarded against cycles and tenant boundaries.
 */
export async function resolveCanonicalRootCampaignId(
  clientId: string,
  campaignId: string,
  tx: DbClient = db,
): Promise<string> {
  let current = campaignId.trim();
  const visited = new Set<string>([current]);
  for (let depth = 0; depth < 20; depth++) {
    const row = await tx.campaign.findFirst({
      where: { id: current, clientId },
      select: { originCampaignId: true },
    });
    if (!row?.originCampaignId) return current;
    const parent = row.originCampaignId.trim();
    if (!parent || visited.has(parent)) return current;
    visited.add(parent);
    current = parent;
  }
  return current;
}

/**
 * Returns every campaign ID belonging to the same canonical root family (root + children + grandchildren).
 */
export async function getCampaignFamilyIds(
  clientId: string,
  campaignId: string,
  tx: DbClient = db,
): Promise<{ rootId: string; familyIds: string[] }> {
  const rootId = await resolveCanonicalRootCampaignId(clientId, campaignId, tx);
  const allClientCampaigns = await tx.campaign.findMany({
    where: { clientId },
    select: { id: true, originCampaignId: true },
  });
  const byParent = new Map<string, string[]>();
  for (const c of allClientCampaigns) {
    if (!c.originCampaignId) continue;
    const list = byParent.get(c.originCampaignId) ?? [];
    list.push(c.id);
    byParent.set(c.originCampaignId, list);
  }
  const seen = new Set<string>([rootId, campaignId]);
  const queue = [rootId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of byParent.get(cur) ?? []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return { rootId, familyIds: [...seen] };
}

/** Snaps a Date outside quiet hours to the next valid morning slot (default 10:00 AM IST). */
export function snapOutsideQuietHours(
  date: Date,
  rules: { quietFrom: string | null; quietTo: string | null },
  fallbackHHmm = "10:00",
): Date {
  const end = quietUntil(rules, date);
  if (!end) return date;
  // Add a small buffer past quiet end, preferring 10:00 AM IST on that day if it is outside quiet hours.
  const ymd = formatInTimeZone(end, APP_TZ, "yyyy-MM-dd");
  const preferred = fromZonedTime(`${ymd}T${fallbackHHmm}:00`, APP_TZ);
  if (preferred >= end && !quietUntil(rules, preferred)) return preferred;
  return end;
}

/**
 * Computes conservative portfolio capacity using `clientId` as the fallback portfolio key
 * until verified Meta Business Portfolio IDs are stored in the schema.
 * NEVER multiplies capacity across 20 phone numbers.
 */
export async function getConservativePortfolioCapacity(
  clientId: string,
  senderId?: string | null,
  now = new Date(),
): Promise<{
  senderDailyCapLeft: number | null;
  portfolioLeft: number | null;
  effectiveCap: number | null;
  isEstimatedPortfolioKey: boolean;
}> {
  const numbers = await clientNumbers(clientId);
  if (!numbers.length) {
    return { senderDailyCapLeft: null, portfolioLeft: null, effectiveCap: null, isEstimatedPortfolioKey: true };
  }
  const sender = (senderId && numbers.find((n) => n.id === senderId)) || numbers[0];
  const dayAgo = new Date(now.getTime() - DAY_MS);

  // Use the highest known tier across tenant numbers (Meta reports portfolio limit on numbers).
  const limits = numbers.map((n) => tierLimit(n.messagingTier));
  const portfolioLimit = limits.some((l) => l === null)
    ? null
    : Math.max(...limits.filter((l): l is number => typeof l === "number"));

  const [row] = await db.$queryRaw<{ clientUsed: number; numberUsed: number }[]>`
    SELECT
      (count(DISTINCT m."customerId"))::int AS "clientUsed",
      (count(DISTINCT m."customerId") FILTER (WHERE m."senderId" = ${sender.id}))::int AS "numberUsed"
    FROM "Message" m
    WHERE m."senderId" IN (SELECT w.id FROM "WhatsAppNumber" w WHERE w."clientId" = ${clientId})
      AND m."sentAt" >= ${dayAgo}
      AND m.status IN ('SENT', 'DELIVERED', 'READ')
      AND NOT EXISTS (
        SELECT 1 FROM "Reply" r
        WHERE r."customerId" = m."customerId" AND r."receivedAt" <= m."sentAt" AND r."receivedAt" > m."sentAt" - interval '24 hours'
      )`;

  const portfolioLeft = portfolioLimit === null ? null : Math.max(0, portfolioLimit - (row?.clientUsed ?? 0));
  const senderDailyCapLeft =
    sender.dailyCap != null ? Math.max(0, sender.dailyCap - (row?.numberUsed ?? 0)) : null;

  return {
    senderDailyCapLeft,
    portfolioLeft,
    effectiveCap: computeEffectiveSenderCapacity({ senderDailyCapLeft, portfolioLeft }),
    isEstimatedPortfolioKey: true,
  };
}

/**
 * Fetches up to 5 recent marketing campaigns (last `lookbackDays` days) with exact
 * run-scoped counts, reason-verified skip recovery counts, and overlap with current audience.
 */
export async function getRecentCampaignSuggestions(
  clientId: string,
  opts: {
    excludeCampaignId?: string | null;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    lookbackDays?: number;
    now?: Date;
  } = {},
): Promise<RecentCampaignSuggestion[]> {
  const now = opts.now ?? new Date();
  const lookbackDays = Math.min(30, Math.max(1, opts.lookbackDays ?? 7));
  const since = new Date(now.getTime() - lookbackDays * DAY_MS);

  const [numbers, senderRes, runs] = await Promise.all([
    clientNumbers(clientId),
    resolveEffectiveSender(clientId, opts.currentSenderId || null),
    db.campaignRun.findMany({
      where: {
        startedAt: { gte: since },
        campaign: {
          clientId,
          template: { category: "MARKETING" },
          ...(opts.excludeCampaignId ? { id: { not: opts.excludeCampaignId } } : {}),
        },
      },
      include: {
        campaign: {
          select: {
            id: true,
            name: true,
            senderId: true,
            originCampaignId: true,
            template: { select: { name: true } },
          },
        },
      },
      orderBy: { startedAt: "desc" },
      take: 25,
    }),
  ]);

  if (!runs.length) return [];

  // Keep only the latest run per campaignId (up to 5 campaigns).
  const latestByCampaign = new Map<string, (typeof runs)[number]>();
  for (const r of runs) {
    if (!latestByCampaign.has(r.campaignId)) latestByCampaign.set(r.campaignId, r);
    if (latestByCampaign.size >= 5) break;
  }

  const chosenRuns = [...latestByCampaign.values()];
  const numberById = new Map(numbers.map((n) => [n.id, n]));
  const currentEffectiveSenderId = senderRes.status === "resolved" ? senderRes.number.id : null;

  // Current audience IDs for overlap display (if audienceTag is provided or Everyone).
  const currentAudWhere = await campaignAudienceWhere(
    clientId,
    opts.currentAudienceTag?.trim() || null,
    { includeIds: opts.includeIds, excludeIds: opts.excludeIds, segments: opts.segments },
    { requirePositiveConsent: false },
  );
  const currentAudienceIds = new Set(
    (await db.customer.findMany({ where: currentAudWhere, select: { id: true } })).map((c) => c.id),
  );

  const suggestions: RecentCampaignSuggestion[] = [];

  for (const r of chosenRuns) {
    const msgs = await db.message.findMany({
      where: { runId: r.id },
      select: { customerId: true, status: true, error: true, errorCode: true, failedAt: true },
    });
    if (!msgs.length) continue;

    // One authoritative outcome per customer inside this run.
    const perCustomer = new Map<string, { status: string; error: string | null; errorCode: number | null; failedAt: Date | null }>();
    for (const m of msgs) {
      const prev = perCustomer.get(m.customerId);
      const rank = (s: string) =>
        s === "READ" ? 6 : s === "DELIVERED" ? 5 : s === "SENT" ? 4 : s === "FAILED" ? 3 : s === "SKIPPED" ? 2 : 1;
      if (!prev || rank(m.status) > rank(prev.status)) {
        perCustomer.set(m.customerId, m);
      }
    }

    const custIds = [...perCustomer.keys()];
    const custRows = new Map<string, { optedOut: boolean; unreachable: boolean; deletedAt: Date | null; chatArchivedAt: Date | null; chatArchiveExcludeCampaigns: boolean; optInAt: Date | null; optInSource: string | null }>();
    for (let i = 0; i < custIds.length; i += CHUNK_SIZE) {
      const slice = custIds.slice(i, i + CHUNK_SIZE);
      const rows = await db.customer.findMany({
        where: { id: { in: slice }, clientId },
        select: {
          id: true,
          optedOut: true,
          unreachable: true,
          deletedAt: true,
          chatArchivedAt: true,
          chatArchiveExcludeCampaigns: true,
          optInAt: true,
          optInSource: true,
        },
      });
      for (const c of rows) custRows.set(c.id, c);
    }

    let reachedOnPrev = 0;
    let heldByGap = 0;
    let heldBySoftRule = 0;
    let meta131049 = 0;
    let meta130472 = 0;
    let permanentlyBlocked = 0;
    let nonRecoverableSkipped = 0;
    let retryReady131049Count = 0;
    let earliestRetryMs: number | null = null;
    let overlapWithCurrentAudience = 0;

    for (const [cid, m] of perCustomer.entries()) {
      if (currentAudienceIds.has(cid)) overlapWithCurrentAudience++;
      const c = custRows.get(cid);
      const hardBlocked =
        !c ||
        Boolean(c.deletedAt) ||
        c.optedOut ||
        c.unreachable ||
        Boolean(c.chatArchivedAt && c.chatArchiveExcludeCampaigns) ||
        !hasPositiveMarketingConsent(c);

      if (m.status === "SENT" || m.status === "DELIVERED" || m.status === "READ") {
        reachedOnPrev++;
      } else if (m.status === "FAILED" && m.errorCode === 131049) {
        meta131049++;
        if (!hardBlocked && m.failedAt) {
          const retryAtMs = m.failedAt.getTime() + RETRY_AFTER_HOURS * HOUR_MS;
          const staleMs = m.failedAt.getTime() + RETRY_UNTIL_DAYS * DAY_MS;
          if (now.getTime() < staleMs) {
            if (retryAtMs <= now.getTime()) retryReady131049Count++;
            if (earliestRetryMs === null || retryAtMs < earliestRetryMs) earliestRetryMs = retryAtMs;
          }
        }
      } else if (m.status === "FAILED" && m.errorCode === 130472) {
        meta130472++;
      } else if (hardBlocked) {
        permanentlyBlocked++;
      } else if (m.status === "SKIPPED") {
        const kind = classifySkipErrorForRecovery(m.error);
        if (kind === "HELD_GAP") heldByGap++;
        else if (kind === "HELD_SOFT") heldBySoftRule++;
        else nonRecoverableSkipped++;
      }
    }

    const effSenderId = r.effectiveSenderId ?? r.campaign.senderId ?? null;
    const senderObj = effSenderId ? numberById.get(effSenderId) : null;
    const senderLabel = senderObj ? numberLabel(senderObj) : effSenderId ? `Number ${effSenderId.slice(-4)}` : "Default number";
    const isDifferentSender = Boolean(currentEffectiveSenderId && effSenderId && currentEffectiveSenderId !== effSenderId);
    const hoursAgo = Math.max(0, Math.round((now.getTime() - r.startedAt.getTime()) / HOUR_MS));
    const daysAgo = Math.round((now.getTime() - r.startedAt.getTime()) / DAY_MS);
    const originRootId = await resolveCanonicalRootCampaignId(clientId, r.campaignId);

    suggestions.push({
      campaignId: r.campaignId,
      campaignName: r.campaign.name,
      originRootId,
      templateName: r.campaign.template.name,
      lastRunId: r.id,
      lastRunAt: r.startedAt.toISOString(),
      daysAgo,
      hoursAgo,
      senderId: effSenderId,
      senderLabel,
      isDifferentSender,
      totalInRun: perCustomer.size,
      counts: {
        reachedOnPrev,
        heldByGap,
        heldBySoftRule,
        meta131049,
        meta130472,
        permanentlyBlocked,
        nonRecoverableSkipped,
      },
      retryReady131049Count,
      earliestRetry131049At: earliestRetryMs !== null ? new Date(earliestRetryMs).toISOString() : null,
      overlapWithCurrentAudience,
    });
  }

  // Prioritize different-sender campaigns with recoverable contacts, then most recent.
  return suggestions.sort((a, b) => {
    const aScore = (a.isDifferentSender ? 10 : 0) + (a.counts.heldByGap + a.counts.heldBySoftRule > 0 ? 5 : 0);
    const bScore = (b.isDifferentSender ? 10 : 0) + (b.counts.heldByGap + b.counts.heldBySoftRule > 0 ? 5 : 0);
    return bScore - aScore || Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt);
  });
}

type ResolvedBuckets = {
  counts: SevenWayCounts;
  idsByBucket: {
    freshReady: string[];
    recoveredUnreached: string[];
    crossNumberRecent: string[];
    thisNumberCooldown: string[];
    metaProtected: string[];
    permanentlyExcluded: string[];
    tenantFrequencyProtected: string[];
  };
  unlocks: {
    earliestThisNumberUnlockAt: string | null;
    earliestCrossNumberUnlockAt: string | null;
    recommendedPart2At: string | null;
    earliestMetaRetryAt: string | null;
  };
  sourceInfo: {
    id: string;
    name: string;
    senderId: string | null;
    senderLabel: string;
    lastRunAt: string;
    hoursAgo: number;
    isDifferentSender: boolean;
    originRootId: string;
  };
  effectiveSender: CombinedSplitPreview["effectiveSender"];
  marketingGapScope: "PORTFOLIO" | "PER_NUMBER";
  gapHours: number;
  audienceFingerprint: string;
};

async function computeResolvedBuckets(
  clientId: string,
  opts: {
    sourceCampaignId: string;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
    now?: Date;
  },
): Promise<{ ok: true; data: ResolvedBuckets } | { ok: false; error: string }> {
  const now = opts.now ?? new Date();
  const [client, numbers, senderRes, sourceCampaign] = await Promise.all([
    db.client.findUnique({
      where: { id: clientId },
      select: { marketingGapHours: true, marketingGapScope: true, quietFrom: true, quietTo: true },
    }),
    clientNumbers(clientId),
    resolveEffectiveSender(clientId, opts.currentSenderId || null),
    db.campaign.findFirst({
      where: { id: opts.sourceCampaignId, clientId },
      include: { runs: { orderBy: { startedAt: "desc" }, take: 1 } },
    }),
  ]);

  if (!client) return { ok: false, error: "Workspace not found." };
  if (!sourceCampaign || !sourceCampaign.runs.length) {
    return { ok: false, error: "Selected previous campaign was not found or has not run yet." };
  }
  if (senderRes.status === "invalid_sender") return { ok: false, error: senderRes.reason };

  const lastRun = sourceCampaign.runs[0];
  const gapHours = Math.max(0, Math.round(client.marketingGapHours ?? 72));
  const marketingGapScope = normalizeMarketingGapScope(client.marketingGapScope);
  const numberById = new Map(numbers.map((n) => [n.id, n]));
  const effSender = senderRes.status === "resolved" ? senderRes.number : null;
  const effSenderId = effSender?.id ?? null;
  const effHealth = isHealthyMarketingSender(effSender);
  const prevSenderId = lastRun.effectiveSenderId ?? sourceCampaign.senderId ?? null;
  const prevSenderObj = prevSenderId ? numberById.get(prevSenderId) : null;
  const prevSenderLabel = prevSenderObj ? numberLabel(prevSenderObj) : prevSenderId ? `Number ${prevSenderId.slice(-4)}` : "Default number";
  const isDifferentSender = Boolean(effSenderId && prevSenderId && effSenderId !== prevSenderId);
  const originRootId = await resolveCanonicalRootCampaignId(clientId, sourceCampaign.id);

  // 1. Pull source run's message outcomes (strictly reason-classified).
  const prevMsgs = await db.message.findMany({
    where: { runId: lastRun.id },
    select: { customerId: true, status: true, error: true, errorCode: true, failedAt: true },
  });
  const prevReachedIds = new Set<string>();
  const prevSoftSkippedIds = new Set<string>();
  const prevAllIds = new Set<string>();
  for (const m of prevMsgs) {
    prevAllIds.add(m.customerId);
    if (m.status === "SENT" || m.status === "DELIVERED" || m.status === "READ") {
      prevReachedIds.add(m.customerId);
    }
  }
  for (const m of prevMsgs) {
    if (m.status === "SKIPPED" && !prevReachedIds.has(m.customerId)) {
      const kind = classifySkipErrorForRecovery(m.error);
      if (kind === "HELD_GAP" || kind === "HELD_SOFT") {
        prevSoftSkippedIds.add(m.customerId);
      }
    }
  }

  // 2. Pull current selected audience IDs.
  const audWhere = await campaignAudienceWhere(
    clientId,
    opts.currentAudienceTag?.trim() || null,
    {
      includeIds: opts.includeIds,
      excludeIds: opts.excludeIds,
      segments: opts.segments,
    },
    { requirePositiveConsent: false },
  );
  const currentBaseRows = await db.customer.findMany({
    where: audWhere,
    select: { id: true },
  });
  const currentAudSet = new Set(currentBaseRows.map((c) => c.id));
  const excludeSet = new Set(opts.excludeIds ?? []);

  // Union: current audience + every customer touched/skipped in the previous run (so optedOut/unreachable stay truthfully counted!).
  const unionIds = [...new Set([...currentAudSet, ...prevAllIds])].filter(
    (id) => !excludeSet.has(id),
  );

  // Also grab capacity snapshot in parallel.
  const capSnap = await getConservativePortfolioCapacity(clientId, effSenderId, now);

  // Fetch customer records in chunks.
  const customers: Array<{
    id: string;
    phone: string;
    optedOut: boolean;
    unreachable: boolean;
    deletedAt: Date | null;
    chatArchivedAt: Date | null;
    chatArchiveExcludeCampaigns: boolean;
    optInAt: Date | null;
    optInSource: string | null;
    tags: string[];
  }> = [];
  for (let i = 0; i < unionIds.length; i += CHUNK_SIZE) {
    const slice = unionIds.slice(i, i + CHUNK_SIZE);
    const rows = await db.customer.findMany({
      where: { id: { in: slice }, clientId },
      select: {
        id: true,
        phone: true,
        optedOut: true,
        unreachable: true,
        deletedAt: true,
        chatArchivedAt: true,
        chatArchiveExcludeCampaigns: true,
        optInAt: true,
        optInSource: true,
        tags: true,
      },
    });
    customers.push(...rows);
  }

  // Deduplicate by normalized E.164 phone so 1 phone is always in exactly 1 bucket.
  const seenPhones = new Set<string>();
  const uniqueCustomers: typeof customers = [];
  for (const c of customers) {
    const norm = normalizePhone(c.phone || "") || c.phone;
    if (norm && seenPhones.has(norm)) continue;
    if (norm) seenPhones.add(norm);
    uniqueCustomers.push(c);
  }

  const allIds = uniqueCustomers.map((c) => c.id);
  const gapCutoff = new Date(now.getTime() - gapHours * HOUR_MS);
  const skipCutoff = new Date(now.getTime() - SKIP_DAYS * DAY_MS);

  // Fetch Layer 1 touches, gap sends, and Meta 131049/130472 holdbacks in chunked reads.
  const touchTsMap = await loadTenantMarketingTouchTimestamps(clientId, allIds, now);
  const thisNumLatestGap = new Map<string, Date>();
  const otherNumLatestGap = new Map<string, Date>();
  const meta131049Map = new Map<string, Date>();
  const meta130472Set = new Set<string>();

  for (let i = 0; i < allIds.length; i += CHUNK_SIZE) {
    const slice = allIds.slice(i, i + CHUNK_SIZE);
    const [recentMarketing, heldRows] = await Promise.all([
      gapHours > 0
        ? db.message.findMany({
            where: {
              customerId: { in: slice },
              status: { in: ["SENT", "DELIVERED", "READ"] },
              sentAt: { gte: gapCutoff },
              template: { category: "MARKETING" },
            },
            select: { customerId: true, sentAt: true, senderId: true },
          })
        : [],
      db.message.findMany({
        where: {
          customerId: { in: slice },
          status: "FAILED",
          errorCode: { in: SKIP_CODES },
          failedAt: { gt: skipCutoff },
        },
        select: { customerId: true, errorCode: true, failedAt: true },
      }),
    ]);

    for (const m of recentMarketing) {
      if (!m.sentAt) continue;
      // Legacy senderId IS NULL counts conservatively as thisNumberCooldown!
      const isThisOrLegacy = !effSenderId || m.senderId === effSenderId || m.senderId === null;
      if (isThisOrLegacy) {
        const p = thisNumLatestGap.get(m.customerId);
        if (!p || m.sentAt > p) thisNumLatestGap.set(m.customerId, m.sentAt);
      } else {
        const p = otherNumLatestGap.get(m.customerId);
        if (!p || m.sentAt > p) otherNumLatestGap.set(m.customerId, m.sentAt);
      }
    }

    for (const h of heldRows) {
      if (h.errorCode === 130472) {
        meta130472Set.add(h.customerId);
      } else if (h.errorCode === 131049 && h.failedAt) {
        const p = meta131049Map.get(h.customerId);
        if (!p || h.failedAt > p) meta131049Map.set(h.customerId, h.failedAt);
      }
    }
  }

  // Classify every customer into EXACTLY ONE of the 7 disjoint buckets.
  const idsByBucket = {
    permanentlyExcluded: [] as string[],
    metaProtected: [] as string[],
    tenantFrequencyProtected: [] as string[],
    thisNumberCooldown: [] as string[],
    crossNumberRecent: [] as string[],
    recoveredUnreached: [] as string[],
    freshReady: [] as string[],
  };
  const excludedDetail = { optedOut: 0, unreachable: 0, invalidPhone: 0, archived: 0, consentUnverified: 0 };
  let held131049 = 0;
  let held130472 = 0;
  let dormantSegmentCount = 0;
  let frequencyCautionCount = 0;
  let earliestThisMs: number | null = null;
  let earliestCrossMs: number | null = null;
  let latestCrossMs: number | null = null;
  let earliestMetaRetryMs: number | null = null;

  for (const c of uniqueCustomers) {
    if (c.tags.includes(INACTIVE_TAG)) dormantSegmentCount++;

    // Priority 1: Permanently Excluded (compliance & record health — NEVER bypassed)
    const archivedOut = Boolean(c.chatArchivedAt && c.chatArchiveExcludeCampaigns);
    const invalidPhone = !normalizePhone(c.phone || "");
    const noConsent = !hasPositiveMarketingConsent(c);
    if (c.deletedAt || archivedOut || c.optedOut || c.unreachable || invalidPhone || noConsent) {
      idsByBucket.permanentlyExcluded.push(c.id);
      if (c.optedOut) excludedDetail.optedOut++;
      else if (c.unreachable) excludedDetail.unreachable++;
      else if (invalidPhone) excludedDetail.invalidPhone++;
      else if (c.deletedAt || archivedOut) excludedDetail.archived++;
      else excludedDetail.consentUnverified++;
      continue;
    }

    // Priority 2: Meta Frequency Protection (131049 / 130472 — ALWAYS global across all numbers)
    if (meta130472Set.has(c.id)) {
      idsByBucket.metaProtected.push(c.id);
      held130472++;
      continue;
    }
    const m131049 = meta131049Map.get(c.id);
    if (m131049) {
      idsByBucket.metaProtected.push(c.id);
      held131049++;
      const retryAt = m131049.getTime() + RETRY_AFTER_HOURS * HOUR_MS;
      if (earliestMetaRetryMs === null || retryAt < earliestMetaRetryMs) earliestMetaRetryMs = retryAt;
      continue;
    }

    // Priority 3: Layer 1 Tenant-Wide Rolling Frequency Governor (1/24h, 3/7d across ALL numbers)
    const freq = evaluateCustomerFrequency(touchTsMap.get(c.id) ?? [], now.getTime());
    if (freq.blocked) {
      idsByBucket.tenantFrequencyProtected.push(c.id);
      continue;
    }
    if (freq.tier === "caution") frequencyCautionCount++;

    // Priority 4: This-Number Cooldown (or legacy senderId=null)
    const thisSentAt = thisNumLatestGap.get(c.id);
    if (thisSentAt) {
      idsByBucket.thisNumberCooldown.push(c.id);
      const unlockMs = thisSentAt.getTime() + gapHours * HOUR_MS;
      if (earliestThisMs === null || unlockMs < earliestThisMs) earliestThisMs = unlockMs;
      continue;
    }

    // Priority 5: Cross-Number Recent (reached on another number within gapHours)
    const otherSentAt = otherNumLatestGap.get(c.id);
    if (otherSentAt || prevReachedIds.has(c.id)) {
      if (otherSentAt) {
        idsByBucket.crossNumberRecent.push(c.id);
        const unlockMs = otherSentAt.getTime() + gapHours * HOUR_MS;
        if (earliestCrossMs === null || unlockMs < earliestCrossMs) earliestCrossMs = unlockMs;
        if (latestCrossMs === null || unlockMs > latestCrossMs) latestCrossMs = unlockMs;
        continue;
      }
      // Reached in previous campaign but outside gapHours -> counts as crossNumberRecent only if within gapHours
    }

    // Priority 6: Reason-verified soft skip from previous campaign (never received it!)
    if (prevSoftSkippedIds.has(c.id)) {
      idsByBucket.recoveredUnreached.push(c.id);
      continue;
    }

    // Priority 7: Fresh Ready (from current selected audience)
    if (currentAudSet.has(c.id)) {
      idsByBucket.freshReady.push(c.id);
    }
  }

  const total =
    idsByBucket.permanentlyExcluded.length +
    idsByBucket.metaProtected.length +
    idsByBucket.tenantFrequencyProtected.length +
    idsByBucket.thisNumberCooldown.length +
    idsByBucket.crossNumberRecent.length +
    idsByBucket.recoveredUnreached.length +
    idsByBucket.freshReady.length;

  const baseUnlockDate = latestCrossMs
    ? new Date(Math.max(latestCrossMs, now.getTime() + HOUR_MS))
    : new Date(now.getTime() + Math.max(24, gapHours) * HOUR_MS);
  const recommendedPart2At = snapOutsideQuietHours(baseUnlockDate, client, "10:00").toISOString();

  const fingerprintPayload = JSON.stringify({
    v: RISK_POLICY_VERSION,
    clientId,
    sourceCampaignId: sourceCampaign.id,
    senderId: effSenderId,
    templateId: opts.templateId ?? "",
    audienceTag: opts.currentAudienceTag ?? "",
    scheduleKey: opts.scheduleKey ?? "",
    ids: [...idsByBucket.crossNumberRecent].sort(),
  });
  const audienceFingerprint = createHash("sha256").update(fingerprintPayload).digest("hex").slice(0, 32);

  return {
    ok: true,
    data: {
      counts: {
        total,
        permanentlyExcluded: idsByBucket.permanentlyExcluded.length,
        metaProtected: idsByBucket.metaProtected.length,
        tenantFrequencyProtected: idsByBucket.tenantFrequencyProtected.length,
        thisNumberCooldown: idsByBucket.thisNumberCooldown.length,
        crossNumberRecent: idsByBucket.crossNumberRecent.length,
        recoveredUnreached: idsByBucket.recoveredUnreached.length,
        freshReady: idsByBucket.freshReady.length,
        dormantSegmentCount,
        excludedDetail,
        metaDetail: {
          held131049,
          held130472,
          earliestRecommendedRetryAt: earliestMetaRetryMs !== null ? new Date(earliestMetaRetryMs).toISOString() : null,
        },
        frequencyCautionCount,
        sendableNow: idsByBucket.freshReady.length + idsByBucket.recoveredUnreached.length,
        part2Count: idsByBucket.crossNumberRecent.length,
      },
      idsByBucket,
      unlocks: {
        earliestThisNumberUnlockAt: earliestThisMs !== null ? new Date(earliestThisMs).toISOString() : null,
        earliestCrossNumberUnlockAt: earliestCrossMs !== null ? new Date(earliestCrossMs).toISOString() : null,
        recommendedPart2At,
        earliestMetaRetryAt: earliestMetaRetryMs !== null ? new Date(earliestMetaRetryMs).toISOString() : null,
      },
      sourceInfo: {
        id: sourceCampaign.id,
        name: sourceCampaign.name,
        senderId: prevSenderId,
        senderLabel: prevSenderLabel,
        lastRunAt: lastRun.startedAt.toISOString(),
        hoursAgo: Math.max(0, Math.round((now.getTime() - lastRun.startedAt.getTime()) / HOUR_MS)),
        isDifferentSender,
        originRootId,
      },
      effectiveSender: {
        id: effSenderId,
        label: effSender ? numberLabel(effSender) : "Default number",
        quality: effSender?.qualityRating ?? null,
        isHealthyForMarketing: effHealth.healthy,
        dailyCapLeft: capSnap.senderDailyCapLeft,
        portfolioLeft: capSnap.portfolioLeft,
        effectiveCap: capSnap.effectiveCap,
        isEstimatedPortfolioKey: capSnap.isEstimatedPortfolioKey,
      },
      marketingGapScope,
      gapHours,
      audienceFingerprint,
    },
  };
}

/**
 * Computes the complete 7-way split preview (never returns raw customer ID arrays to the browser!).
 */
export async function computeSevenWaySplitPreview(
  clientId: string,
  opts: {
    sourceCampaignId: string;
    strategy: PreviousCampaignStrategy;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
    now?: Date;
  },
): Promise<CombinedSplitPreview> {
  const res = await computeResolvedBuckets(clientId, opts);
  if (!res.ok) {
    return {
      ok: false,
      error: res.error,
      strategy: opts.strategy,
      marketingGapScope: "PORTFOLIO",
      gapHours: 72,
      sourceCampaign: { id: opts.sourceCampaignId, name: "", senderLabel: "", lastRunAt: "", hoursAgo: 0, isDifferentSender: false, originRootId: opts.sourceCampaignId },
      effectiveSender: { id: null, label: "", quality: null, isHealthyForMarketing: false, dailyCapLeft: null, portfolioLeft: null, effectiveCap: null, isEstimatedPortfolioKey: true },
      counts: {
        total: 0, permanentlyExcluded: 0, metaProtected: 0, tenantFrequencyProtected: 0, thisNumberCooldown: 0, crossNumberRecent: 0, recoveredUnreached: 0, freshReady: 0, dormantSegmentCount: 0,
        excludedDetail: { optedOut: 0, unreachable: 0, invalidPhone: 0, archived: 0, consentUnverified: 0 },
        metaDetail: { held131049: 0, held130472: 0, earliestRecommendedRetryAt: null },
        frequencyCautionCount: 0, sendableNow: 0, part2Count: 0,
      },
      strategyCounts: { freshAndUnreached: 0, combineAllEligible: 0, splitPart1: 0, splitPart2: 0, onlyUnreached: 0, excludePrevRecent: 0 },
      unlocks: { earliestThisNumberUnlockAt: null, earliestCrossNumberUnlockAt: null, recommendedPart2At: null, earliestMetaRetryAt: null },
      estimates: { costNowInr: 0, costPart2Inr: 0, ratePerDeliveredInr: RATES.marketing, gstRate: INDIA_GST_RATE, calculatedAt: new Date().toISOString() },
      requiresRiskAck: false,
      combineBlockedReason: null,
      audienceFingerprint: "",
      riskPolicyVersion: RISK_POLICY_VERSION,
    };
  }

  const d = res.data;
  const freshAndUnreached = d.counts.freshReady + d.counts.recoveredUnreached;
  const canCombineCross = d.marketingGapScope === "PER_NUMBER" && d.counts.crossNumberRecent > 0;
  const combineBlockedReason =
    d.marketingGapScope !== "PER_NUMBER"
      ? "Workspace uses PORTFOLIO cooldown across all numbers. Ask an Admin to enable PER_NUMBER before re-messaging recent recipients from another number."
      : null;
  const combineAllEligible = freshAndUnreached + (canCombineCross ? d.counts.crossNumberRecent : 0);
  const splitPart1 = freshAndUnreached;
  const splitPart2 = d.counts.crossNumberRecent;
  const onlyUnreached = d.counts.recoveredUnreached;
  const excludePrevRecent = d.counts.freshReady;

  let sendableNow = freshAndUnreached;
  let part2Count = 0;
  if (opts.strategy === "COMBINE_ALL_ELIGIBLE") {
    sendableNow = combineAllEligible;
  } else if (opts.strategy === "SPLIT_TWO_BATCHES") {
    sendableNow = splitPart1;
    part2Count = splitPart2;
  } else if (opts.strategy === "ONLY_UNREACHED") {
    sendableNow = onlyUnreached;
  } else if (opts.strategy === "EXCLUDE_PREV_RECENT") {
    sendableNow = excludePrevRecent;
  }

  const perMsg = RATES.marketing * (1 + INDIA_GST_RATE);
  const requiresRiskAck = opts.strategy === "COMBINE_ALL_ELIGIBLE" && canCombineCross;

  return {
    ok: true,
    strategy: opts.strategy,
    marketingGapScope: d.marketingGapScope,
    gapHours: d.gapHours,
    sourceCampaign: {
      id: d.sourceInfo.id,
      name: d.sourceInfo.name,
      senderLabel: d.sourceInfo.senderLabel,
      lastRunAt: d.sourceInfo.lastRunAt,
      hoursAgo: d.sourceInfo.hoursAgo,
      isDifferentSender: d.sourceInfo.isDifferentSender,
      originRootId: d.sourceInfo.originRootId,
    },
    effectiveSender: d.effectiveSender,
    counts: { ...d.counts, sendableNow, part2Count },
    strategyCounts: { freshAndUnreached, combineAllEligible, splitPart1, splitPart2, onlyUnreached, excludePrevRecent },
    unlocks: d.unlocks,
    estimates: {
      costNowInr: Math.round(sendableNow * perMsg),
      costPart2Inr: Math.round(part2Count * perMsg),
      ratePerDeliveredInr: RATES.marketing,
      gstRate: INDIA_GST_RATE,
      calculatedAt: (opts.now ?? new Date()).toISOString(),
    },
    requiresRiskAck,
    combineBlockedReason,
    audienceFingerprint: d.audienceFingerprint,
    riskPolicyVersion: RISK_POLICY_VERSION,
  };
}

/**
 * Resolves exact customer IDs server-side inside `saveCampaign()` (cap MAX_COHORT_IDS = 5000).
 * Enforces canonical root `originCampaignId` for split/recovery cohorts and `null` ONLY for
 * genuinely independent cross-number campaigns (still governed by Layer 1 frequency caps!).
 */
export async function resolveRecoveryPlanServerSide(
  clientId: string,
  opts: {
    sourceCampaignId: string;
    strategy: PreviousCampaignStrategy;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
    splitSecondRunAt?: string | null;
    now?: Date;
  },
): Promise<
  | {
      ok: true;
      primary: {
        audienceTag: string;
        includeIds: string[];
        excludeIds: string[];
        originCampaignId: string | null;
      };
      secondary: {
        audienceTag: string;
        includeIds: string[];
        excludeIds: string[];
        originCampaignId: string | null;
        runAt: Date;
        sendTime: string;
      } | null;
      crossNumberRecentCount: number;
      frequencyWarningCount: number;
      portfolioCapacitySnapshot: number | null;
      audienceFingerprint: string;
      sourceCampaignName: string;
      marketingGapScope: "PORTFOLIO" | "PER_NUMBER";
    }
  | { ok: false; error: string }
> {
  const res = await computeResolvedBuckets(clientId, opts);
  if (!res.ok) return res;
  const d = res.data;

  if (opts.strategy === "COMBINE_ALL_ELIGIBLE" && d.marketingGapScope !== "PER_NUMBER") {
    return {
      ok: false,
      error: "Combining recent cross-number recipients requires PER_NUMBER marketing gap scope.",
    };
  }

  let primaryIds: string[];
  let secondaryIds: string[] = [];
  let primaryOrigin: string | null = d.sourceInfo.originRootId;

  if (opts.strategy === "FRESH_AND_UNREACHED") {
    primaryIds = [...new Set([...d.idsByBucket.freshReady, ...d.idsByBucket.recoveredUnreached])];
    primaryOrigin = d.sourceInfo.originRootId;
  } else if (opts.strategy === "ONLY_UNREACHED") {
    primaryIds = [...d.idsByBucket.recoveredUnreached];
    primaryOrigin = d.sourceInfo.originRootId;
  } else if (opts.strategy === "EXCLUDE_PREV_RECENT") {
    primaryIds = [...d.idsByBucket.freshReady];
    primaryOrigin = d.sourceInfo.originRootId;
  } else if (opts.strategy === "COMBINE_ALL_ELIGIBLE") {
    primaryIds = [
      ...new Set([
        ...d.idsByBucket.freshReady,
        ...d.idsByBucket.recoveredUnreached,
        ...d.idsByBucket.crossNumberRecent,
      ]),
    ];
    // Independent follow-up campaign when merchant explicitly opts into cross-number reach;
    // Layer 1 rolling 24h/7d frequency governor strictly governs exposure.
    primaryOrigin = null;
  } else {
    // SPLIT_TWO_BATCHES
    primaryIds = [...new Set([...d.idsByBucket.freshReady, ...d.idsByBucket.recoveredUnreached])];
    secondaryIds = [...d.idsByBucket.crossNumberRecent];
    primaryOrigin = d.sourceInfo.originRootId;
  }

  if (primaryIds.length > MAX_COHORT_IDS || secondaryIds.length > MAX_COHORT_IDS) {
    return {
      ok: false,
      error: `Cohort exceeds the safe single-campaign limit (${MAX_COHORT_IDS.toLocaleString("en-IN")} contacts). Narrow your audience tag or split into smaller campaigns.`,
    };
  }

  let secondary: {
    audienceTag: string;
    includeIds: string[];
    excludeIds: string[];
    originCampaignId: string | null;
    runAt: Date;
    sendTime: string;
  } | null = null;

  if (opts.strategy === "SPLIT_TWO_BATCHES" && secondaryIds.length > 0) {
    const client = await db.client.findUnique({
      where: { id: clientId },
      select: { quietFrom: true, quietTo: true },
    });
    const parsed = opts.splitSecondRunAt ? new Date(opts.splitSecondRunAt) : null;
    const rawDate =
      parsed && !isNaN(parsed.getTime()) && parsed > new Date()
        ? parsed
        : d.unlocks.recommendedPart2At
          ? new Date(d.unlocks.recommendedPart2At)
          : new Date(Date.now() + Math.max(24, d.gapHours) * HOUR_MS);
    const runAt = snapOutsideQuietHours(rawDate, client ?? { quietFrom: "21:00", quietTo: "09:00" }, "10:00");
    const sendTime = formatInTimeZone(runAt, APP_TZ, "HH:mm");
    secondary = {
      audienceTag: "cohort:frozen",
      includeIds: secondaryIds,
      excludeIds: [],
      // Part 2 targets previously reached N1 contacts after unlock -> must not be deduped against P100!
      originCampaignId: null,
      runAt,
      sendTime,
    };
  }

  return {
    ok: true,
    primary: {
      audienceTag: "cohort:frozen",
      includeIds: primaryIds,
      excludeIds: [],
      originCampaignId: primaryOrigin,
    },
    secondary,
    crossNumberRecentCount: opts.strategy === "COMBINE_ALL_ELIGIBLE" ? d.counts.crossNumberRecent : 0,
    frequencyWarningCount: d.counts.frequencyCautionCount,
    portfolioCapacitySnapshot: d.effectiveSender.portfolioLeft,
    audienceFingerprint: d.audienceFingerprint,
    sourceCampaignName: d.sourceInfo.name,
    marketingGapScope: d.marketingGapScope,
  };
}

/**
 * Ranks all connected senders for a tenant by affinity & health (never by "lowest overlap" rotation!).
 */
export async function rankSendersByAffinity(
  clientId: string,
  opts: { templateId?: string | null; audienceCustomerIds?: string[]; now?: Date } = {},
): Promise<SenderAffinityCandidate[]> {
  const now = opts.now ?? new Date();
  const [numbers, template, capPortfolio] = await Promise.all([
    clientNumbers(clientId),
    opts.templateId
      ? db.template.findUnique({
          where: { id: opts.templateId, clientId },
          select: { businessAccountId: true, status: true, category: true },
        })
      : null,
    getConservativePortfolioCapacity(clientId, null, now),
  ]);
  if (!numbers.length) return [];

  const approvedMarketingWabas = new Set(
    (
      await db.template.findMany({
        where: { clientId, category: "MARKETING", status: "APPROVED" },
        select: { businessAccountId: true },
      })
    )
      .map((t) => t.businessAccountId)
      .filter((x): x is string => Boolean(x)),
  );

  // Per-number 24h usage for dailyCap calculations.
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const perNumRows = await db.message.groupBy({
    by: ["senderId"],
    where: {
      senderId: { in: numbers.map((n) => n.id) },
      sentAt: { gte: dayAgo },
      status: { in: ["SENT", "DELIVERED", "READ"] },
    },
    _count: true,
  });
  const usedBySender = new Map(perNumRows.map((r) => [r.senderId ?? "", r._count]));

  // Established conversation count: which sender replied/messaged most with this audience historically.
  const preferredBySender = new Map<string, number>();
  if (opts.audienceCustomerIds?.length) {
    const sampleIds = opts.audienceCustomerIds.slice(0, 1000);
    const replySenders = await db.reply.groupBy({
      by: ["senderId"],
      where: { customerId: { in: sampleIds }, senderId: { not: null } },
      _count: true,
    });
    for (const r of replySenders) {
      if (r.senderId) preferredBySender.set(r.senderId, r._count);
    }
  }

  return rankSendersByAffinityPure(
    numbers.map((n) => {
      const h = isHealthyMarketingSender(n);
      const senderDailyCapLeft = n.dailyCap != null ? Math.max(0, n.dailyCap - (usedBySender.get(n.id) ?? 0)) : null;
      return {
        id: n.id,
        label: numberLabel(n),
        businessAccountId: n.businessAccountId,
        qualityRating: n.qualityRating,
        statusCheckedAt: n.statusCheckedAt?.toISOString() ?? null,
        isHealthyForMarketing: h.healthy,
        isStaleHealth: h.stale,
        sameWabaAsTemplate: Boolean(template?.businessAccountId && template.businessAccountId === n.businessAccountId),
        hasApprovedMarketingTemplate: approvedMarketingWabas.has(n.businessAccountId),
        preferredCount: preferredBySender.get(n.id) ?? 0,
        senderDailyCapLeft,
        portfolioLeft: capPortfolio.portfolioLeft,
      };
    }),
  );
}

/**
 * Resolves exact customer IDs currently in Thabaal marketing cooldown for a parent campaign's audience.
 * Fixes the legacy `SPLIT_CHILD_DRAFT` bug where `data.includeIds` (often `[]`) was blindly copied.
 */
export async function resolveCooldownCustomerIds(
  clientId: string,
  opts: {
    audienceTag: string | null;
    includeIds: string[];
    excludeIds: string[];
    segments: string[];
    senderId: string | null;
    now?: Date;
  },
): Promise<{ ids: string[]; latestUnlockAt: Date | null }> {
  const now = opts.now ?? new Date();
  const [client, senderRes] = await Promise.all([
    db.client.findUnique({ where: { id: clientId }, select: { marketingGapHours: true, marketingGapScope: true } }),
    resolveEffectiveSender(clientId, opts.senderId || null),
  ]);
  const gapHours = Math.max(0, Math.round(client?.marketingGapHours ?? 72));
  if (gapHours <= 0) return { ids: [], latestUnlockAt: null };
  const scope = normalizeMarketingGapScope(client?.marketingGapScope);
  const effectiveSenderId = senderRes.status === "resolved" ? senderRes.number.id : null;
  const audWhere = await campaignAudienceWhere(
    clientId,
    opts.audienceTag?.trim() || null,
    { includeIds: opts.includeIds, excludeIds: opts.excludeIds, segments: opts.segments },
    { requirePositiveConsent: true },
  );
  const candidates = (
    await db.customer.findMany({
      where: withCampaignEligibleCustomer(audWhere),
      select: { id: true },
    })
  ).map((c) => c.id);
  if (!candidates.length) return { ids: [], latestUnlockAt: null };

  const cutoff = new Date(now.getTime() - gapHours * HOUR_MS);
  const latestMap = new Map<string, Date>();
  for (let i = 0; i < candidates.length; i += CHUNK_SIZE) {
    const slice = candidates.slice(i, i + CHUNK_SIZE);
    const msgs = await db.message.findMany({
      where: {
        customerId: { in: slice },
        status: { in: ["SENT", "DELIVERED", "READ"] },
        sentAt: { gte: cutoff },
        template: { category: "MARKETING" },
        ...(scope === "PER_NUMBER" && effectiveSenderId
          ? { OR: [{ senderId: effectiveSenderId }, { senderId: null }] }
          : {}),
      },
      select: { customerId: true, sentAt: true },
    });
    for (const m of msgs) {
      if (!m.sentAt) continue;
      const p = latestMap.get(m.customerId);
      if (!p || m.sentAt > p) latestMap.set(m.customerId, m.sentAt);
    }
  }
  const ids = [...latestMap.keys()].slice(0, MAX_COHORT_IDS);
  let latestMs: number | null = null;
  for (const dt of latestMap.values()) {
    const unlock = dt.getTime() + gapHours * HOUR_MS;
    if (latestMs === null || unlock > latestMs) latestMs = unlock;
  }
  return { ids, latestUnlockAt: latestMs !== null ? new Date(latestMs) : null };
}

/**
 * Compact actionable opportunities for the `/dashboard/campaigns` Opportunity Strip.
 * Returns [] when there is nothing genuinely actionable (zero noise!).
 */
export async function getMultiNumberOpportunities(clientId: string): Promise<MultiNumberOpportunityItem[]> {
  const [suggestions, senders] = await Promise.all([
    getRecentCampaignSuggestions(clientId, { lookbackDays: 7 }),
    rankSendersByAffinity(clientId),
  ]);
  const healthyAltFor = (excludeSenderId: string | null) =>
    senders.find((s) => s.isHealthyForMarketing && s.id !== excludeSenderId) ?? null;

  const items: MultiNumberOpportunityItem[] = [];
  for (const s of suggestions) {
    const recoverable = s.counts.heldByGap + s.counts.heldBySoftRule;
    if (recoverable > 0) {
      const alt = healthyAltFor(s.senderId);
      items.push({
        id: `rec:${s.campaignId}`,
        kind: "recover_skipped",
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: recoverable,
        senderLabel: s.senderLabel,
        suggestedSenderId: alt?.id ?? null,
        suggestedSenderLabel: alt?.label ?? null,
        href: `/dashboard/campaigns/new?fromCampaign=${encodeURIComponent(s.campaignId)}&bucket=HELD_GAP${alt ? `&sender=${encodeURIComponent(alt.id)}` : ""}`,
        countdownIso: null,
      });
    }
    if (s.retryReady131049Count > 0) {
      items.push({
        id: `r131:${s.campaignId}`,
        kind: "retry_131049",
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: s.retryReady131049Count,
        senderLabel: s.senderLabel,
        suggestedSenderId: s.senderId,
        suggestedSenderLabel: s.senderLabel,
        href: `/dashboard/campaigns/${encodeURIComponent(s.campaignId)}#failure-held`,
        countdownIso: s.earliestRetry131049At,
      });
    } else if (s.counts.meta131049 > 0 && s.earliestRetry131049At) {
      items.push({
        id: `w131:${s.campaignId}`,
        kind: "retry_131049",
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: s.counts.meta131049,
        senderLabel: s.senderLabel,
        suggestedSenderId: s.senderId,
        suggestedSenderLabel: s.senderLabel,
        href: `/dashboard/campaigns/${encodeURIComponent(s.campaignId)}`,
        countdownIso: s.earliestRetry131049At,
      });
    }
    if (items.length >= 4) break;
  }
  return items;
}
