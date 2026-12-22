/**
 * Browser-safe shared types, classifiers, ranking rules, and honest countdown helpers
 * for Thabaal's Multi-Number Campaign Strategy Engine (V2).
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
    /opted out|can't receive whatsapp|archived|deleted|consent unverified|meta is holding back|submitting|stopped from dashboard|retry of a held-back|sending whatsapp number itself/i.test(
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
    permanentlyBlocked: number;
    nonRecoverableSkipped: number;
  };
  retryReady131049Count: number;
  earliestRetry131049At: string | null;
  overlapWithCurrentAudience: number;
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
    recommendedPart2At: string | null;
    earliestMetaRetryAt: string | null;
  };
  estimates: {
    costNowInr: number;
    costPart2Inr: number;
    ratePerDeliveredInr: number;
    gstRate: number;
    calculatedAt: string;
  };
  requiresRiskAck: boolean;
  combineBlockedReason: string | null;
  audienceFingerprint: string;
  riskPolicyVersion: string;
};

export type SenderAffinityCandidate = {
  id: string;
  label: string;
  businessAccountId: string;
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
  score: number;
};

/**
 * Ranks WhatsApp senders by **affinity and health** — NEVER by "lowest recent overlap"
 * so the recommender never acts as a number-rotation optimizer!
 *
 * Priority:
 * 1. Healthy (`GREEN`, fresh <24h) for MARKETING
 * 2. Established conversation number for this audience (preferred / explicit routing)
 * 3. Same WABA template compatibility (instant send, shared Meta approval)
 * 4. Remaining effective capacity (`MIN(sender dailyCap left, portfolio left)`)
 */
export function rankSendersByAffinityPure(
  candidates: Array<{
    id: string;
    label: string;
    businessAccountId: string;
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
    // Small tie-breaker based on remaining cap (capped so cap doesn't override affinity).
    score += effectiveCapacity === null ? 40 : Math.min(39, Math.floor(effectiveCapacity / 100));

    let reasonTag: SenderAffinityCandidate["reasonTag"];
    if (!c.isHealthyForMarketing) {
      reasonTag = c.isStaleHealth || !c.qualityRating || c.qualityRating === "UNKNOWN" ? "needs_sync" : "unhealthy";
    } else if (!hasCapacity) {
      reasonTag = "capped";
    } else if (isPreferred) {
      reasonTag = "established";
    } else if (c.sameWabaAsTemplate) {
      reasonTag = "healthy_same_waba";
    } else {
      reasonTag = "healthy_other_waba";
    }

    return {
      ...c,
      isPreferredForAudience: isPreferred,
      effectiveCapacity,
      reasonTag,
      score,
    };
  });

  return scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
}

export const RISK_MODAL_COPY = {
  en: {
    title: "Confirm cross-number marketing send",
    warning:
      "Sending promotional messages frequently across multiple numbers can make the business appear repetitive or unwanted to customers. This may increase blocks and reports and could contribute to WhatsApp restrictions. Changing the sender does not bypass Meta's recipient-level marketing limits.",
    checkbox:
      "I understand the risk and confirm sending to these cross-number contacts now (STOP, unreachable, consent, Meta 131049/130472, and rolling 24h/7d frequency guards remain enforced).",
  },
  ta: {
    title: "மற்றொரு எண்ணிலிருந்து மார்க்கெட்டிங் அனுப்புவதை உறுதிப்படுத்தவும்",
    warning:
      "பல எண்களில் இருந்து ஒரே வாடிக்கையாளருக்கு அடிக்கடி விளம்பரச் செய்திகள் அனுப்பினால், வணிகம் தேவையற்றதாகத் தோன்றலாம். இதனால் block / report அதிகரித்து WhatsApp கட்டுப்பாடுகள் ஏற்பட வாய்ப்புள்ளது. எண்ணை மாற்றுவதால் Meta-வின் வாடிக்கையாளர் அளவிலான மார்க்கெட்டிங் வரம்புகளைத் தவிர்க்க முடியாது.",
    checkbox:
      "இந்த அபாயத்தை நான் புரிந்துகொண்டு, இந்த வாடிக்கையாளர்களுக்கு இப்போது அனுப்புவதை உறுதிப்படுத்துகிறேன் (STOP, unreachable, opt-in, Meta 131049/130472, மற்றும் 24h/7d வரம்புகள் எப்போதும் பாதுகாப்பாகச் செயல்படும்).",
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
  campaignId: string;
  campaignName: string;
  count: number;
  senderLabel: string;
  suggestedSenderId: string | null;
  suggestedSenderLabel: string | null;
  href: string;
  countdownIso: string | null;
};
