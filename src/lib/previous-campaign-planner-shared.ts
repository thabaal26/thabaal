/**
 * Browser-safe shared types, classifiers, ranking rules, and honest countdown helpers
 * for Thabaal's Customer Contact & Multi-Number Strategy Engine (V3-P0/A).
 */

import { computeEffectiveSenderCapacity } from "./marketing-frequency-shared";

export type PreviousCampaignBucket = "HELD_GAP" | "HELD_SOFT" | "CROSS_NUMBER_SENT";

export type PreviousCampaignStrategy =
  | "FRESH_AND_UNREACHED"
  | "COMBINE_ALL_ELIGIBLE"
  | "SPLIT_TWO_BATCHES"
  | "ONLY_UNREACHED"
  | "EXCLUDE_PREV_RECENT";

export type SevenWayBucketKey =
  | "permanentlyExcluded"
  | "metaProtected"
  | "tenantFrequencyProtected"
  | "thisNumberCooldown"
  | "crossNumberRecent"
  | "recoveredUnreached"
  | "freshReady";

export type ContactDecision = "READY_NOW" | "SCHEDULE_AT" | "NEEDS_REVIEW" | "BLOCKED";

export type CanonicalRecipientDecision =
  | { status: "READY_NOW"; customerId: string }
  | { status: "SCHEDULE_AT"; customerId: string; reason: "FREQUENCY_CAP" | "SENDER_COOLDOWN"; eligibleAt: string | null }
  | { status: "NEEDS_REVIEW"; customerId: string; reason: "META_130472" | "META_131049" | "UNREAD_SUPPRESSED" }
  | { status: "BLOCKED"; customerId: string; reason: "PERMANENTLY_EXCLUDED" };

export type CanonicalAudienceSummary = {
  audienceMatches: number;
  eligibleToSendNow: number;
  deferredByFrequency: number;
  deferredByCooldown: number;
  metaProtected: number;
  unreadSuppressed: number;
  permanentlyExcluded: number;
};

/**
 * Authoritative disjoint per-customer recipient classification shared across
 * `partitionAudienceDetailed()`, `computeDirectCampaignImpact()`, Impact Receipt,
 * and `Audience Eligibility & Safety Inspection`.
 *
 * Every customer receives EXACTLY ONE primary status (zero double-subtraction, zero overcount):
 * 1. BLOCKED (`permanentlyExcluded`: opt-out, unreachable, invalid phone, dormant, archived, unverified consent)
 * 2. NEEDS_REVIEW (`metaProtected`: Meta 130472 / 131049 globally across all numbers)
 * 3. SCHEDULE_AT (`deferredByFrequency`: Layer 1 non-bypassable 1/24h & 3/7d cap across all numbers)
 * 4. SCHEDULE_AT (`deferredByCooldown`: Thabaal sender/portfolio cooldown gap)
 * 5. NEEDS_REVIEW (`unreadSuppressed`: optional skipUnread filter)
 * 6. READY_NOW (`eligibleToSendNow`: passes all hard, Meta, frequency, and cooldown rules)
 */
export function classifyCanonicalRecipients(input: {
  candidateIds: readonly string[];
  preExcludedCount?: number;
  permanentlyExcludedIds?: ReadonlySet<string>;
  meta130472Ids?: ReadonlySet<string>;
  meta131049Ids?: ReadonlySet<string>;
  frequencyBlockedMap?: ReadonlyMap<string, { blocked: boolean; nextEligibleAt?: string | null }>;
  cooldownUnlockMap?: ReadonlyMap<string, Date>;
  unreadSuppressedIds?: ReadonlySet<string>;
  gapHours?: number;
  isMarketing: boolean;
}): {
  decisions: CanonicalRecipientDecision[];
  readyIds: string[];
  summary: CanonicalAudienceSummary;
} {
  const preExcluded = Math.max(0, input.preExcludedCount ?? 0);
  const decisions: CanonicalRecipientDecision[] = [];
  const readyIds: string[] = [];
  let permanentlyExcluded = preExcluded;
  let metaProtected = 0;
  let deferredByFrequency = 0;
  let deferredByCooldown = 0;
  let unreadSuppressed = 0;
  const gapMs = Math.max(0, input.gapHours ?? 72) * 3_600_000;

  for (const cid of input.candidateIds) {
    if (input.permanentlyExcludedIds?.has(cid)) {
      permanentlyExcluded++;
      decisions.push({ status: "BLOCKED", customerId: cid, reason: "PERMANENTLY_EXCLUDED" });
      continue;
    }
    if (input.isMarketing) {
      if (input.meta130472Ids?.has(cid)) {
        metaProtected++;
        decisions.push({ status: "NEEDS_REVIEW", customerId: cid, reason: "META_130472" });
        continue;
      }
      if (input.meta131049Ids?.has(cid)) {
        metaProtected++;
        decisions.push({ status: "NEEDS_REVIEW", customerId: cid, reason: "META_131049" });
        continue;
      }
      const freq = input.frequencyBlockedMap?.get(cid);
      if (freq?.blocked) {
        deferredByFrequency++;
        decisions.push({
          status: "SCHEDULE_AT",
          customerId: cid,
          reason: "FREQUENCY_CAP",
          eligibleAt: freq.nextEligibleAt ?? null,
        });
        continue;
      }
      const cooldownSentAt = input.cooldownUnlockMap?.get(cid);
      if (cooldownSentAt) {
        deferredByCooldown++;
        decisions.push({
          status: "SCHEDULE_AT",
          customerId: cid,
          reason: "SENDER_COOLDOWN",
          eligibleAt: gapMs > 0 ? new Date(cooldownSentAt.getTime() + gapMs).toISOString() : null,
        });
        continue;
      }
    }
    if (input.unreadSuppressedIds?.has(cid)) {
      unreadSuppressed++;
      decisions.push({ status: "NEEDS_REVIEW", customerId: cid, reason: "UNREAD_SUPPRESSED" });
      continue;
    }
    readyIds.push(cid);
    decisions.push({ status: "READY_NOW", customerId: cid });
  }

  const eligibleToSendNow = readyIds.length;
  const audienceMatches =
    eligibleToSendNow + deferredByFrequency + deferredByCooldown + metaProtected + unreadSuppressed + permanentlyExcluded;

  return {
    decisions,
    readyIds,
    summary: {
      audienceMatches,
      eligibleToSendNow,
      deferredByFrequency,
      deferredByCooldown,
      metaProtected,
      unreadSuppressed,
      permanentlyExcluded,
    },
  };
}

export type SuggestionState = "ACTIVE_COOLDOWN" | "RETRY_131049_ONLY" | "EXPIRED";

export type OpportunityStatus = "OPEN" | "DRAFTED" | "SCHEDULED" | "RESOLVED";

export type ImpactTier = "LEVEL_1_INLINE" | "LEVEL_2_EXPANDED" | "LEVEL_3_MODAL";

export type UnlockWave = {
  unlockAt: string;
  count: number;
  reason: "ROLLING_24H" | "ROLLING_7D" | "SENDER_GAP" | "META_131049";
};

export type CampaignOverlapItem = {
  campaignId: string;
  campaignName: string;
  scheduleType: "ONCE" | "WEEKLY";
  nextRunAt: string | null;
  totalEligible: number;
  overlapCount: number;
  projectedAfter: number;
  status: "SCHEDULED" | "RUNNING";
};

export type DraftDriftReport = {
  campaignId: string;
  isFrozenCohort: boolean;
  originRootId: string | null;
  originCampaignName: string | null;
  parentGapHours: number;
  isParentGapExpired: boolean;
  parentGapExpiredAt: string | null;
  originalCount: number;
  stillReady: number;
  newlyOptedOut: number;
  newlyUnreachable: number;
  newly131049: number;
  newly130472: number;
  newlyFreqBlocked: number;
  newlyReachedInFamily: number;
  newlyReachedElsewhere: number;
  senderHealthy: boolean;
  senderHealthReason: string | null;
  templateApproved: boolean;
  crossNumberStillNeeded: number;
  hasMaterialDrift: boolean;
  recommendedAction:
    | "READY_AS_IS"
    | "REFRESH_KEEP_HISTORY"
    | "FIX_SENDER_OR_TEMPLATE"
    | "WAIT_COOLDOWN";
};

export type SoftSkipKind = "HELD_GAP" | "HELD_SOFT" | "NON_RECOVERABLE";

/**
 * Strict reason-based skip classifier for safe recovery.
 * NEVER infer recovery eligibility from `Message.status = 'SKIPPED'` alone!
 */
export function classifySkipErrorForRecovery(error: string | null | undefined): SoftSkipKind {
  const err = (error ?? "").trim();
  if (!err) return "NON_RECOVERABLE";
  // Never recover permanent suppressions, consent blocks, Meta holds, in-flight markers, or manual stops.
  if (
    /opted out|can't receive whatsapp|archived|deleted|consent unverified|meta is holding back|submitting|stopped from dashboard|retry of a held-back|sending whatsapp number itself|rolling.*frequency|24h.*limit|7d.*limit/i.test(
      err,
    )
  ) {
    return "NON_RECOVERABLE";
  }
  if (/already got an offer.*within \d+ hours/i.test(err)) {
    return "HELD_GAP";
  }
  if (/didn't open the last \d+ offers|order in progress|open complaint|asked for no offers/i.test(err)) {
    return "HELD_SOFT";
  }
  return "NON_RECOVERABLE";
}

export type RecentCampaignSuggestion = {
  campaignId: string;
  campaignName: string;
  originRootId: string;
  templateName: string;
  lastRunId: string;
  lastRunAt: string;
  daysAgo: number;
  hoursAgo: number;
  gapHours: number;
  gapExpiresAt: string | null;
  suggestionState: SuggestionState;
  senderId: string | null;
  senderLabel: string;
  isDifferentSender: boolean;
  totalInRun: number;
  counts: {
    reachedOnPrev: number;
    heldByGap: number;
    heldBySoftRule: number;
    meta131049: number;
    meta130472: number;
    otherFailed: number;
    permanentlyBlocked: number;
    nonRecoverableSkipped: number;
  };
  retryReady131049Count: number;
  earliestRetry131049At: string | null;
  overlapWithCurrentAudience: number;
  existingRecoveryDraftId: string | null;
  existingRecoveryCampaignName: string | null;
  existingRecoveryScheduledAt: string | null;
  existingRecoveryStatus: OpportunityStatus;
};

export type SevenWayCounts = {
  total: number;
  permanentlyExcluded: number;
  metaProtected: number;
  tenantFrequencyProtected: number;
  thisNumberCooldown: number;
  crossNumberRecent: number;
  recoveredUnreached: number;
  freshReady: number;
  /** Separate non-compliance segment count (dormant / inactive tag). */
  dormantSegmentCount: number;
  /** Sub-details inside permanentlyExcluded for transparent UI explanation. */
  excludedDetail: {
    optedOut: number;
    unreachable: number;
    invalidPhone: number;
    archived: number;
    consentUnverified: number;
  };
  metaDetail: {
    held131049: number;
    held130472: number;
    otherFailedCount: number;
    earliestRecommendedRetryAt: string | null;
  };
  /** Caution count inside crossNumberRecent / sendable where 7d touches >= 2. */
  frequencyCautionCount: number;
  /** Exact sendable counts per strategy. */
  sendableNow: number;
  part2Count: number;
};

export type CombinedSplitPreview = {
  ok: boolean;
  error?: string;
  strategy: PreviousCampaignStrategy;
  suggestionState: SuggestionState;
  marketingGapScope: "PORTFOLIO" | "PER_NUMBER";
  gapHours: number;
  sourceCampaign: {
    id: string;
    name: string;
    senderLabel: string;
    lastRunAt: string;
    hoursAgo: number;
    isDifferentSender: boolean;
    originRootId: string;
  };
  effectiveSender: {
    id: string | null;
    label: string;
    quality: string | null;
    isHealthyForMarketing: boolean;
    dailyCapLeft: number | null;
    portfolioLeft: number | null;
    effectiveCap: number | null;
    isEstimatedPortfolioKey: boolean;
  };
  counts: SevenWayCounts;
  strategyCounts: {
    freshAndUnreached: number;
    combineAllEligible: number;
    splitPart1: number;
    splitPart2: number;
    onlyUnreached: number;
    excludePrevRecent: number;
  };
  unlocks: {
    earliestThisNumberUnlockAt: string | null;
    earliestCrossNumberUnlockAt: string | null;
    earliestFreqUnlockAt: string | null;
    recommendedPart2At: string | null;
    earliestMetaRetryAt: string | null;
  };
  unlockWaves: UnlockWave[];
  estimates: {
    costNowInr: number;
    costPart2Inr: number;
    ratePerDeliveredInr: number;
    gstRate: number;
    calculatedAt: string;
  };
  impactTier: ImpactTier;
  impactReasons: string[];
  sameTemplateRepeatCount: number;
  overlappingCampaigns: CampaignOverlapItem[];
  requiresRiskAck: boolean;
  combineBlockedReason: string | null;
  audienceFingerprint: string;
  impactHash: string;
  riskPolicyVersion: string;
};

export type DirectCampaignImpactPreview = {
  ok: boolean;
  impactTier: ImpactTier;
  impactReasons: string[];
  sameTemplateRepeatCount: number;
  sameTemplateSignal: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT";
  overlappingCampaigns: CampaignOverlapItem[];
  tenantFrequencyProtected: number;
  /** Authoritative disjoint count of recipients eligible to send now after hard, Meta, 1/24h–3/7d, and sender cooldown rules. */
  sendableNowAfterFreq: number;
  canonicalSummary: CanonicalAudienceSummary;
  earliestFreqUnlockAt: string | null;
  unlockWaves: UnlockWave[];
  recommendedScheduleAt: string | null;
  impactHash: string;
  requiresReceiptAck: boolean;
};

export type SenderAffinityCandidate = {
  id: string;
  label: string;
  businessAccountId: string;
  isDefault: boolean;
  qualityRating: string | null;
  statusCheckedAt: string | null;
  isHealthyForMarketing: boolean;
  isStaleHealth: boolean;
  sameWabaAsTemplate: boolean;
  hasApprovedMarketingTemplate: boolean;
  isPreferredForAudience: boolean;
  preferredCount: number;
  senderDailyCapLeft: number | null;
  portfolioLeft: number | null;
  effectiveCapacity: number | null;
  reasonTag: "established" | "healthy_same_waba" | "healthy_other_waba" | "needs_sync" | "unhealthy" | "capped";
  notRecommendedReason: "needs_sync" | "unhealthy" | "template_missing" | "capped" | "other_waba" | null;
  score: number;
};

/**
 * Ranks WhatsApp senders by **affinity, primary identity, and health** — NEVER by "lowest recent overlap"
 * so the recommender never acts as a number-rotation optimizer!
 *
 * Priority:
 * 1. Healthy (`GREEN`, fresh <24h) for MARKETING
 * 2. Remaining effective capacity (`MIN(sender dailyCap left, portfolio left)`)
 * 3. Established conversation number for this audience (or tenant's configured primary `isDefault` when no history)
 * 4. Same WABA template compatibility (instant send, shared Meta approval)
 */
export function rankSendersByAffinityPure(
  candidates: Array<{
    id: string;
    label: string;
    businessAccountId: string;
    isDefault?: boolean;
    qualityRating: string | null;
    statusCheckedAt: string | null;
    isHealthyForMarketing: boolean;
    isStaleHealth: boolean;
    sameWabaAsTemplate: boolean;
    hasApprovedMarketingTemplate: boolean;
    preferredCount: number;
    senderDailyCapLeft: number | null;
    portfolioLeft: number | null;
  }>,
): SenderAffinityCandidate[] {
  // Consider only healthy candidates when selecting the established preferred sender for marketing.
  const healthyPreferredCounts = candidates.filter((c) => c.isHealthyForMarketing).map((c) => c.preferredCount);
  const maxPreferred = Math.max(0, ...healthyPreferredCounts);
  const scored: SenderAffinityCandidate[] = candidates.map((c) => {
    const isDefault = Boolean(c.isDefault);
    const effectiveCapacity = computeEffectiveSenderCapacity({
      senderDailyCapLeft: c.senderDailyCapLeft,
      portfolioLeft: c.portfolioLeft,
    });
    const hasCapacity = effectiveCapacity === null || effectiveCapacity > 0;
    const isPreferred = maxPreferred > 0 && c.preferredCount === maxPreferred;

    let score = 0;
    if (c.isHealthyForMarketing) score += 1000;
    if (hasCapacity) score += 200;
    if (c.sameWabaAsTemplate) score += 120;
    if (c.hasApprovedMarketingTemplate) score += 80;
    if (isPreferred) score += 150;
    // When no established conversation history exists yet, prefer the tenant's configured primary number
    // rather than whichever secondary number has the fewest historic sends.
    if (maxPreferred === 0 && isDefault && c.isHealthyForMarketing) score += 90;
    // Small tie-breaker based on remaining cap (capped so cap doesn't override affinity/primary).
    score += effectiveCapacity === null ? 40 : Math.min(39, Math.floor(effectiveCapacity / 100));

    let reasonTag: SenderAffinityCandidate["reasonTag"];
    let notRecommendedReason: SenderAffinityCandidate["notRecommendedReason"] = null;
    if (!c.isHealthyForMarketing) {
      reasonTag = c.isStaleHealth || !c.qualityRating || c.qualityRating === "UNKNOWN" ? "needs_sync" : "unhealthy";
      notRecommendedReason = reasonTag === "needs_sync" ? "needs_sync" : "unhealthy";
    } else if (!hasCapacity) {
      reasonTag = "capped";
      notRecommendedReason = "capped";
    } else if (isPreferred) {
      reasonTag = "established";
      if (!c.sameWabaAsTemplate) notRecommendedReason = "other_waba";
    } else if (c.sameWabaAsTemplate) {
      reasonTag = "healthy_same_waba";
    } else {
      reasonTag = "healthy_other_waba";
      notRecommendedReason = c.hasApprovedMarketingTemplate ? "other_waba" : "template_missing";
    }

    return {
      ...c,
      isDefault,
      isPreferredForAudience: isPreferred,
      effectiveCapacity,
      reasonTag,
      notRecommendedReason,
      score,
    };
  });

  return scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

export const RISK_MODAL_COPY = {
  en: {
    title: "Confirm cross-number marketing send",
    directTitle: "Confirm campaign impact receipt",
    warning:
      "Sending promotional messages frequently across multiple numbers or repeating the same offer can make the business appear repetitive or unwanted. This may increase blocks/reports and risk WhatsApp restrictions. Changing numbers never bypasses Meta's limits or Thabaal's 1/24h & 3/7d customer frequency caps.",
    checkbox:
      "I have reviewed this campaign impact receipt and understand that mandatory safety restrictions (STOP, opt-in consent, Meta 131049/130472, and 1/24h & 3/7d frequency caps) remain enforced and are not overridden.",
  },
  ta: {
    title: "மற்றொரு எண்ணிலிருந்து மார்க்கெட்டிங் அனுப்புவதை உறுதிப்படுத்தவும்",
    directTitle: "பிரச்சார தாக்கத்தை உறுதிப்படுத்தவும்",
    warning:
      "பல எண்களில் இருந்து அடிக்கடி விளம்பரச் செய்திகள் அல்லது ஒரே சலுகையை மீண்டும் அனுப்பினால், வணிகம் தேவையற்றதாகத் தோன்றலாம். இதனால் block / report அதிகரித்து WhatsApp கட்டுப்பாடுகள் ஏற்படலாம். எண்ணை மாற்றுவதால் Meta கட்டுப்பாடுகளையோ 1/24h & 3/7d வரம்புகளையோ தவிர்க்க முடியாது.",
    checkbox:
      "இந்தப் பிரச்சாரத் தாக்க ரசீதை நான் சரிபார்த்துவிட்டேன்; கட்டாயப் பாதுகாப்பு வரம்புகள் (STOP, opt-in, Meta 131049/130472, மற்றும் 1/24h & 3/7d) தொடர்ந்து செயல்படும், அவை மீறப்படாது என்பதைப் புரிந்துகொண்டேன்.",
  },
} as const;

/**
 * Honest countdown formatter from a server-computed UTC ISO timestamp.
 * Browser clock is only used for display; eligibility is always re-checked server-side.
 */
export function formatHonestCountdown(iso: string | null | undefined, nowMs = Date.now(), isTa = false): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffMin = Math.ceil((ms - nowMs) / 60_000);
  if (diffMin <= 0) return isTa ? "இப்போது சரிபார்க்கத் தயார்" : "Ready to review now";
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h >= 48) {
    const d = Math.floor(h / 24);
    const remH = h % 24;
    return isTa ? `${d} நாள் ${remH} மணிக்குப் பின்` : `in ${d}d ${remH}h`;
  }
  if (h > 0) return isTa ? `${h} மணி ${m} நிமி.` : `in ${h}h ${m}m`;
  return isTa ? `${m} நிமி.` : `in ${m}m`;
}

export type MultiNumberOpportunityItem = {
  id: string;
  kind: "recover_skipped" | "retry_131049" | "alt_sender_healthy";
  status: OpportunityStatus;
  campaignId: string;
  campaignName: string;
  count: number;
  eligibleAudienceCount?: number;
  senderLabel: string;
  suggestedSenderId: string | null;
  suggestedSenderLabel: string | null;
  linkedCampaignId?: string | null;
  linkedCampaignName?: string | null;
  scheduledAtIso?: string | null;
  href: string;
  countdownIso: string | null;
};

/**
 * Deterministic 2-stage priority class for competing marketing campaigns (V3 Stage 2).
 * Earliest confirmed `scheduledAt` wins first; lower `priorityClass` breaks ties deterministically.
 */
export function campaignConflictPriorityClass(kind:
  | "EXISTING_CLAIM"
  | "CONSENTED_REMINDER"
  | "SCHEDULED_ONCE"
  | "PART_2_FAMILY"
  | "REFILL_REMINDER"
  | "RETRY_131049"
  | "SCHEDULED_WEEKLY"
  | "NEW_RECOVERY"
  | "DRAFT"): number {
  switch (kind) {
    case "EXISTING_CLAIM": return 1;
    case "CONSENTED_REMINDER": return 2;
    case "SCHEDULED_ONCE": return 3;
    case "PART_2_FAMILY": return 4;
    case "REFILL_REMINDER": return 5;
    case "RETRY_131049": return 6;
    case "SCHEDULED_WEEKLY": return 7;
    case "NEW_RECOVERY": return 8;
    case "DRAFT": return 9;
  }
}

export type ConflictCandidateSlot = {
  campaignId: string;
  kind: Parameters<typeof campaignConflictPriorityClass>[0];
  scheduledAtMs: number;
  confirmedAtMs: number;
  campaignRunId?: string;
};

/**
 * Deterministic winner selection when multiple eligible campaigns compete for the same customer slot.
 * Order: existing claim -> earliest scheduledAt -> priorityClass -> confirmedAt -> campaignRunId -> campaignId.
 */
export function selectWinningCampaignSlot(candidates: readonly ConflictCandidateSlot[]): ConflictCandidateSlot | null {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const aClaim = a.kind === "EXISTING_CLAIM" ? 0 : 1;
    const bClaim = b.kind === "EXISTING_CLAIM" ? 0 : 1;
    if (aClaim !== bClaim) return aClaim - bClaim;
    // Drafts never preempt a committed scheduled campaign
    const aDraft = a.kind === "DRAFT" ? 1 : 0;
    const bDraft = b.kind === "DRAFT" ? 1 : 0;
    if (aDraft !== bDraft) return aDraft - bDraft;
    if (a.scheduledAtMs !== b.scheduledAtMs) return a.scheduledAtMs - b.scheduledAtMs;
    const pa = campaignConflictPriorityClass(a.kind);
    const pb = campaignConflictPriorityClass(b.kind);
    if (pa !== pb) return pa - pb;
    if (a.confirmedAtMs !== b.confirmedAtMs) return a.confirmedAtMs - b.confirmedAtMs;
    const ra = a.campaignRunId ?? "";
    const rb = b.campaignRunId ?? "";
    if (ra !== rb) return ra.localeCompare(rb);
    return a.campaignId.localeCompare(b.campaignId);
  })[0];
}
