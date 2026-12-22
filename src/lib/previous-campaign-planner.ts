import "server-only";
import { createHmac } from "node:crypto";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { db } from "./db";
import type { DbClient } from "./meta-payment";
import { campaignAudienceRawWhere, campaignAudienceWhere } from "./audiences";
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
  classifyCanonicalRecipients,
  classifySkipErrorForRecovery,
  rankSendersByAffinityPure,
  type CampaignOverlapItem,
  type CombinedSplitPreview,
  type DirectCampaignImpactPreview,
  type DraftDriftReport,
  type ImpactTier,
  type MultiNumberOpportunityItem,
  type OpportunityStatus,
  type PreviousCampaignStrategy,
  type RecentCampaignSuggestion,
  type SenderAffinityCandidate,
  type SevenWayCounts,
  type SuggestionState,
  type UnlockWave,
} from "./previous-campaign-planner-shared";
import {
  areTemplatesStrictParityMatch,
  compareTemplateOfferRepetition,
  computeTemplateFingerprints,
} from "./template-fingerprints";
import { computeNextRun } from "./schedule";

export * from "./previous-campaign-planner-shared";

/** Dedicated server-side cohort cap (separate from manual UI search-picker MAX_HAND_PICKED=500). */
export const MAX_COHORT_IDS = 5000;
const CHUNK_SIZE = 2000;
const STALE_HEALTH_MS = 24 * HOUR_MS;
const FINGERPRINT_KEY_VERSION = "v1";

function hmacFingerprint(payload: unknown): string {
  const secret = process.env.AUTH_SECRET || process.env.DATA_ENC_KEY || "thabaal-fp-v1-fallback";
  const digest = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex").slice(0, 32);
  return `${FINGERPRINT_KEY_VERSION}:${digest}`;
}

function isHealthyMarketingSender(
  n: {
    qualityRating: string | null;
    statusCheckedAt: Date | null;
  } | null | undefined,
  nowMs = Date.now(),
): { healthy: boolean; stale: boolean } {
  if (!n) return { healthy: false, stale: true };
  const stale = Boolean(n.statusCheckedAt && nowMs - n.statusCheckedAt.getTime() > STALE_HEALTH_MS);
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
      AND m."sentAt" <= ${now}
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
 * Fetches recent marketing campaigns with exact run-scoped counts, exact `gapHours` auto-expiry
 * (`ACTIVE_COOLDOWN` vs `RETRY_131049_ONLY` vs `EXPIRED`), root-family deduplication, existing
 * child recovery lifecycle (`OPEN | DRAFTED | SCHEDULED | RESOLVED`), and overlap with current audience.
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
    /** When true (Surface 3 `/campaigns/new`), return ONLY campaigns whose active cooldown has NOT expired. */
    forNewCampaignCard?: boolean;
    /** When true (Surface 2 `[id]/page.tsx`), return historical rows even after cooldown/retry expiry. */
    includeExpired?: boolean;
    /** Restrict to one specific campaign ID (fast path for Surface 2). */
    onlyCampaignId?: string | null;
    now?: Date;
  } = {},
): Promise<RecentCampaignSuggestion[]> {
  const now = opts.now ?? new Date();
  const lookbackDays = Math.min(30, Math.max(1, opts.lookbackDays ?? 7));
  const since = new Date(now.getTime() - lookbackDays * DAY_MS);

  const [clientRow, numbers, senderRes, runs, familyCandidates] = await Promise.all([
    db.client.findUnique({ where: { id: clientId }, select: { marketingGapHours: true } }),
    clientNumbers(clientId),
    resolveEffectiveSender(clientId, opts.currentSenderId || null),
    db.campaignRun.findMany({
      where: {
        startedAt: { gte: since, lte: now },
        campaign: {
          clientId,
          template: { category: "MARKETING" },
          ...(opts.excludeCampaignId ? { id: { not: opts.excludeCampaignId } } : {}),
          ...(opts.onlyCampaignId ? { id: opts.onlyCampaignId } : {}),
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
      take: 30,
    }),
    db.campaign.findMany({
      where: { clientId, originCampaignId: { not: null } },
      select: {
        id: true,
        name: true,
        originCampaignId: true,
        active: true,
        nextRunAt: true,
        _count: { select: { runs: true } },
        runs: { orderBy: { startedAt: "desc" }, take: 1, select: { status: true, startedAt: true } },
      },
    }),
  ]);

  if (!runs.length) return [];

  const gapHours = Math.max(0, Math.round(clientRow?.marketingGapHours ?? 72));

  // Keep only the latest run per campaignId (then deduplicate by canonical originRootId below).
  const latestByCampaign = new Map<string, (typeof runs)[number]>();
  for (const r of runs) {
    if (!latestByCampaign.has(r.campaignId)) latestByCampaign.set(r.campaignId, r);
    if (latestByCampaign.size >= 10) break;
  }

  const chosenRuns = [...latestByCampaign.values()];
  const numberById = new Map(numbers.map((n) => [n.id, n]));
  const numberIndexById = new Map(numbers.map((n, i) => [n.id, i]));
  const currentEffectiveSenderId = senderRes.status === "resolved" ? senderRes.number.id : null;

  // Current audience IDs for overlap display (strictly matches Tags / Multi-Tag ANY|ALL / Saved Audience / Everyone).
  const currentAudWhere = await campaignAudienceRawWhere(
    clientId,
    opts.currentAudienceTag?.trim() || null,
    { includeIds: opts.includeIds, excludeIds: opts.excludeIds, segments: opts.segments },
  );
  const currentAudienceIds = new Set(
    (await db.customer.findMany({ where: currentAudWhere, select: { id: true } })).map((c) => c.id),
  );

  // Resolve canonical root IDs for child recovery lookup
  const childByRoot = new Map<
    string,
    Array<(typeof familyCandidates)[number]>
  >();
  for (const fc of familyCandidates) {
    const rootId = await resolveCanonicalRootCampaignId(clientId, fc.id);
    const list = childByRoot.get(rootId) ?? [];
    list.push(fc);
    childByRoot.set(rootId, list);
  }

  const suggestions: RecentCampaignSuggestion[] = [];
  const seenRootIds = new Set<string>();

  for (const r of chosenRuns) {
    const originRootId = await resolveCanonicalRootCampaignId(clientId, r.campaignId);
    // Deduplicate cascading multi-campaign families by canonical root (fixes T9 double-suggestion!)
    if (!opts.onlyCampaignId && seenRootIds.has(originRootId)) continue;

    const msgs = await db.message.findMany({
      where: { runId: r.id },
      select: { customerId: true, status: true, error: true, errorCode: true, failedAt: true, sentAt: true },
    });
    if (!msgs.length) continue;

    // One authoritative outcome per customer inside this run + authoritative latest qualifying sentAt.
    const perCustomer = new Map<
      string,
      { status: string; error: string | null; errorCode: number | null; failedAt: Date | null; sentAt: Date | null }
    >();
    let latestQualifyingSentMs: number | null = null;
    for (const m of msgs) {
      if ((m.status === "SENT" || m.status === "DELIVERED" || m.status === "READ") && m.sentAt) {
        const ms = m.sentAt.getTime();
        if (latestQualifyingSentMs === null || ms > latestQualifyingSentMs) latestQualifyingSentMs = ms;
      }
      const prev = perCustomer.get(m.customerId);
      const rank = (s: string) =>
        s === "READ" ? 6 : s === "DELIVERED" ? 5 : s === "SENT" ? 4 : s === "FAILED" ? 3 : s === "SKIPPED" ? 2 : 1;
      if (!prev || rank(m.status) > rank(prev.status)) {
        perCustomer.set(m.customerId, m);
      }
    }

    const custIds = [...perCustomer.keys()];
    const custRows = new Map<
      string,
      {
        optedOut: boolean;
        unreachable: boolean;
        deletedAt: Date | null;
        chatArchivedAt: Date | null;
        chatArchiveExcludeCampaigns: boolean;
        optInAt: Date | null;
        optInSource: string | null;
      }
    >();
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
    let otherFailed = 0;
    let permanentlyBlocked = 0;
    let nonRecoverableSkipped = 0;
    let retryReady131049Count = 0;
    let earliestRetryMs: number | null = null;
    let hasUnexpired131049 = false;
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
            hasUnexpired131049 = true;
            if (retryAtMs <= now.getTime()) retryReady131049Count++;
            if (earliestRetryMs === null || retryAtMs < earliestRetryMs) earliestRetryMs = retryAtMs;
          }
        }
      } else if (m.status === "FAILED" && m.errorCode === 130472) {
        meta130472++;
      } else if (m.status === "FAILED") {
        if (hardBlocked) permanentlyBlocked++;
        else otherFailed++;
      } else if (hardBlocked) {
        permanentlyBlocked++;
      } else if (m.status === "SKIPPED") {
        const kind = classifySkipErrorForRecovery(m.error);
        if (kind === "HELD_GAP") heldByGap++;
        else if (kind === "HELD_SOFT") heldBySoftRule++;
        else nonRecoverableSkipped++;
      }
    }

    // Exact cooldown boundary based on actual qualifying send time (fallback to run.startedAt if 0 sent):
    // cooldownActive = (now - refSendTime) < gapHours
    const refSendMs = latestQualifyingSentMs ?? r.startedAt.getTime();
    const ageMs = Math.max(0, now.getTime() - refSendMs);
    const isCooldownActive = gapHours > 0 && ageMs < gapHours * HOUR_MS;
    const gapExpiresAt = gapHours > 0 ? new Date(refSendMs + gapHours * HOUR_MS).toISOString() : null;

    let suggestionState: SuggestionState;
    if (isCooldownActive) {
      suggestionState = "ACTIVE_COOLDOWN";
    } else if (hasUnexpired131049) {
      suggestionState = "RETRY_131049_ONLY";
    } else {
      suggestionState = "EXPIRED";
    }

    if (!opts.includeExpired && suggestionState === "EXPIRED") continue;
    if (opts.forNewCampaignCard && suggestionState !== "ACTIVE_COOLDOWN") continue;

    // Determine existing child/recovery lifecycle for this root family
    const siblings = (childByRoot.get(originRootId) ?? []).filter((fc) => fc.id !== r.campaignId);
    const scheduledChild = siblings.find((fc) => fc.active && fc.nextRunAt);
    const draftChild = siblings.find((fc) => !fc.active && fc._count.runs === 0);
    const completedChild = siblings.find((fc) => fc._count.runs > 0 && fc.runs[0]?.status === "COMPLETED");

    let existingRecoveryStatus: OpportunityStatus = "OPEN";
    let existingRecoveryDraftId: string | null = null;
    let existingRecoveryCampaignName: string | null = null;
    let existingRecoveryScheduledAt: string | null = null;

    if (scheduledChild) {
      existingRecoveryStatus = "SCHEDULED";
      existingRecoveryDraftId = scheduledChild.id;
      existingRecoveryCampaignName = scheduledChild.name;
      existingRecoveryScheduledAt = scheduledChild.nextRunAt?.toISOString() ?? null;
    } else if (draftChild) {
      existingRecoveryStatus = "DRAFTED";
      existingRecoveryDraftId = draftChild.id;
      existingRecoveryCampaignName = draftChild.name;
    } else if (completedChild || !isCooldownActive) {
      existingRecoveryStatus = isCooldownActive ? "RESOLVED" : "OPEN";
    }

    const effSenderId = r.effectiveSenderId ?? r.campaign.senderId ?? null;
    const senderObj = effSenderId ? numberById.get(effSenderId) : null;
    const senderLabel = senderObj ? numberLabel(senderObj, effSenderId ? numberIndexById.get(effSenderId) : undefined) : effSenderId ? `Number ${effSenderId.slice(-4)}` : "Main Number";
    const isDifferentSender = Boolean(currentEffectiveSenderId && effSenderId && currentEffectiveSenderId !== effSenderId);
    const hoursAgo = Math.max(0, Math.floor(ageMs / HOUR_MS));
    const daysAgo = Math.floor(ageMs / DAY_MS);

    seenRootIds.add(originRootId);
    suggestions.push({
      campaignId: r.campaignId,
      campaignName: r.campaign.name,
      originRootId,
      templateName: r.campaign.template.name,
      lastRunId: r.id,
      lastRunAt: new Date(refSendMs).toISOString(),
      daysAgo,
      hoursAgo,
      gapHours,
      gapExpiresAt,
      suggestionState,
      senderId: effSenderId,
      senderLabel,
      isDifferentSender,
      totalInRun: perCustomer.size,
      counts: {
        reachedOnPrev,
        heldByGap: isCooldownActive ? heldByGap : 0,
        heldBySoftRule: isCooldownActive ? heldBySoftRule : 0,
        meta131049,
        meta130472,
        otherFailed,
        permanentlyBlocked,
        nonRecoverableSkipped,
      },
      retryReady131049Count,
      earliestRetry131049At: earliestRetryMs !== null ? new Date(earliestRetryMs).toISOString() : null,
      overlapWithCurrentAudience,
      existingRecoveryDraftId,
      existingRecoveryCampaignName,
      existingRecoveryScheduledAt,
      existingRecoveryStatus,
    });

    if (suggestions.length >= 5) break;
  }

  // Prioritize active cooldown different-sender campaigns with recoverable contacts, then most recent.
  return suggestions.sort((a, b) => {
    const aScore =
      (a.suggestionState === "ACTIVE_COOLDOWN" ? 20 : 0) +
      (a.isDifferentSender ? 10 : 0) +
      (a.counts.heldByGap + a.counts.heldBySoftRule > 0 ? 5 : 0);
    const bScore =
      (b.suggestionState === "ACTIVE_COOLDOWN" ? 20 : 0) +
      (b.isDifferentSender ? 10 : 0) +
      (b.counts.heldByGap + b.counts.heldBySoftRule > 0 ? 5 : 0);
    return bScore - aScore || Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt);
  });
}

type ResolvedBuckets = {
  counts: SevenWayCounts;
  idsByBucket: {
    freshReady: string[];
    recoveredUnreached: string[];
    /** Reason-verified soft skips from the source campaign itself (for explicit ONLY_UNREACHED recovery). */
    sourceOnlyUnreached: string[];
    crossNumberRecent: string[];
    thisNumberCooldown: string[];
    metaProtected: string[];
    permanentlyExcluded: string[];
    tenantFrequencyProtected: string[];
  };
  unlocks: {
    earliestThisNumberUnlockAt: string | null;
    earliestCrossNumberUnlockAt: string | null;
    earliestFreqUnlockAt: string | null;
    recommendedPart2At: string | null;
    earliestMetaRetryAt: string | null;
  };
  unlockWaves: UnlockWave[];
  suggestionState: SuggestionState;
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

function groupUnlockWaves(
  entries: Array<{ ms: number; reason: UnlockWave["reason"] }>,
  quietRules: { quietFrom: string | null; quietTo: string | null },
  nowMs: number,
): UnlockWave[] {
  if (!entries.length) return [];
  const grouped = new Map<string, { unlockAt: string; count: number; reason: UnlockWave["reason"]; sortMs: number }>();
  for (const e of entries) {
    const snapped = snapOutsideQuietHours(new Date(Math.max(e.ms, nowMs + 60_000)), quietRules, "10:00");
    // Bucket to nearest 30 minutes so small batch jitter groups into a single clean wave
    const bucketMs = Math.ceil(snapped.getTime() / (30 * 60_000)) * (30 * 60_000);
    const iso = new Date(bucketMs).toISOString();
    const key = `${e.reason}:${iso}`;
    const prev = grouped.get(key);
    if (prev) prev.count++;
    else grouped.set(key, { unlockAt: iso, count: 1, reason: e.reason, sortMs: bucketMs });
  }
  return [...grouped.values()]
    .sort((a, b) => a.sortMs - b.sortMs)
    .slice(0, 6)
    .map(({ unlockAt, count, reason }) => ({ unlockAt, count, reason }));
}

const OFFER_REPEAT_WINDOW_DAYS = 14;

/**
 * Counts how many candidate customers already received a marketing template matching the same
 * `templateDefinitionHash` (cross-WABA clone/rename) OR `offerFingerprint` (same commercial offer)
 * across ANY number/WABA of this tenant in the last 14 days.
 */
export async function countSameOfferRepeatRecipients(
  clientId: string,
  templateId: string | null | undefined,
  customerIds: readonly string[],
  now = new Date(),
): Promise<{
  count: number;
  signal: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT";
  templateDefinitionHash: string;
  offerFingerprint: string;
}> {
  if (!templateId || !customerIds.length) {
    return { count: 0, signal: "DISTINCT", templateDefinitionHash: "", offerFingerprint: "" };
  }
  const currentTpl = await db.template.findFirst({
    where: { id: templateId, clientId },
    select: {
      id: true,
      category: true,
      language: true,
      headerType: true,
      headerText: true,
      headerMediaUrl: true,
      body: true,
      footer: true,
      buttons: true,
      variables: true,
    },
  });
  if (!currentTpl || currentTpl.category !== "MARKETING") {
    return { count: 0, signal: "DISTINCT", templateDefinitionHash: "", offerFingerprint: "" };
  }

  const currentFp = computeTemplateFingerprints(currentTpl);
  const allClientTemplates = await db.template.findMany({
    where: { clientId, category: "MARKETING" },
    select: {
      id: true,
      category: true,
      language: true,
      headerType: true,
      headerText: true,
      headerMediaUrl: true,
      body: true,
      footer: true,
      buttons: true,
      variables: true,
    },
  });

  const signalByTplId = new Map<string, "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER">();
  const signalRank = (s: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT") =>
    s === "EXACT_REPEAT" ? 3 : s === "SAME_OFFER_VARIANT" ? 2 : s === "CREATIVE_SIMILAR_DIFF_OFFER" ? 1 : 0;

  for (const t of allClientTemplates) {
    const cmp = compareTemplateOfferRepetition(currentTpl, t);
    if (
      cmp.signal === "EXACT_REPEAT" ||
      cmp.signal === "SAME_OFFER_VARIANT" ||
      cmp.signal === "CREATIVE_SIMILAR_DIFF_OFFER"
    ) {
      signalByTplId.set(t.id, cmp.signal);
    }
  }

  if (!signalByTplId.size) {
    return {
      count: 0,
      signal: "DISTINCT",
      templateDefinitionHash: currentFp.templateDefinitionHash,
      offerFingerprint: currentFp.offerFingerprint,
    };
  }

  const since = new Date(now.getTime() - OFFER_REPEAT_WINDOW_DAYS * DAY_MS);
  const matchedCustomerIds = new Set<string>();
  let strongestSignal: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT" = "DISTINCT";
  const tplIdList = [...signalByTplId.keys()];
  for (let i = 0; i < customerIds.length; i += CHUNK_SIZE) {
    const slice = customerIds.slice(i, i + CHUNK_SIZE);
    const rows = await db.message.findMany({
      where: {
        customerId: { in: slice },
        templateId: { in: tplIdList },
        status: { in: ["SENT", "DELIVERED", "READ"] },
        sentAt: { gt: since, lte: now },
      },
      select: { customerId: true, templateId: true },
      distinct: ["customerId", "templateId"],
    });
    for (const r of rows) {
      if (!r.templateId) continue;
      const sig = signalByTplId.get(r.templateId);
      if (!sig) continue;
      if (signalRank(sig) > signalRank(strongestSignal)) strongestSignal = sig;
      if (sig === "EXACT_REPEAT" || sig === "SAME_OFFER_VARIANT") {
        matchedCustomerIds.add(r.customerId);
      }
    }
  }

  return {
    count: matchedCustomerIds.size,
    signal: strongestSignal,
    templateDefinitionHash: currentFp.templateDefinitionHash,
    offerFingerprint: currentFp.offerFingerprint,
  };
}

/**
 * Layer A + B read-time live cross-campaign ripple projection:
 * Checks OTHER active/scheduled ONCE & WEEKLY marketing campaigns of this tenant in the next 7 days
 * (Drafts NEVER reserve recipients!).
 */
export async function computeCrossCampaignOverlapPreview(
  clientId: string,
  candidateIds: readonly string[],
  excludeCampaignId?: string | null,
  now = new Date(),
): Promise<CampaignOverlapItem[]> {
  if (!candidateIds.length) return [];
  const candidateSet = new Set(candidateIds);
  const horizonEnd = new Date(now.getTime() + 7 * DAY_MS);

  const competing = await db.campaign.findMany({
    where: {
      clientId,
      active: true,
      template: { category: "MARKETING" },
      ...(excludeCampaignId ? { id: { not: excludeCampaignId } } : {}),
    },
    select: {
      id: true,
      name: true,
      scheduleType: true,
      daysOfWeek: true,
      sendTime: true,
      runAt: true,
      timezone: true,
      nextRunAt: true,
      audienceTag: true,
      includeIds: true,
      excludeIds: true,
      segments: true,
      runs: {
        where: { status: { in: ["RUNNING", "WAITING_LIMIT", "WAITING_QUIET"] } },
        take: 1,
        select: { id: true, status: true },
      },
    },
    orderBy: [{ nextRunAt: "asc" }],
    take: 12,
  });

  if (!competing.length) return [];

  const overlaps: CampaignOverlapItem[] = [];
  for (const camp of competing) {
    const isRunning = camp.runs.length > 0;
    const nextAt = camp.nextRunAt && camp.nextRunAt > now ? camp.nextRunAt : computeNextRun(camp, now);
    if (!isRunning && (!nextAt || nextAt > horizonEnd)) continue;

    const where = await campaignAudienceWhere(
      clientId,
      camp.audienceTag?.trim() || null,
      { includeIds: camp.includeIds, excludeIds: camp.excludeIds, segments: camp.segments },
      { requirePositiveConsent: true },
    );
    const campRows = await db.customer.findMany({ where, select: { id: true } });
    const totalEligible = campRows.length;
    if (!totalEligible) continue;

    let overlapCount = 0;
    for (const r of campRows) {
      if (candidateSet.has(r.id)) overlapCount++;
    }
    if (overlapCount > 0) {
      overlaps.push({
        campaignId: camp.id,
        campaignName: camp.name,
        scheduleType: camp.scheduleType,
        nextRunAt: nextAt ? nextAt.toISOString() : null,
        totalEligible,
        overlapCount,
        projectedAfter: Math.max(0, totalEligible - overlapCount),
        status: isRunning ? "RUNNING" : "SCHEDULED",
      });
    }
  }
  return overlaps.sort((a, b) => b.overlapCount - a.overlapCount);
}

function classifyImpactTier(opts: {
  crossNumberSendCount: number;
  sameTemplateRepeatCount: number;
  maxOverlapCount: number;
  deferredCount: number;
  sameTemplateSignal: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT";
}): { tier: ImpactTier; reasons: string[] } {
  const reasons: string[] = [];
  let level3 = false;
  let level2 = false;

  if (opts.crossNumberSendCount > 0) {
    level3 = true;
    reasons.push(`Cross-number marketing send to ${opts.crossNumberSendCount} recently contacted customers`);
  }
  if (opts.sameTemplateRepeatCount > 0 && (opts.sameTemplateSignal === "EXACT_REPEAT" || opts.sameTemplateSignal === "SAME_OFFER_VARIANT")) {
    level3 = true;
    reasons.push(`${opts.sameTemplateRepeatCount} customers already received this same offer/template within 14 days`);
  }
  if (opts.maxOverlapCount >= 5) {
    level3 = true;
    reasons.push(`Material overlap (${opts.maxOverlapCount} customers) with another committed scheduled campaign`);
  } else if (opts.maxOverlapCount > 0) {
    level2 = true;
    reasons.push(`Minor overlap (${opts.maxOverlapCount} customers) with another scheduled campaign`);
  }
  if (opts.sameTemplateSignal === "CREATIVE_SIMILAR_DIFF_OFFER") {
    level2 = true;
    reasons.push("Similar template body used recently with a different offer");
  }
  if (opts.deferredCount > 0) {
    level2 = true;
    reasons.push(`${opts.deferredCount} customers are currently deferred by cooldown or 1/24h–3/7d frequency limits`);
  }

  return {
    tier: level3 ? "LEVEL_3_MODAL" : level2 ? "LEVEL_2_EXPANDED" : "LEVEL_1_INLINE",
    reasons,
  };
}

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
      include: { runs: { where: { startedAt: { lte: now } }, orderBy: { startedAt: "desc" }, take: 1 } },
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
  const numberIndexById = new Map(numbers.map((n, i) => [n.id, i]));
  const effSender = senderRes.status === "resolved" ? senderRes.number : null;
  const effSenderId = effSender?.id ?? null;
  const effHealth = isHealthyMarketingSender(effSender, now.getTime());
  const prevSenderId = lastRun.effectiveSenderId ?? sourceCampaign.senderId ?? null;
  const prevSenderObj = prevSenderId ? numberById.get(prevSenderId) : null;
  const prevSenderLabel = prevSenderObj ? numberLabel(prevSenderObj, prevSenderId ? numberIndexById.get(prevSenderId) : undefined) : prevSenderId ? `Number ${prevSenderId.slice(-4)}` : "Main Number";
  const isDifferentSender = Boolean(effSenderId && prevSenderId && effSenderId !== prevSenderId);
  const originRootId = await resolveCanonicalRootCampaignId(clientId, sourceCampaign.id);

  // 1. Pull source run's message outcomes (strictly reason-classified).
  const prevMsgs = await db.message.findMany({
    where: { runId: lastRun.id },
    select: { customerId: true, status: true, error: true, errorCode: true, failedAt: true, sentAt: true },
  });
  const prevReachedIds = new Set<string>();
  const prevSoftSkippedIds = new Set<string>();
  const prevAllIds = new Set<string>();
  let sourceLatestSentMs: number | null = null;
  let otherFailedCount = 0;
  for (const m of prevMsgs) {
    prevAllIds.add(m.customerId);
    if (m.status === "SENT" || m.status === "DELIVERED" || m.status === "READ") {
      prevReachedIds.add(m.customerId);
      if (m.sentAt) {
        const ms = m.sentAt.getTime();
        if (sourceLatestSentMs === null || ms > sourceLatestSentMs) sourceLatestSentMs = ms;
      }
    } else if (m.status === "FAILED" && m.errorCode !== 131049 && m.errorCode !== 130472) {
      otherFailedCount++;
    }
  }
  // Exact cooldown boundary: cooldownActive = (now - refSendTime) < gapHours
  const sourceRefMs = sourceLatestSentMs ?? lastRun.startedAt.getTime();
  const isSourceCooldownActive = gapHours > 0 && now.getTime() - sourceRefMs < gapHours * HOUR_MS;
  for (const m of prevMsgs) {
    if (m.status === "SKIPPED" && !prevReachedIds.has(m.customerId)) {
      const kind = classifySkipErrorForRecovery(m.error);
      // Expired HELD_GAP skips must reclassify to normal freshReady, NOT stay trapped in recoveredUnreached!
      if ((kind === "HELD_GAP" && isSourceCooldownActive) || (kind === "HELD_SOFT" && isSourceCooldownActive)) {
        prevSoftSkippedIds.add(m.customerId);
      }
    }
  }

  // 2. Pull current selected audience IDs (strictly scoped to chosen Tags / Multi-Tag / Audience / Everyone,
  //    including optedOut/unreachable/archived so permanentlyExcluded is counted truthfully WITHOUT leaking other tags!).
  const audWhere = await campaignAudienceRawWhere(
    clientId,
    opts.currentAudienceTag?.trim() || null,
    {
      includeIds: opts.includeIds,
      excludeIds: opts.excludeIds,
      segments: opts.segments,
    },
  );
  const currentBaseRows = await db.customer.findMany({
    where: audWhere,
    select: { id: true },
  });
  const currentAudSet = new Set(currentBaseRows.map((c) => c.id));
  const excludeSet = new Set(opts.excludeIds ?? []);

  // STRICT TAG ISOLATION:
  // - Tag-scoped strategies (FRESH_AND_UNREACHED, COMBINE_ALL_ELIGIBLE, SPLIT_TWO_BATCHES, EXCLUDE_PREV_RECENT)
  //   evaluate ONLY `currentAudSet` (NEVER injecting customers from another tag's previous run!).
  // - Extra `prevSoftSkippedIds` outside `currentAudSet` are fetched ONLY to populate the explicit
  //   `sourceOnlyUnreached` bucket for Option 4 (`ONLY_UNREACHED`, which explicitly ignores current tag).
  const fetchIds = [...new Set([...currentAudSet, ...prevSoftSkippedIds])].filter(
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
  for (let i = 0; i < fetchIds.length; i += CHUNK_SIZE) {
    const slice = fetchIds.slice(i, i + CHUNK_SIZE);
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
  // Prioritize customers inside `currentAudSet` first so foreign-tag soft skips never shadow a selected-tag contact.
  const orderedCustomers = [
    ...customers.filter((c) => currentAudSet.has(c.id)),
    ...customers.filter((c) => !currentAudSet.has(c.id)),
  ];
  const seenPhones = new Set<string>();
  const uniqueCustomers: typeof customers = [];
  for (const c of orderedCustomers) {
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
              // Exact boundary: cooldownActive = (now - sentAt) < gapHours => sentAt > gapCutoff
              sentAt: { gt: gapCutoff, lte: now },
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
          failedAt: { gt: skipCutoff, lte: now },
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

  // Classify every customer in `currentAudSet` into EXACTLY ONE of the 7 disjoint buckets,
  // and independently evaluate `sourceOnlyUnreached` for the explicit `ONLY_UNREACHED` recovery option.
  const idsByBucket = {
    permanentlyExcluded: [] as string[],
    metaProtected: [] as string[],
    tenantFrequencyProtected: [] as string[],
    thisNumberCooldown: [] as string[],
    crossNumberRecent: [] as string[],
    recoveredUnreached: [] as string[],
    sourceOnlyUnreached: [] as string[],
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
  let earliestFreqMs: number | null = null;
  let earliestMetaRetryMs: number | null = null;
  const rawWaveEntries: Array<{ ms: number; reason: UnlockWave["reason"] }> = [];

  for (const c of uniqueCustomers) {
    const inCurrentAudience = currentAudSet.has(c.id);
    const archivedOut = Boolean(c.chatArchivedAt && c.chatArchiveExcludeCampaigns);
    const invalidPhone = !normalizePhone(c.phone || "");
    const noConsent = !hasPositiveMarketingConsent(c);
    const isHardBlocked = Boolean(c.deletedAt || archivedOut || c.optedOut || c.unreachable || invalidPhone || noConsent);

    // Track explicit `ONLY_UNREACHED` recovery candidates (ignores current tag ONLY when merchant selects ONLY_UNREACHED)
    if (prevSoftSkippedIds.has(c.id) && !isHardBlocked && !meta130472Set.has(c.id) && !meta131049Map.has(c.id)) {
      const fCheck = evaluateCustomerFrequency(touchTsMap.get(c.id) ?? [], now.getTime());
      if (!fCheck.blocked && !thisNumLatestGap.has(c.id) && !otherNumLatestGap.has(c.id)) {
        idsByBucket.sourceOnlyUnreached.push(c.id);
      }
    }

    // STRICT TAG BOUNDARY: never leak foreign-tag customers into the 7 audience-scoped buckets!
    if (!inCurrentAudience) continue;

    if (c.tags.includes(INACTIVE_TAG)) dormantSegmentCount++;

    // Priority 1: Permanently Excluded (compliance & record health — NEVER bypassed)
    if (isHardBlocked) {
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
      if (freq.nextEligibleAt) {
        const uMs = Date.parse(freq.nextEligibleAt);
        if (Number.isFinite(uMs)) {
          if (earliestFreqMs === null || uMs < earliestFreqMs) earliestFreqMs = uMs;
          rawWaveEntries.push({
            ms: uMs,
            reason: freq.blockedReason === "ROLLING_7D_CAP" ? "ROLLING_7D" : "ROLLING_24H",
          });
        }
      }
      continue;
    }
    if (freq.tier === "caution") frequencyCautionCount++;

    // Priority 4: This-Number Cooldown (or legacy senderId=null)
    const thisSentAt = thisNumLatestGap.get(c.id);
    if (thisSentAt) {
      idsByBucket.thisNumberCooldown.push(c.id);
      const unlockMs = thisSentAt.getTime() + gapHours * HOUR_MS;
      if (earliestThisMs === null || unlockMs < earliestThisMs) earliestThisMs = unlockMs;
      rawWaveEntries.push({ ms: unlockMs, reason: "SENDER_GAP" });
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
        rawWaveEntries.push({ ms: unlockMs, reason: "SENDER_GAP" });
        continue;
      }
      // Reached in previous campaign but outside gapHours -> expired cooldown! Falls through to freshReady.
    }

    // Priority 6: Reason-verified soft skip from active-cooldown previous campaign (never received it!)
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

  const unlockWaves = groupUnlockWaves(rawWaveEntries, client, now.getTime());
  const earliestFreqUnlockAt =
    earliestFreqMs !== null ? snapOutsideQuietHours(new Date(earliestFreqMs), client, "10:00").toISOString() : null;

  const baseUnlockDate = latestCrossMs
    ? new Date(Math.max(latestCrossMs, now.getTime() + HOUR_MS))
    : earliestFreqMs
      ? new Date(Math.max(earliestFreqMs, now.getTime() + HOUR_MS))
      : new Date(now.getTime() + Math.max(24, gapHours) * HOUR_MS);
  const recommendedPart2At = snapOutsideQuietHours(baseUnlockDate, client, "10:00").toISOString();

  const suggestionState: SuggestionState = isSourceCooldownActive
    ? "ACTIVE_COOLDOWN"
    : held131049 > 0 && earliestMetaRetryMs !== null
      ? "RETRY_131049_ONLY"
      : "EXPIRED";

  const audienceFingerprint = hmacFingerprint({
    v: RISK_POLICY_VERSION,
    clientId,
    sourceCampaignId: sourceCampaign.id,
    senderId: effSenderId,
    templateId: opts.templateId ?? "",
    audienceTag: opts.currentAudienceTag ?? "",
    scheduleKey: opts.scheduleKey ?? "",
    ids: [...idsByBucket.crossNumberRecent].sort(),
  });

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
          otherFailedCount,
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
        earliestFreqUnlockAt,
        recommendedPart2At,
        earliestMetaRetryAt: earliestMetaRetryMs !== null ? new Date(earliestMetaRetryMs).toISOString() : null,
      },
      unlockWaves,
      suggestionState,
      sourceInfo: {
        id: sourceCampaign.id,
        name: sourceCampaign.name,
        senderId: prevSenderId,
        senderLabel: prevSenderLabel,
        lastRunAt: new Date(sourceRefMs).toISOString(),
        hoursAgo: Math.max(0, Math.floor((now.getTime() - sourceRefMs) / HOUR_MS)),
        isDifferentSender,
        originRootId,
      },
      effectiveSender: {
        id: effSenderId,
        label: effSender ? numberLabel(effSender, effSenderId ? numberIndexById.get(effSenderId) : undefined) : "Main Number",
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
    excludeCampaignId?: string | null;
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
  const now = opts.now ?? new Date();
  const res = await computeResolvedBuckets(clientId, opts);
  if (!res.ok) {
    return {
      ok: false,
      error: res.error,
      strategy: opts.strategy,
      suggestionState: "EXPIRED",
      marketingGapScope: "PORTFOLIO",
      gapHours: 72,
      sourceCampaign: { id: opts.sourceCampaignId, name: "", senderLabel: "", lastRunAt: "", hoursAgo: 0, isDifferentSender: false, originRootId: opts.sourceCampaignId },
      effectiveSender: { id: null, label: "", quality: null, isHealthyForMarketing: false, dailyCapLeft: null, portfolioLeft: null, effectiveCap: null, isEstimatedPortfolioKey: true },
      counts: {
        total: 0, permanentlyExcluded: 0, metaProtected: 0, tenantFrequencyProtected: 0, thisNumberCooldown: 0, crossNumberRecent: 0, recoveredUnreached: 0, freshReady: 0, dormantSegmentCount: 0,
        excludedDetail: { optedOut: 0, unreachable: 0, invalidPhone: 0, archived: 0, consentUnverified: 0 },
        metaDetail: { held131049: 0, held130472: 0, otherFailedCount: 0, earliestRecommendedRetryAt: null },
        frequencyCautionCount: 0, sendableNow: 0, part2Count: 0,
      },
      strategyCounts: { freshAndUnreached: 0, combineAllEligible: 0, splitPart1: 0, splitPart2: 0, onlyUnreached: 0, excludePrevRecent: 0 },
      unlocks: { earliestThisNumberUnlockAt: null, earliestCrossNumberUnlockAt: null, earliestFreqUnlockAt: null, recommendedPart2At: null, earliestMetaRetryAt: null },
      unlockWaves: [],
      estimates: { costNowInr: 0, costPart2Inr: 0, ratePerDeliveredInr: RATES.marketing, gstRate: INDIA_GST_RATE, calculatedAt: now.toISOString() },
      impactTier: "LEVEL_1_INLINE",
      impactReasons: [],
      sameTemplateRepeatCount: 0,
      overlappingCampaigns: [],
      requiresRiskAck: false,
      combineBlockedReason: null,
      audienceFingerprint: "",
      impactHash: "",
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
  const onlyUnreached = d.idsByBucket.sourceOnlyUnreached.length;
  const excludePrevRecent = d.counts.freshReady;

  let sendableNow = freshAndUnreached;
  let part2Count = 0;
  let intendedIds: string[] = [...d.idsByBucket.freshReady, ...d.idsByBucket.recoveredUnreached];
  if (opts.strategy === "COMBINE_ALL_ELIGIBLE") {
    sendableNow = combineAllEligible;
    intendedIds = [...intendedIds, ...(canCombineCross ? d.idsByBucket.crossNumberRecent : [])];
  } else if (opts.strategy === "SPLIT_TWO_BATCHES") {
    sendableNow = splitPart1;
    part2Count = splitPart2;
  } else if (opts.strategy === "ONLY_UNREACHED") {
    sendableNow = onlyUnreached;
    intendedIds = [...d.idsByBucket.sourceOnlyUnreached];
  } else if (opts.strategy === "EXCLUDE_PREV_RECENT") {
    sendableNow = excludePrevRecent;
    intendedIds = [...d.idsByBucket.freshReady];
  }

  const [offerRepeat, overlappingCampaigns] = await Promise.all([
    countSameOfferRepeatRecipients(clientId, opts.templateId, intendedIds, now),
    computeCrossCampaignOverlapPreview(clientId, intendedIds, opts.excludeCampaignId ?? null, now),
  ]);

  const maxOverlapCount = overlappingCampaigns.reduce((m, x) => Math.max(m, x.overlapCount), 0);
  const crossNumberSendCount = opts.strategy === "COMBINE_ALL_ELIGIBLE" && canCombineCross ? d.counts.crossNumberRecent : 0;
  const impact = classifyImpactTier({
    crossNumberSendCount,
    sameTemplateRepeatCount: offerRepeat.count,
    maxOverlapCount,
    deferredCount: d.counts.tenantFrequencyProtected + d.counts.thisNumberCooldown,
    sameTemplateSignal: offerRepeat.signal,
  });

  const impactHash = hmacFingerprint({
    v: RISK_POLICY_VERSION,
    audienceFingerprint: d.audienceFingerprint,
    strategy: opts.strategy,
    templateDefinitionHash: offerRepeat.templateDefinitionHash,
    offerFingerprint: offerRepeat.offerFingerprint,
    sameTemplateRepeatCount: offerRepeat.count,
    overlaps: overlappingCampaigns.map((o) => `${o.campaignId}:${o.overlapCount}`),
  });

  const perMsg = RATES.marketing * (1 + INDIA_GST_RATE);
  const requiresRiskAck =
    (opts.strategy === "COMBINE_ALL_ELIGIBLE" && canCombineCross) ||
    impact.tier === "LEVEL_3_MODAL";

  return {
    ok: true,
    strategy: opts.strategy,
    suggestionState: d.suggestionState,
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
    unlockWaves: d.unlockWaves,
    estimates: {
      costNowInr: Math.round(sendableNow * perMsg),
      costPart2Inr: Math.round(part2Count * perMsg),
      ratePerDeliveredInr: RATES.marketing,
      gstRate: INDIA_GST_RATE,
      calculatedAt: now.toISOString(),
    },
    impactTier: impact.tier,
    impactReasons: impact.reasons,
    sameTemplateRepeatCount: offerRepeat.count,
    overlappingCampaigns,
    requiresRiskAck,
    combineBlockedReason,
    audienceFingerprint: d.audienceFingerprint,
    impactHash,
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
    primaryIds = [...d.idsByBucket.sourceOnlyUnreached];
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
    const now = opts.now ?? new Date();
    const client = await db.client.findUnique({
      where: { id: clientId },
      select: { quietFrom: true, quietTo: true },
    });
    const parsed = opts.splitSecondRunAt ? new Date(opts.splitSecondRunAt) : null;
    const rawDate =
      parsed && !isNaN(parsed.getTime()) && parsed > now
        ? parsed
        : d.unlocks.recommendedPart2At
          ? new Date(d.unlocks.recommendedPart2At)
          : new Date(now.getTime() + Math.max(24, d.gapHours) * HOUR_MS);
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
      sentAt: { gte: dayAgo, lte: now },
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
      where: { customerId: { in: sampleIds }, senderId: { not: null }, receivedAt: { lte: now } },
      _count: true,
    });
    for (const r of replySenders) {
      if (r.senderId) preferredBySender.set(r.senderId, r._count);
    }
  }

  return rankSendersByAffinityPure(
    numbers.map((n, index) => {
      const h = isHealthyMarketingSender(n, now.getTime());
      const senderDailyCapLeft = n.dailyCap != null ? Math.max(0, n.dailyCap - (usedBySender.get(n.id) ?? 0)) : null;
      return {
        id: n.id,
        label: numberLabel(n, index),
        businessAccountId: n.businessAccountId,
        isDefault: n.isDefault,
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
        // Exact boundary: cooldownActive = (now - sentAt) < gapHours => sentAt > cutoff
        sentAt: { gt: cutoff, lte: now },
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
 * Live Impact Preview for **Persona B** (Direct / Simple merchants who ignore or don't have
 * a previous-campaign recovery card). Ensures identical 1/24h–3/7d unlock waves, cross-WABA
 * same-offer repetition detection, and live cross-campaign overlap visibility!
 */
export async function computeDirectCampaignImpact(
  clientId: string,
  opts: {
    excludeCampaignId?: string | null;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
    now?: Date;
  },
): Promise<DirectCampaignImpactPreview> {
  const now = opts.now ?? new Date();
  const [client, senderRes, audWhere] = await Promise.all([
    db.client.findUnique({
      where: { id: clientId },
      select: { quietFrom: true, quietTo: true, marketingGapHours: true, marketingGapScope: true },
    }),
    resolveEffectiveSender(clientId, opts.currentSenderId || null),
    campaignAudienceRawWhere(
      clientId,
      opts.currentAudienceTag?.trim() || null,
      { includeIds: opts.includeIds, excludeIds: opts.excludeIds, segments: opts.segments },
    ),
  ]);
  const gapHours = Math.max(0, Math.round(client?.marketingGapHours ?? 72));
  const scope = normalizeMarketingGapScope(client?.marketingGapScope);
  const effSenderId = senderRes.status === "resolved" ? senderRes.number.id : null;
  const gapCutoff = new Date(now.getTime() - gapHours * HOUR_MS);
  const skipCutoff = new Date(now.getTime() - SKIP_DAYS * DAY_MS);

  const rawCustomers = await db.customer.findMany({
    where: audWhere,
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

  // Deduplicate by normalized E.164 phone (same canonical phone rule as computeResolvedBuckets)
  const seenPhones = new Set<string>();
  const uniqueCustomers: typeof rawCustomers = [];
  for (const c of rawCustomers) {
    const norm = normalizePhone(c.phone || "") || c.phone;
    if (norm && seenPhones.has(norm)) continue;
    if (norm) seenPhones.add(norm);
    uniqueCustomers.push(c);
  }

  const allIds = uniqueCustomers.map((c) => c.id);
  const permExcludedIds = new Set<string>();
  for (const c of uniqueCustomers) {
    const archivedOut = Boolean(c.chatArchivedAt && c.chatArchiveExcludeCampaigns);
    const invalidPhone = !normalizePhone(c.phone || "");
    const dormant = c.tags.includes(INACTIVE_TAG);
    if (c.deletedAt || archivedOut || c.optedOut || c.unreachable || invalidPhone || dormant || !hasPositiveMarketingConsent(c)) {
      permExcludedIds.add(c.id);
    }
  }

  const [touchMap, heldRows, recentGapRows] = allIds.length
    ? await Promise.all([
        loadTenantMarketingTouchTimestamps(clientId, allIds, now),
        db.message.findMany({
          where: {
            customerId: { in: allIds },
            status: "FAILED",
            errorCode: { in: SKIP_CODES },
            failedAt: { gt: skipCutoff, lte: now },
          },
          select: { customerId: true, errorCode: true },
          distinct: ["customerId", "errorCode"],
        }),
        gapHours > 0
          ? db.message.findMany({
              where: {
                customerId: { in: allIds },
                status: { in: ["SENT", "DELIVERED", "READ"] },
                sentAt: { gt: gapCutoff, lte: now },
                template: { category: "MARKETING" },
                ...(scope === "PER_NUMBER" && effSenderId
                  ? { OR: [{ senderId: effSenderId }, { senderId: null }] }
                  : {}),
              },
              select: { customerId: true, sentAt: true },
            })
          : [],
      ])
    : [new Map<string, number[]>(), [], []];

  const meta130472Ids = new Set<string>();
  const meta131049Ids = new Set<string>();
  for (const h of heldRows) {
    if (h.errorCode === 130472) meta130472Ids.add(h.customerId);
    else if (h.errorCode === 131049) meta131049Ids.add(h.customerId);
  }
  const cooldownMap = new Map<string, Date>();
  for (const m of recentGapRows) {
    if (!m.sentAt) continue;
    const prev = cooldownMap.get(m.customerId);
    if (!prev || m.sentAt > prev) cooldownMap.set(m.customerId, m.sentAt);
  }

  const freqEvalMap = new Map<string, ReturnType<typeof evaluateCustomerFrequency>>();
  for (const cid of allIds) {
    freqEvalMap.set(cid, evaluateCustomerFrequency(touchMap.get(cid) ?? [], now.getTime()));
  }

  // Canonical disjoint recipient decision (each customer assigned EXACTLY ONE primary status!)
  const canonical = classifyCanonicalRecipients({
    candidateIds: allIds,
    permanentlyExcludedIds: permExcludedIds,
    meta130472Ids,
    meta131049Ids,
    frequencyBlockedMap: freqEvalMap,
    cooldownUnlockMap: cooldownMap,
    gapHours,
    isMarketing: true,
  });

  let earliestFreqMs: number | null = null;
  const rawWaves: Array<{ ms: number; reason: UnlockWave["reason"] }> = [];
  for (const d of canonical.decisions) {
    if (d.status === "SCHEDULE_AT" && d.reason === "FREQUENCY_CAP") {
      const freq = freqEvalMap.get(d.customerId);
      if (freq?.nextEligibleAt) {
        const uMs = Date.parse(freq.nextEligibleAt);
        if (Number.isFinite(uMs)) {
          if (earliestFreqMs === null || uMs < earliestFreqMs) earliestFreqMs = uMs;
          rawWaves.push({ ms: uMs, reason: freq.blockedReason === "ROLLING_7D_CAP" ? "ROLLING_7D" : "ROLLING_24H" });
        }
      }
    } else if (d.status === "SCHEDULE_AT" && d.reason === "SENDER_COOLDOWN" && d.eligibleAt) {
      const uMs = Date.parse(d.eligibleAt);
      if (Number.isFinite(uMs)) rawWaves.push({ ms: uMs, reason: "SENDER_GAP" });
    }
  }

  const tenantFrequencyProtected = canonical.summary.deferredByFrequency;
  const sendableNowAfterFreq = canonical.summary.eligibleToSendNow;

  // Evaluate same-offer repetition & live competing-campaign ripple strictly on ACTUAL ready recipients!
  const [offerRepeat, overlappingCampaigns] = await Promise.all([
    countSameOfferRepeatRecipients(clientId, opts.templateId, canonical.readyIds, now),
    computeCrossCampaignOverlapPreview(clientId, canonical.readyIds, opts.excludeCampaignId ?? null, now),
  ]);

  const quiet = client ?? { quietFrom: "21:00", quietTo: "09:00" };
  const unlockWaves = groupUnlockWaves(rawWaves, quiet, now.getTime());
  const earliestFreqUnlockAt =
    earliestFreqMs !== null ? snapOutsideQuietHours(new Date(earliestFreqMs), quiet, "10:00").toISOString() : null;
  const maxOverlapCount = overlappingCampaigns.reduce((m, x) => Math.max(m, x.overlapCount), 0);

  const impact = classifyImpactTier({
    crossNumberSendCount: 0,
    sameTemplateRepeatCount: offerRepeat.count,
    maxOverlapCount,
    deferredCount: tenantFrequencyProtected + canonical.summary.deferredByCooldown,
    sameTemplateSignal: offerRepeat.signal,
  });

  const impactHash = hmacFingerprint({
    v: RISK_POLICY_VERSION,
    mode: "DIRECT",
    clientId,
    senderId: effSenderId ?? "",
    templateDefinitionHash: offerRepeat.templateDefinitionHash,
    offerFingerprint: offerRepeat.offerFingerprint,
    sameTemplateRepeatCount: offerRepeat.count,
    readyIds: [...canonical.readyIds].sort(),
    scheduleKey: opts.scheduleKey ?? "",
    overlaps: overlappingCampaigns.map((o) => `${o.campaignId}:${o.overlapCount}`),
  });

  return {
    ok: true,
    impactTier: impact.tier,
    impactReasons: impact.reasons,
    sameTemplateRepeatCount: offerRepeat.count,
    sameTemplateSignal: offerRepeat.signal,
    overlappingCampaigns,
    tenantFrequencyProtected,
    sendableNowAfterFreq,
    canonicalSummary: canonical.summary,
    earliestFreqUnlockAt,
    unlockWaves,
    recommendedScheduleAt: earliestFreqUnlockAt ?? unlockWaves[0]?.unlockAt ?? null,
    impactHash,
    requiresReceiptAck: impact.tier === "LEVEL_3_MODAL",
  };
}

/**
 * Evaluates live drift on any draft/unlaunched campaign (Gap 10: Draft Today -> Launch Tomorrow / After 72h).
 * Compares frozen or dynamic cohort against current STOP, consent, Meta 131049/130472, Layer 1 1/24h & 3/7d,
 * campaign-family actual sends, parent 72h expiry, sender health, and template approval.
 */
export async function evaluateDraftDrift(
  clientId: string,
  campaignId: string,
  now = new Date(),
): Promise<DraftDriftReport | null> {
  const camp = await db.campaign.findFirst({
    where: { id: campaignId, clientId },
    include: {
      template: { select: { id: true, status: true, category: true } },
      client: { select: { marketingGapHours: true, marketingGapScope: true } },
      runs: { take: 1, select: { id: true } },
    },
  });
  if (!camp || camp.template.category !== "MARKETING") return null;

  const isFrozenCohort = camp.audienceTag === "cohort:frozen";
  const gapHours = Math.max(0, Math.round(camp.client.marketingGapHours ?? 72));
  const [senderRes, fam] = await Promise.all([
    resolveEffectiveSender(clientId, camp.senderId || null),
    camp.originCampaignId ? getCampaignFamilyIds(clientId, camp.id) : Promise.resolve({ rootId: camp.id, familyIds: [camp.id] }),
  ]);

  const effSender = senderRes.status === "resolved" ? senderRes.number : null;
  const senderHealth = isHealthyMarketingSender(effSender, now.getTime());
  const senderHealthReason =
    senderRes.status !== "resolved"
      ? senderRes.reason
      : !senderHealth.healthy
        ? `Sender quality is ${(effSender?.qualityRating ?? "UNKNOWN").toUpperCase()} — sync or restore GREEN before launching.`
        : null;
  const templateApproved = camp.template.status === "APPROVED";

  // Resolve parent campaign gap expiry if linked to a canonical root
  let originCampaignName: string | null = null;
  let isParentGapExpired = false;
  let parentGapExpiredAt: string | null = null;
  if (camp.originCampaignId) {
    const parent = await db.campaign.findFirst({
      where: { id: fam.rootId, clientId },
      include: { runs: { where: { startedAt: { lte: now } }, orderBy: { startedAt: "desc" }, take: 1 } },
    });
    if (parent) {
      originCampaignName = parent.name;
      const pRun = parent.runs[0];
      if (pRun && gapHours > 0) {
        const lastSent = await db.message.findFirst({
          where: { runId: pRun.id, status: { in: ["SENT", "DELIVERED", "READ"] }, sentAt: { not: null, lte: now } },
          orderBy: { sentAt: "desc" },
          select: { sentAt: true },
        });
        const refMs = lastSent?.sentAt?.getTime() ?? pRun.startedAt.getTime();
        const expiresAtMs = refMs + gapHours * HOUR_MS;
        parentGapExpiredAt = new Date(expiresAtMs).toISOString();
        isParentGapExpired = now.getTime() >= expiresAtMs;
      }
    }
  }

  // Gather candidate customer IDs for this draft
  let targetIds: string[] = [];
  if (isFrozenCohort) {
    targetIds = [...new Set(camp.includeIds)];
  } else {
    const where = await campaignAudienceWhere(
      clientId,
      camp.audienceTag?.trim() || null,
      { includeIds: camp.includeIds, excludeIds: camp.excludeIds, segments: camp.segments },
      { requirePositiveConsent: false },
    );
    targetIds = (await db.customer.findMany({ where, select: { id: true } })).map((c) => c.id);
  }

  const originalCount = targetIds.length;
  const customers = originalCount
    ? await db.customer.findMany({
        where: { clientId, id: { in: targetIds } },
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
        },
      })
    : [];

  const touchMap = await loadTenantMarketingTouchTimestamps(clientId, targetIds, now);
  const skipCutoff = new Date(now.getTime() - SKIP_DAYS * DAY_MS);
  const gapCutoff = new Date(now.getTime() - gapHours * HOUR_MS);

  const [heldRows, familySentRows, recentElsewhereRows] = originalCount
    ? await Promise.all([
        db.message.findMany({
          where: { customerId: { in: targetIds }, status: "FAILED", errorCode: { in: SKIP_CODES }, failedAt: { gt: skipCutoff, lte: now } },
          select: { customerId: true, errorCode: true },
        }),
        camp.originCampaignId
          ? db.message.findMany({
              where: {
                customerId: { in: targetIds },
                status: { in: ["SENT", "DELIVERED", "READ"] },
                sentAt: { lte: now },
                run: { campaignId: { in: fam.familyIds } },
              },
              select: { customerId: true },
              distinct: ["customerId"],
            })
          : [],
        gapHours > 0
          ? db.message.findMany({
              where: {
                customerId: { in: targetIds },
                status: { in: ["SENT", "DELIVERED", "READ"] },
                sentAt: { gt: gapCutoff, lte: now },
                template: { category: "MARKETING" },
              },
              select: { customerId: true, senderId: true, sentAt: true },
            })
          : [],
      ])
    : [[], [], []];

  const m131049Set = new Set(heldRows.filter((h) => h.errorCode === 131049).map((h) => h.customerId));
  const m130472Set = new Set(heldRows.filter((h) => h.errorCode === 130472).map((h) => h.customerId));
  const famSentSet = new Set(familySentRows.map((r) => r.customerId));
  const recentThisNum = new Set<string>();
  const recentOtherNum = new Set<string>();
  const effSenderId = effSender?.id ?? null;
  for (const r of recentElsewhereRows) {
    if (!effSenderId || r.senderId === effSenderId || r.senderId === null) recentThisNum.add(r.customerId);
    else recentOtherNum.add(r.customerId);
  }

  let stillReady = 0;
  let newlyOptedOut = 0;
  let newlyUnreachable = 0;
  let newly131049 = 0;
  let newly130472 = 0;
  let newlyFreqBlocked = 0;
  let newlyReachedInFamily = 0;
  let newlyReachedElsewhere = 0;
  let crossNumberStillNeeded = 0;

  for (const c of customers) {
    const archivedOut = Boolean(c.chatArchivedAt && c.chatArchiveExcludeCampaigns);
    if (c.optedOut) { newlyOptedOut++; continue; }
    if (c.unreachable || c.deletedAt || archivedOut || !normalizePhone(c.phone || "") || !hasPositiveMarketingConsent(c)) {
      newlyUnreachable++;
      continue;
    }
    if (famSentSet.has(c.id)) { newlyReachedInFamily++; continue; }
    if (m130472Set.has(c.id)) { newly130472++; continue; }
    if (m131049Set.has(c.id)) { newly131049++; continue; }
    const freq = evaluateCustomerFrequency(touchMap.get(c.id) ?? [], now.getTime());
    if (freq.blocked) { newlyFreqBlocked++; continue; }
    if (recentThisNum.has(c.id)) { newlyReachedElsewhere++; continue; }
    if (recentOtherNum.has(c.id)) {
      if (normalizeMarketingGapScope(camp.client.marketingGapScope) === "PORTFOLIO") {
        newlyReachedElsewhere++;
        continue;
      }
      crossNumberStillNeeded++;
    }
    stillReady++;
  }

  const droppedCount =
    newlyOptedOut + newlyUnreachable + newly131049 + newly130472 + newlyFreqBlocked + newlyReachedInFamily + newlyReachedElsewhere;
  const hasMaterialDrift = droppedCount > 0 || isParentGapExpired || !senderHealth.healthy || !templateApproved;

  let recommendedAction: DraftDriftReport["recommendedAction"] = "READY_AS_IS";
  if (!senderHealth.healthy || !templateApproved) {
    recommendedAction = "FIX_SENDER_OR_TEMPLATE";
  } else if (droppedCount > 0 || isParentGapExpired) {
    recommendedAction = "REFRESH_KEEP_HISTORY";
  } else if (newlyFreqBlocked > 0) {
    recommendedAction = "WAIT_COOLDOWN";
  }

  return {
    campaignId: camp.id,
    isFrozenCohort,
    originRootId: camp.originCampaignId ? fam.rootId : null,
    originCampaignName,
    parentGapHours: gapHours,
    isParentGapExpired,
    parentGapExpiredAt,
    originalCount,
    stillReady,
    newlyOptedOut,
    newlyUnreachable,
    newly131049,
    newly130472,
    newlyFreqBlocked,
    newlyReachedInFamily,
    newlyReachedElsewhere,
    senderHealthy: senderHealth.healthy,
    senderHealthReason,
    templateApproved,
    crossNumberStillNeeded,
    hasMaterialDrift,
    recommendedAction,
  };
}

/**
 * Strict Cross-WABA Template Parity Finder (Gap 5).
 * Matches full structural attributes via `areTemplatesStrictParityMatch()` — NEVER by template name alone!
 */
export async function findEquivalentTemplateOnWaba(
  clientId: string,
  sourceTemplateId: string,
  targetBusinessAccountId: string,
): Promise<{
  matchId: string | null;
  matchName: string | null;
  matchStatus: "EXACT_APPROVED" | "EXACT_PENDING" | "EXACT_DRAFT" | "NONE";
}> {
  const [src, candidates] = await Promise.all([
    db.template.findFirst({
      where: { id: sourceTemplateId, clientId },
      select: {
        category: true,
        language: true,
        headerType: true,
        headerText: true,
        headerMediaUrl: true,
        body: true,
        footer: true,
        buttons: true,
        variables: true,
      },
    }),
    db.template.findMany({
      where: { clientId, businessAccountId: targetBusinessAccountId },
      select: {
        id: true,
        name: true,
        status: true,
        category: true,
        language: true,
        headerType: true,
        headerText: true,
        headerMediaUrl: true,
        body: true,
        footer: true,
        buttons: true,
        variables: true,
      },
    }),
  ]);
  if (!src) return { matchId: null, matchName: null, matchStatus: "NONE" };

  const matches = candidates.filter((t) => areTemplatesStrictParityMatch(src, t));
  if (!matches.length) return { matchId: null, matchName: null, matchStatus: "NONE" };

  const approved = matches.find((m) => m.status === "APPROVED");
  if (approved) return { matchId: approved.id, matchName: approved.name, matchStatus: "EXACT_APPROVED" };
  const pending = matches.find((m) => m.status === "PENDING");
  if (pending) return { matchId: pending.id, matchName: pending.name, matchStatus: "EXACT_PENDING" };
  return { matchId: matches[0].id, matchName: matches[0].name, matchStatus: "EXACT_DRAFT" };
}

/**
 * Compact actionable opportunities for the `/dashboard/campaigns` Opportunity Strip.
 * Enforces:
 * - Exact `gapHours` auto-expiry (never shows `recover_skipped` once cooldown expires!)
 * - Materiality threshold (`affectedCount >= 5 && affectedCount / eligibleAudience >= 5%`)
 * - Lifecycle status (`OPEN` / `DRAFTED` / `SCHEDULED` / suppresses `RESOLVED`)
 */
export async function getMultiNumberOpportunities(
  clientId: string,
  opts: { now?: Date; minCount?: number; minRatio?: number } = {},
): Promise<MultiNumberOpportunityItem[]> {
  const now = opts.now ?? new Date();
  const minCount = opts.minCount ?? 5;
  const minRatio = opts.minRatio ?? 0.05;

  const [suggestions, senders] = await Promise.all([
    getRecentCampaignSuggestions(clientId, { lookbackDays: 7, now }),
    rankSendersByAffinity(clientId, { now }),
  ]);
  const healthyAltFor = (excludeSenderId: string | null) =>
    senders.find((s) => s.isHealthyForMarketing && s.id !== excludeSenderId) ?? null;

  const isMaterial = (count: number, total: number) =>
    count >= minCount && count / Math.max(1, total) >= minRatio;

  const items: MultiNumberOpportunityItem[] = [];
  for (const s of suggestions) {
    const recoverable = s.counts.heldByGap + s.counts.heldBySoftRule;
    // Only show cooldown-recovery opportunities while ACTIVE_COOLDOWN and not already RESOLVED!
    if (
      s.suggestionState === "ACTIVE_COOLDOWN" &&
      s.existingRecoveryStatus !== "RESOLVED" &&
      recoverable > 0 &&
      isMaterial(recoverable, s.totalInRun)
    ) {
      const alt = healthyAltFor(s.senderId);
      const hasLinked = Boolean(s.existingRecoveryDraftId && (s.existingRecoveryStatus === "DRAFTED" || s.existingRecoveryStatus === "SCHEDULED"));
      items.push({
        id: `rec:${s.originRootId}`,
        kind: "recover_skipped",
        status: s.existingRecoveryStatus,
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: recoverable,
        eligibleAudienceCount: s.totalInRun,
        senderLabel: s.senderLabel,
        suggestedSenderId: alt?.id ?? null,
        suggestedSenderLabel: alt?.label ?? null,
        linkedCampaignId: hasLinked ? s.existingRecoveryDraftId : null,
        linkedCampaignName: hasLinked ? s.existingRecoveryCampaignName : null,
        scheduledAtIso: hasLinked ? s.existingRecoveryScheduledAt : null,
        href: hasLinked
          ? `/dashboard/campaigns/${encodeURIComponent(s.existingRecoveryDraftId!)}`
          : `/dashboard/campaigns/new?fromCampaign=${encodeURIComponent(s.campaignId)}&bucket=HELD_GAP${alt ? `&sender=${encodeURIComponent(alt.id)}` : ""}`,
        countdownIso: s.gapExpiresAt,
      });
    }
    // 131049 Retry Review lane stays independent of the 72h Thabaal cooldown (24h..7d)!
    // Operational Meta holdback alerts show when >=5% of run is ready (min 1) or >=minCount & >=5% waiting.
    const isOperationalRetryReady =
      s.retryReady131049Count >= 1 && s.retryReady131049Count / Math.max(1, s.totalInRun) >= minRatio;
    if (isOperationalRetryReady) {
      items.push({
        id: `r131:${s.campaignId}`,
        kind: "retry_131049",
        status: "OPEN",
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: s.retryReady131049Count,
        eligibleAudienceCount: s.totalInRun,
        senderLabel: s.senderLabel,
        suggestedSenderId: s.senderId,
        suggestedSenderLabel: s.senderLabel,
        href: `/dashboard/campaigns/${encodeURIComponent(s.campaignId)}#failure-held`,
        countdownIso: s.earliestRetry131049At,
      });
    } else if (s.counts.meta131049 > 0 && s.earliestRetry131049At && isMaterial(s.counts.meta131049, s.totalInRun)) {
      items.push({
        id: `w131:${s.campaignId}`,
        kind: "retry_131049",
        status: "OPEN",
        campaignId: s.campaignId,
        campaignName: s.campaignName,
        count: s.counts.meta131049,
        eligibleAudienceCount: s.totalInRun,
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
