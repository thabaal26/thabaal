"use client";

import { useEffect, useState } from "react";
import Link from "@/components/intent-link";
import { AlertCircle, Calendar as CalendarIcon, CheckCircle2, Clock, Phone, ShieldAlert, X } from "@/components/icons";
import { Button, Callout } from "@/components/ui";
import { Sheet } from "@/components/sheet";
import { cn } from "@/lib/cn";
import { useLanguage } from "@/lib/i18n/context";
import {
  formatHonestCountdown,
  RISK_MODAL_COPY,
  type CombinedSplitPreview,
  type PreviousCampaignStrategy,
  type RecentCampaignSuggestion,
} from "@/lib/previous-campaign-planner-shared";
import {
  getPreviousCampaignSuggestionsAction,
  previewPreviousCampaignSplitAction,
} from "../actions/campaigns";

const DISMISS_STORAGE_KEY = "thabaal:prev-sug-dismiss:v1";
const DISMISS_TTL_MS = 24 * 3_600_000;

function readDismissed(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(DISMISS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && v > now) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeDismissed(map: Record<string, number>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

export type ActiveRecoveryPlan = {
  sourceCampaignId: string;
  strategy: PreviousCampaignStrategy;
  splitSecondRunAt?: string;
  riskAck?: {
    accepted: boolean;
    audienceFingerprint: string;
    impactHash?: string;
    riskPolicyVersion: string;
  };
  preview: CombinedSplitPreview;
};

function toISTInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(iso));
    const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const hh = g("hour") === "24" ? "00" : g("hour");
    return `${g("year")}-${g("month")}-${g("day")}T${hh}:${g("minute")}`;
  } catch {
    return iso.slice(0, 16);
  }
}

function formatIST(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * Decision & Guided Impact Receipt Surface inside /dashboard/campaigns/new (Surface 3).
 * Auto-hides once the previous campaign's cooldown expires (`forNewCampaignCard: true`).
 * Hidden for cohort:frozen drafts and non-marketing templates.
 */
export function PreviousCampaignCard({
  campaignId,
  senderId,
  templateId,
  audienceTag,
  includeIds,
  excludeIds,
  segments,
  scheduleKey,
  initialFromCampaignId,
  initialStrategy,
  openModalNonce = 0,
  onApplySchedule,
  onPlanChange,
}: {
  campaignId: string | null;
  senderId: string;
  templateId: string;
  audienceTag: string;
  includeIds: string[];
  excludeIds: string[];
  segments: string[];
  scheduleKey: string;
  initialFromCampaignId?: string;
  initialStrategy?: PreviousCampaignStrategy;
  openModalNonce?: number;
  onApplySchedule?: (isoUtc: string) => void;
  onPlanChange: (plan: ActiveRecoveryPlan | null) => void;
}) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";

  const [suggestions, setSuggestions] = useState<RecentCampaignSuggestion[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Record<string, number>>({});
  const [dismissed, setDismissed] = useState(false);
  const [sourceId, setSourceId] = useState<string>(initialFromCampaignId ?? "");
  // True only when merchant explicitly arrived via `?fromCampaign=...` or manually opted into a non-overlapping recovery.
  const [manualOverride, setManualOverride] = useState<boolean>(Boolean(initialFromCampaignId));
  // Default strictly to the safest strategy: FRESH_AND_UNREACHED (never pre-checks cross-number sends!).
  const [strategy, setStrategy] = useState<PreviousCampaignStrategy>(initialStrategy ?? "FRESH_AND_UNREACHED");
  const [preview, setPreview] = useState<CombinedSplitPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [splitSecondRunAt, setSplitSecondRunAt] = useState<string>("");

  // Guided Impact Receipt Modal state bound to exact server-computed audienceFingerprint + impactHash
  const [riskModalOpen, setRiskModalOpen] = useState(false);
  const [riskChecked, setRiskChecked] = useState(false);
  const [acceptedFingerprint, setAcceptedFingerprint] = useState<string | null>(null);
  const [acceptedImpactHash, setAcceptedImpactHash] = useState<string | null>(null);

  useEffect(() => {
    setDismissedIds(readDismissed());
  }, []);

  useEffect(() => {
    if (openModalNonce > 0 && preview) {
      setRiskChecked(false);
      setRiskModalOpen(true);
    }
  }, [openModalNonce, preview]);

  const sugKey = JSON.stringify([campaignId, senderId, audienceTag, includeIds, excludeIds, segments]);

  useEffect(() => {
    let active = true;
    const t = setTimeout(async () => {
      const rows = await getPreviousCampaignSuggestionsAction(campaignId, {
        currentSenderId: senderId || null,
        currentAudienceTag: audienceTag || null,
        includeIds,
        excludeIds,
        segments,
      }).catch(() => []);
      if (!active) return;
      setSuggestions(rows);
      if (rows.length === 0) {
        setSourceId("");
        setPreview(null);
        onPlanChange(null);
        return;
      }
      const storedDismiss = readDismissed();
      const nowMs = Date.now();
      const overlapping = rows.filter((r) => r.overlapWithCurrentAudience > 0);
      const currentRow = rows.find((r) => r.campaignId === sourceId);

      // Keep explicit manual recovery choice (e.g., `?fromCampaign=` or user clicked "Recover skipped instead")
      if (manualOverride && currentRow) {
        return;
      }

      // Auto-select ONLY when there is real overlap with the merchant's selected Tag / Everyone audience!
      // Switching to an unrelated Tag (0 overlap) MUST detach `PreviousCampaignCard` so zero cross-tag mixing occurs.
      if (overlapping.length === 0) {
        if (sourceId) setSourceId("");
        setPreview(null);
        onPlanChange(null);
        return;
      }

      if (!currentRow || currentRow.overlapWithCurrentAudience === 0) {
        if (!dismissed) {
          const firstNonDismissed = overlapping.find((r) => !(storedDismiss[r.campaignId] && storedDismiss[r.campaignId] > nowMs));
          if (firstNonDismissed) {
            setSourceId(firstNonDismissed.campaignId);
          } else {
            setSourceId("");
            setPreview(null);
            onPlanChange(null);
            setDismissed(true);
          }
        }
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sugKey]);

  const prevKey = JSON.stringify([campaignId, sourceId, strategy, senderId, templateId, audienceTag, includeIds, excludeIds, segments, scheduleKey]);

  useEffect(() => {
    if (dismissed || !sourceId) {
      onPlanChange(null);
      return;
    }
    let active = true;
    setLoadingPreview(true);
    const t = setTimeout(async () => {
      const res = await previewPreviousCampaignSplitAction(campaignId, {
        sourceCampaignId: sourceId,
        strategy,
        currentSenderId: senderId || null,
        currentAudienceTag: audienceTag || null,
        includeIds,
        excludeIds,
        segments,
        templateId: templateId || null,
        scheduleKey,
      }).catch(() => null);
      if (!active) return;
      setLoadingPreview(false);
      if (!res || !res.ok) {
        setPreview(null);
        onPlanChange(null);
        return;
      }
      setPreview(res);
      if (!splitSecondRunAt && res.unlocks.recommendedPart2At) {
        setSplitSecondRunAt(toISTInputValue(res.unlocks.recommendedPart2At));
      }
      // Automatically invalidate acceptance if audienceFingerprint OR impactHash changed!
      const isAckValid =
        !res.requiresRiskAck ||
        (acceptedFingerprint !== null &&
          acceptedFingerprint === res.audienceFingerprint &&
          (acceptedImpactHash === null || acceptedImpactHash === res.impactHash));
      onPlanChange({
        sourceCampaignId: sourceId,
        strategy,
        splitSecondRunAt: splitSecondRunAt
          ? new Date(`${splitSecondRunAt}:00+05:30`).toISOString()
          : res.unlocks.recommendedPart2At ?? undefined,
        riskAck:
          res.requiresRiskAck && isAckValid
            ? {
                accepted: true,
                audienceFingerprint: res.audienceFingerprint,
                impactHash: res.impactHash,
                riskPolicyVersion: res.riskPolicyVersion,
              }
            : undefined,
        preview: res,
      });
    }, 300);
    return () => {
      active = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prevKey, dismissed, acceptedFingerprint, acceptedImpactHash, splitSecondRunAt]);

  if (!suggestions.length) return null;

  // When no recent campaign overlaps the merchant's chosen Tag(s) and user didn't explicitly pick one,
  // keep the campaign 100% pure tag-based and show only a quiet optional recovery link.
  if (!sourceId && !dismissed) {
    const top = suggestions[0];
    return (
      <div
        data-testid="prev-campaign-no-overlap-note"
        className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-sunken/40 px-3 py-2 text-2xs text-muted"
      >
        <span>
          {isTa
            ? `சமீபத்திய "${top.campaignName}" கேம்பெயினுடன் இந்தப் பார்வையாளர்களுக்கு பொதுவான நபர்கள் இல்லை — தேர்ந்தெடுத்த tag மட்டும் பயன்படுத்தப்படும்.`
            : `No overlap with recent campaign "${top.campaignName}" — your selected audience stays strictly filtered.`}
        </span>
        {top.counts.heldByGap + top.counts.heldBySoftRule > 0 && (
          <button
            type="button"
            onClick={() => {
              setManualOverride(true);
              setStrategy("ONLY_UNREACHED");
              setSourceId(top.campaignId);
            }}
            className="shrink-0 font-semibold text-brand-deep underline-offset-2 hover:underline"
          >
            {isTa
              ? `"${top.campaignName}"-ல் தவறிய ${top.counts.heldByGap + top.counts.heldBySoftRule} பேரை மீட்டெடு`
              : `Recover ${top.counts.heldByGap + top.counts.heldBySoftRule} skipped from "${top.campaignName}" instead`}
          </button>
        )}
      </div>
    );
  }

  if (dismissed) {
    return (
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => {
            const next = { ...dismissedIds };
            for (const s of suggestions) delete next[s.campaignId];
            setDismissedIds(next);
            writeDismissed(next);
            setDismissed(false);
            if (!sourceId && suggestions[0]) setSourceId(suggestions[0].campaignId);
          }}
          className="text-2xs font-medium text-muted underline-offset-2 hover:text-ink hover:underline"
        >
          {isTa
            ? `புறக்கணிக்கப்பட்ட சமீபத்திய கேம்பெயின் பரிந்துரையைக் காட்டு (${suggestions.length})`
            : `Show dismissed recent campaign suggestion (${suggestions.length})`}
        </button>
      </div>
    );
  }

  const currentSug = suggestions.find((s) => s.campaignId === sourceId) ?? suggestions[0];
  const counts = preview?.counts;
  const total = counts?.total ?? 0;
  const isAckValid = Boolean(
    preview &&
      (!preview.requiresRiskAck ||
        (acceptedFingerprint &&
          acceptedFingerprint === preview.audienceFingerprint &&
          (!acceptedImpactHash || acceptedImpactHash === preview.impactHash))),
  );

  const strategies: Array<{
    key: PreviousCampaignStrategy;
    titleEn: string;
    titleTa: string;
    descEn: string;
    descTa: string;
    count: number;
    badge?: string;
    tone?: "ok" | "warn" | "info";
    disabled?: boolean;
    disabledReason?: string | null;
  }> = [
    {
      key: "FRESH_AND_UNREACHED",
      titleEn: "Fresh + Skipped earlier only (Recommended)",
      titleTa: "புதியவர்கள் + முன்பு அனுப்பப்படாதவர்கள் மட்டும் (பரிந்துரைக்கப்பட்டது)",
      descEn: "Safest: zero repeat messaging within the gap window.",
      descTa: "மிகப் பாதுகாப்பானது: இடைவெளிக்குள் இருமுறை செய்தி போகாது.",
      count: preview?.strategyCounts.freshAndUnreached ?? 0,
      badge: isTa ? "பாதுகாப்பானது" : "Safest",
      tone: "ok",
    },
    {
      key: "COMBINE_ALL_ELIGIBLE",
      titleEn: "Combine all eligible on this new number",
      titleTa: "தகுதியுள்ள அனைவரையும் இந்த புதிய எண்ணில் இணைக்கவும்",
      descEn: preview?.combineBlockedReason
        ? preview.combineBlockedReason
        : `Includes contacts who got "${currentSug.campaignName}" earlier (impact confirmation required; 1/24h & 3/7d stay enforced).`,
      descTa: preview?.combineBlockedReason
        ? "உங்கள் கணக்கு PORTFOLIO விதியைப் பயன்படுத்துவதால் இது நிறுத்தப்பட்டுள்ளது."
        : `"${currentSug.campaignName}" பெற்றவர்களையும் சேர்க்கும் (தாக்க உறுதிப்படுத்தல் அவசியம்; 1/24h & 3/7d தொடரும்).`,
      count: preview?.strategyCounts.combineAllEligible ?? 0,
      badge: preview?.combineBlockedReason ? (isTa ? "பூட்டப்பட்டுள்ளது" : "Locked") : isTa ? "மிதமான அபாயம்" : "Risk ack",
      tone: "warn",
      disabled: Boolean(preview?.combineBlockedReason) || (preview?.counts.crossNumberRecent ?? 0) === 0,
      disabledReason: preview?.combineBlockedReason,
    },
    {
      key: "SPLIT_TWO_BATCHES",
      titleEn: "Split into 2 batches (Part 1 now + Part 2 Draft)",
      titleTa: "2 தொகுதிகளாகப் பிரி (பகுதி 1 இப்போது + பகுதி 2 வரைவு)",
      descEn: `Part 1 sends now (${preview?.strategyCounts.splitPart1 ?? 0}). Part 2 saves as a safe Draft for ${formatIST(preview?.unlocks.recommendedPart2At)}.`,
      descTa: `பகுதி 1 இப்போது (${preview?.strategyCounts.splitPart1 ?? 0}). பகுதி 2 ${formatIST(preview?.unlocks.recommendedPart2At)} அன்று வரைவாகச் சேமிக்கப்படும்.`,
      count: preview?.strategyCounts.splitPart1 ?? 0,
      badge: isTa ? "ஸ்மார்ட்" : "Balanced",
      tone: "info",
      disabled: (preview?.strategyCounts.splitPart2 ?? 0) === 0,
    },
    {
      key: "ONLY_UNREACHED",
      titleEn: `Only skipped/unreached from "${currentSug.campaignName}"`,
      titleTa: `"${currentSug.campaignName}"-ல் தவறியவர்கள் மட்டும்`,
      descEn: "Ignores current tag and recovers only reason-verified soft skips.",
      descTa: "இப்போதைய tag-ஐ விட்டுவிட்டு முன்பு அனுப்பப்படாதவர்களை மட்டும் மீட்டெடுக்கும்.",
      count: preview?.strategyCounts.onlyUnreached ?? 0,
      disabled: (preview?.strategyCounts.onlyUnreached ?? 0) === 0,
    },
  ];

  const handleChooseStrategy = (next: PreviousCampaignStrategy) => {
    setStrategy(next);
    if (next === "COMBINE_ALL_ELIGIBLE" && preview && preview.counts.crossNumberRecent > 0 && !preview.combineBlockedReason) {
      if (acceptedFingerprint !== preview.audienceFingerprint) {
        setRiskChecked(false);
        setRiskModalOpen(true);
      }
    }
  };

  const bestNextUnlockIso =
    preview?.unlocks.earliestFreqUnlockAt ??
    preview?.unlocks.recommendedPart2At ??
    preview?.unlocks.earliestCrossNumberUnlockAt ??
    null;

  return (
    <div
      data-testid="previous-campaign-card"
      className="space-y-3 rounded-panel border-2 border-brand/40 bg-gradient-to-br from-brand-soft/50 via-panel to-gold-soft/25 p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand text-ink shadow-sm">
            <Phone aria-hidden className="size-4 shrink-0" />
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-bold uppercase tracking-wider text-brand-deep">
              {isTa ? "சமீபத்திய கேம்பெயின் பரிந்துரை" : "Recent Campaign Recovery & Split"}
            </p>
            <p className="text-sm font-bold text-ink">
              {isTa
                ? `"${currentSug.campaignName}" · ${currentSug.daysAgo === 0 ? `${currentSug.hoursAgo} மணி முன்` : `${currentSug.daysAgo} நாள் முன்`} (${currentSug.senderLabel})`
                : `"${currentSug.campaignName}" · ${currentSug.daysAgo === 0 ? `${currentSug.hoursAgo}h ago` : `${currentSug.daysAgo}d ago`} from ${currentSug.senderLabel}`}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            const next = { ...dismissedIds, [currentSug.campaignId]: Date.now() + DISMISS_TTL_MS };
            setDismissedIds(next);
            writeDismissed(next);
            setDismissed(true);
            onPlanChange(null);
          }}
          className="inline-flex items-center gap-1 rounded-full border border-line bg-panel px-2.5 py-1 text-2xs font-medium text-muted hover:text-ink"
        >
          <X aria-hidden className="size-3" />
          {isTa ? "24h புறக்கணி" : "Ignore 24h"}
        </button>
      </div>

      {suggestions.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label htmlFor="prev-camp-select" className="font-medium text-ink-2">
            {isTa ? "ஒப்பிடும் கேம்பெயின்:" : "Compare against:"}
          </label>
          <select
            id="prev-camp-select"
            value={sourceId}
            onChange={(e) => {
              setSourceId(e.target.value);
              setAcceptedFingerprint(null);
              setAcceptedImpactHash(null);
            }}
            className="field max-w-sm py-1.5 text-xs font-semibold"
          >
            {suggestions.map((s) => (
              <option key={s.campaignId} value={s.campaignId}>
                {s.campaignName} ({s.daysAgo === 0 ? `${s.hoursAgo}h ago` : `${s.daysAgo}d ago`} · {s.senderLabel})
              </option>
            ))}
          </select>
        </div>
      )}

      {loadingPreview && !preview && (
        <p className="text-xs text-muted">{isTa ? "7-வழி பிரிப்பு கணக்கிடப்படுகிறது…" : "Computing 7-way disjoint split…"}</p>
      )}

      {preview && counts && (
        <>
          {/* 7-Way Disjoint Stacked Progress Bar */}
          {total > 0 && (
            <div className="space-y-1.5">
              <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-line">
                {counts.freshReady > 0 && <div className="h-full bg-emerald-500" style={{ width: `${(counts.freshReady / total) * 100}%` }} title={`Fresh: ${counts.freshReady}`} />}
                {counts.recoveredUnreached > 0 && <div className="h-full bg-sky-500" style={{ width: `${(counts.recoveredUnreached / total) * 100}%` }} title={`Skipped earlier: ${counts.recoveredUnreached}`} />}
                {counts.crossNumberRecent > 0 && <div className="h-full bg-amber-400" style={{ width: `${(counts.crossNumberRecent / total) * 100}%` }} title={`Cross-number recent: ${counts.crossNumberRecent}`} />}
                {counts.thisNumberCooldown > 0 && <div className="h-full bg-orange-500" style={{ width: `${(counts.thisNumberCooldown / total) * 100}%` }} title={`This number gap: ${counts.thisNumberCooldown}`} />}
                {counts.tenantFrequencyProtected > 0 && <div className="h-full bg-indigo-500" style={{ width: `${(counts.tenantFrequencyProtected / total) * 100}%` }} title={`Rolling 24h/7d limit: ${counts.tenantFrequencyProtected}`} />}
                {counts.metaProtected > 0 && <div className="h-full bg-purple-500" style={{ width: `${(counts.metaProtected / total) * 100}%` }} title={`Meta hold: ${counts.metaProtected}`} />}
                {counts.permanentlyExcluded > 0 && <div className="h-full bg-rose-500" style={{ width: `${(counts.permanentlyExcluded / total) * 100}%` }} title={`Excluded: ${counts.permanentlyExcluded}`} />}
              </div>
              <p className="tabular text-2xs text-muted">
                <b>{isTa ? "மொத்தம்" : "Total"} {total.toLocaleString("en-IN")}</b> ={" "}
                <span className="text-emerald-700 dark:text-emerald-400">{counts.freshReady} {isTa ? "புதிய" : "Fresh"}</span> +{" "}
                <span className="text-sky-700 dark:text-sky-400">{counts.recoveredUnreached} {isTa ? "தவறிய" : "Skipped"}</span> +{" "}
                <span className="text-amber-700 dark:text-amber-400">{counts.crossNumberRecent} {isTa ? "பழைய எண்" : "Old #"}</span> +{" "}
                <span className="text-orange-700 dark:text-orange-400">{counts.thisNumberCooldown} {isTa ? "இந்த எண் கேப்" : "This # gap"}</span> +{" "}
                <span className="text-indigo-700 dark:text-indigo-400">{counts.tenantFrequencyProtected} {isTa ? "24h/7d வரம்பு" : "Freq cap"}</span> +{" "}
                <span className="text-purple-700 dark:text-purple-400">{counts.metaProtected} Meta</span> +{" "}
                <span className="text-rose-700 dark:text-rose-400">{counts.permanentlyExcluded} {isTa ? "தடை" : "Blocked"}</span>
              </p>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted">
                {preview.unlocks.earliestMetaRetryAt && counts.metaDetail.held131049 > 0 && (
                  <span className="flex flex-wrap items-center gap-x-1 gap-y-0.5 leading-snug">
                    <Clock aria-hidden className="size-3 shrink-0 text-purple-600" />
                    <span>{isTa ? "131049 ஆரம்ப மறுமுயற்சி:" : "131049 earliest retry:"}</span>
                    <b className="text-ink">{formatHonestCountdown(preview.unlocks.earliestMetaRetryAt, Date.now(), isTa)}</b>
                    <Link href={`/dashboard/campaigns/${preview.sourceCampaign.id}`} className="underline text-brand-deep">
                      ({isTa ? "மூல கேம்பெயினில்" : "on original campaign"})
                    </Link>
                  </span>
                )}
                {counts.dormantSegmentCount > 0 && (
                  <span>
                    {isTa
                      ? `Dormant பிரிவு: ${counts.dormantSegmentCount} (win-back பிரச்சாரத்தில் மட்டும் பயன்படுத்தலாம்)`
                      : `Dormant segment: ${counts.dormantSegmentCount} (separate from permanent STOP)`}
                  </span>
                )}
                <span>
                  {isTa
                    ? `மதிப்பிடப்பட்ட Meta செலவு (GST உட்பட): ₹${preview.estimates.costNowInr.toLocaleString("en-IN")}`
                    : `Est. Meta charge (incl. 18% GST): ₹${preview.estimates.costNowInr.toLocaleString("en-IN")}`}
                </span>
              </div>
            </div>
          )}

          {/* Layer 1 Non-Bypassable Frequency Unlock Waves (1/24h & 3/7d) */}
          {counts.tenantFrequencyProtected > 0 && preview.unlocks.earliestFreqUnlockAt && (
            <div
              data-testid="freq-unlock-wave-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-indigo-300/70 bg-indigo-50/60 px-3 py-2 text-xs dark:border-indigo-800/60 dark:bg-indigo-950/25"
            >
              <div className="min-w-0 space-y-0.5">
                <p className="font-semibold text-indigo-900 dark:text-indigo-200">
                  {isTa
                    ? `${counts.tenantFrequencyProtected} பேர் 1/24h–3/7d பாதுகாப்பு வரம்பில் உள்ளனர் (மீற முடியாது)`
                    : `${counts.tenantFrequencyProtected} contact${counts.tenantFrequencyProtected === 1 ? "" : "s"} protected by 1/24h–3/7d limit (non-bypassable)`}
                </p>
                <p className="text-2xs text-indigo-800/80 dark:text-indigo-300/80">
                  {isTa
                    ? `அன்லாக் மதிப்பீடு: ${formatIST(preview.unlocks.earliestFreqUnlockAt)} IST (இறுதி Meta விநியோகம் உத்தரவாதமில்லை)`
                    : `Estimated eligible from ${formatIST(preview.unlocks.earliestFreqUnlockAt)} IST (final Meta delivery is not guaranteed)`}
                </p>
              </div>
              {onApplySchedule && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => onApplySchedule(preview.unlocks.earliestFreqUnlockAt!)}
                >
                  <CalendarIcon aria-hidden className="size-3.5 shrink-0" />
                  {isTa ? "அன்லாக் நேரத்தில் திட்டமிடு" : "Schedule at unlock"}
                </Button>
              )}
            </div>
          )}

          {/* Live Cross-Campaign Ripple & Same-Offer Repeat Notice (Level 2 / Level 3) */}
          {(preview.sameTemplateRepeatCount > 0 || preview.overlappingCampaigns.length > 0) && (
            <div className="space-y-1 rounded-control border border-amber-300/70 bg-amber-50/50 px-3 py-2 text-2xs dark:border-amber-800/50 dark:bg-amber-950/20">
              {preview.sameTemplateRepeatCount > 0 && (
                <p className="font-medium text-amber-900 dark:text-amber-200">
                  {isTa
                    ? `ஒரே சலுகை / டெம்ப்ளேட் திரும்ப: ${preview.sameTemplateRepeatCount} பேர் கடந்த 14 நாட்களில் இதே சலுகையைப் பெற்றுள்ளனர்.`
                    : `Same offer / template repeat: ${preview.sameTemplateRepeatCount} contact${preview.sameTemplateRepeatCount === 1 ? "" : "s"} already received this offer within 14 days.`}
                </p>
              )}
              {preview.overlappingCampaigns.slice(0, 2).map((ov) => (
                <p key={ov.campaignId} className="text-muted">
                  {isTa
                    ? `பிற கேம்பெயின் தாக்கம் — "${ov.campaignName}": ${ov.totalEligible} → ${ov.projectedAfter} (${ov.overlapCount} பேர் பொதுவானவர்கள்)`
                    : `Live ripple on "${ov.campaignName}": ${ov.totalEligible} → ${ov.projectedAfter} (${ov.overlapCount} overlapping)`}
                </p>
              ))}
            </div>
          )}

          {/* 4 Strategy Radio Cards */}
          <div className="space-y-2" role="radiogroup" aria-label={isTa ? "பல-எண் உத்தி" : "Multi-number strategy"}>
            {strategies.map((st) => {
              const checked = strategy === st.key;
              return (
                <label
                  key={st.key}
                  className={cn(
                    "flex items-start justify-between gap-3 rounded-control border p-2.5 text-xs transition",
                    st.disabled
                      ? "cursor-not-allowed border-line bg-sunken/40 opacity-60"
                      : checked
                        ? "cursor-pointer border-brand bg-brand-soft/45 ring-1 ring-brand/30"
                        : "cursor-pointer border-line bg-panel hover:border-brand/50",
                  )}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <input
                      type="radio"
                      name="previousCampaignStrategy"
                      disabled={st.disabled}
                      checked={checked}
                      onChange={() => handleChooseStrategy(st.key)}
                      className="mt-0.5 text-brand focus:ring-brand"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-ink">{isTa ? st.titleTa : st.titleEn}</span>
                        {st.badge && <span className={`pill ${st.tone ?? "mute"}`}>{st.badge}</span>}
                      </div>
                      <p className="mt-0.5 text-2xs text-muted">{isTa ? st.descTa : st.descEn}</p>
                    </div>
                  </div>
                  <span className="tabular shrink-0 font-bold text-ink">{st.count.toLocaleString("en-IN")}</span>
                </label>
              );
            })}
          </div>

          {strategy === "SPLIT_TWO_BATCHES" && preview.strategyCounts.splitPart2 > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-control border border-sky-300/60 bg-sky-50/40 px-3 py-2 text-xs dark:border-sky-800/50 dark:bg-sky-950/20">
              <label htmlFor="part2-dt" className="font-medium text-ink">
                {isTa ? "பகுதி 2 வரைவு நேரம் (IST):" : "Part 2 Draft time (IST):"}
              </label>
              <input
                id="part2-dt"
                type="datetime-local"
                value={splitSecondRunAt}
                onChange={(e) => setSplitSecondRunAt(e.target.value)}
                className="field py-1 text-xs"
              />
              <span className="text-2xs text-muted">
                {isTa
                  ? `(${preview.strategyCounts.splitPart2} பேர் · அமைதி நேரத்திற்கு வெளியே)`
                  : `(${preview.strategyCounts.splitPart2} contacts · snapped outside quiet hours)`}
              </span>
            </div>
          )}

          {preview.requiresRiskAck && !isAckValid && (
            <Callout tone="warning">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-1.5 font-medium">
                  <AlertCircle aria-hidden className="size-4 shrink-0" />
                  {strategy === "COMBINE_ALL_ELIGIBLE"
                    ? isTa
                      ? `${counts.crossNumberRecent} பேருக்கு பழைய எண்ணில் சமீபத்தில் செய்தி சென்றுள்ளது — தொடர உறுதிப்படுத்தல் தேவை.`
                      : `Impact confirmation required before sending to ${counts.crossNumberRecent} cross-number recent contacts.`
                    : isTa
                      ? "ஒரே சலுகை / பிற கேம்பெயின் தாக்கம் உள்ளது — தொடர உறுதிப்படுத்தல் தேவை."
                      : "Same-offer repeat or competing campaign overlap detected — review & confirm before saving."}
                </span>
                <Button size="sm" variant="primary" onClick={() => setRiskModalOpen(true)}>
                  {isTa ? "தாக்கத்தைச் சரிபார்த்து உறுதிப்படுத்து" : "Review Impact & Confirm"}
                </Button>
              </div>
            </Callout>
          )}

          {preview.requiresRiskAck && isAckValid && (
            <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 aria-hidden className="size-4 shrink-0" />
              {isTa
                ? "தாக்க உறுதிப்படுத்தல் பதிவானது (STOP, opt-in, 131049/130472, 1/24h & 3/7d வரம்புகள் தொடர்ந்து செயல்படும்)."
                : "Impact receipt acknowledged (bound to this exact audience, sender, template, overlaps & schedule)."}
            </p>
          )}

          {/* Guided 3-Choice Impact Receipt & Risk Confirmation Modal (Upgraded Visual Design) */}
          <Sheet
            open={riskModalOpen}
            onClose={() => setRiskModalOpen(false)}
            title={
              strategy === "COMBINE_ALL_ELIGIBLE"
                ? isTa ? RISK_MODAL_COPY.ta.title : RISK_MODAL_COPY.en.title
                : isTa ? RISK_MODAL_COPY.ta.directTitle : RISK_MODAL_COPY.en.directTitle
            }
            className="sm:max-w-xl"
            footer={
              <div className="w-full space-y-2.5" data-testid="impact-receipt-sticky-footer">
                <label
                  htmlFor="persona-a-impact-ack"
                  className="flex items-start gap-2.5 rounded-control border-2 border-amber-400/75 bg-amber-50/60 px-3 py-2 text-xs cursor-pointer dark:bg-amber-950/30"
                >
                  <input
                    id="persona-a-impact-ack"
                    type="checkbox"
                    checked={riskChecked}
                    onChange={(e) => setRiskChecked(e.target.checked)}
                    className="mt-0.5 shrink-0 text-brand focus:ring-brand"
                  />
                  <span className="leading-snug font-medium text-ink">
                    {isTa ? RISK_MODAL_COPY.ta.checkbox : RISK_MODAL_COPY.en.checkbox}
                  </span>
                </label>
                <div className="flex w-full flex-wrap items-center justify-between gap-2">
                  <span className="text-2xs text-muted">
                    {isTa ? "அனைத்து பாதுகாப்பு வரம்புகளும் பதிவாகும்" : "Audit-logged · Zero raw phone numbers stored"}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" onClick={() => setRiskModalOpen(false)}>
                      {isTa ? "ரத்து செய்" : "Cancel"}
                    </Button>
                    <Button
                      variant="primary"
                      disabled={!riskChecked}
                      onClick={() => {
                        if (preview) {
                          setAcceptedFingerprint(preview.audienceFingerprint);
                          setAcceptedImpactHash(preview.impactHash);
                        }
                        setRiskModalOpen(false);
                      }}
                    >
                      {isTa ? "உறுதிப்படுத்தித் தொடர்" : "Acknowledge & Continue"}
                    </Button>
                  </div>
                </div>
              </div>
            }
          >
            <div className="space-y-3 text-sm" data-testid="impact-receipt-modal-body">
              {/* Visual 3-KPI Snapshot Header */}
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-control border border-emerald-300/60 bg-emerald-50/70 px-2 py-2 dark:border-emerald-800/60 dark:bg-emerald-950/25">
                  <p className="text-[11px] font-medium text-emerald-800 dark:text-emerald-300">
                    {isTa ? "இப்போது அனுப்பத் தகுதி" : "Eligible to send now"}
                  </p>
                  <p className="tabular mt-0.5 text-lg font-extrabold text-emerald-700 dark:text-emerald-400">
                    {counts.sendableNow.toLocaleString("en-IN")}
                  </p>
                  <p className="text-[10px] leading-tight text-emerald-800/80 dark:text-emerald-300/80">
                    {isTa ? "நேரடி WhatsApp விநியோகம்" : "Live WhatsApp delivery"}
                  </p>
                </div>
                <div className="rounded-control border border-indigo-300/60 bg-indigo-50/70 px-2 py-2 dark:border-indigo-800/60 dark:bg-indigo-950/25">
                  <p className="text-[11px] font-medium text-indigo-800 dark:text-indigo-300">
                    {isTa ? "தானாகப் பாதுகாப்பு" : "Auto-Protected"}
                  </p>
                  <p className="tabular mt-0.5 text-lg font-extrabold text-indigo-700 dark:text-indigo-400">
                    {(counts.tenantFrequencyProtected + counts.metaProtected + counts.permanentlyExcluded).toLocaleString("en-IN")}
                  </p>
                  <p className="text-[10px] leading-tight text-indigo-800/80 dark:text-indigo-300/80">
                    {isTa ? "1/24h–3/7d · Meta · STOP" : "1/24h–3/7d · Meta · STOP"}
                  </p>
                </div>
                <div className="rounded-control border border-amber-300/70 bg-amber-50/70 px-2 py-2 dark:border-amber-800/60 dark:bg-amber-950/25">
                  <p className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                    {isTa ? "மதிப்பீட்டு செலவு" : "Est. Spend"}
                  </p>
                  <p className="tabular mt-0.5 text-lg font-extrabold text-amber-800 dark:text-amber-300">
                    ₹{preview.estimates.costNowInr.toLocaleString("en-IN")}
                  </p>
                  <p className="text-[10px] leading-tight text-amber-800/80 dark:text-amber-300/80">
                    {isTa ? "18% GST உட்பட" : "Incl. 18% GST"}
                  </p>
                </div>
              </div>

              {/* Why We Are Warning */}
              <Callout tone="warning">
                <div className="flex items-start gap-2">
                  <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <div className="space-y-1 text-xs leading-relaxed">
                    <p className="font-semibold text-ink">
                      {isTa ? "இதை அனுப்பினால் என்ன நடக்கும்?" : "What happens if you proceed now?"}
                    </p>
                    <p>{isTa ? RISK_MODAL_COPY.ta.warning : RISK_MODAL_COPY.en.warning}</p>
                  </div>
                </div>
              </Callout>

              {/* Guided Safer Alternatives inside the Modal (A: Schedule at unlock, B: Split waves) */}
              {(onApplySchedule && bestNextUnlockIso) || preview.strategyCounts.splitPart2 > 0 ? (
                <div className="space-y-2 rounded-control border border-emerald-300/70 bg-gradient-to-r from-emerald-50/70 to-sky-50/50 p-2.5 text-xs dark:border-emerald-800/60 dark:from-emerald-950/25 dark:to-sky-950/20">
                  <p className="font-bold text-emerald-900 dark:text-emerald-200">
                    {isTa ? "பாதுகாப்பான மாற்று வழிகள் (பரிந்துரைக்கப்பட்டது)" : "Safer alternatives (Recommended)"}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {onApplySchedule && bestNextUnlockIso && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setStrategy("FRESH_AND_UNREACHED");
                          onApplySchedule(bestNextUnlockIso);
                          setRiskModalOpen(false);
                        }}
                      >
                        <CalendarIcon aria-hidden className="size-3.5 shrink-0" />
                        {isTa
                          ? `A. அன்லாக் நேரத்தில் திட்டமிடு (${formatIST(bestNextUnlockIso)})`
                          : `A. Schedule at unlock (${formatIST(bestNextUnlockIso)})`}
                      </Button>
                    )}
                    {preview.strategyCounts.splitPart2 > 0 && strategy !== "SPLIT_TWO_BATCHES" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setStrategy("SPLIT_TWO_BATCHES");
                          setRiskModalOpen(false);
                        }}
                      >
                        {isTa
                          ? `B. 2 தொகுதிகளாகப் பிரி (${preview.strategyCounts.splitPart1} + ${preview.strategyCounts.splitPart2})`
                          : `B. Split into 2 waves (${preview.strategyCounts.splitPart1} + ${preview.strategyCounts.splitPart2})`}
                      </Button>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Exact Impact Receipt Breakdown (2-Column Grid on sm+ for compactness) */}
              <div className="rounded-control border border-line bg-panel overflow-hidden text-xs">
                <div className="border-b border-line bg-sunken/50 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-muted">
                  {isTa ? "விரிவான தாக்க ரசீது (Impact Receipt)" : "Detailed Impact Receipt"}
                </div>
                <div className="divide-y divide-line px-3">
                  <div className="flex justify-between gap-2 py-1.5">
                    <span className="text-muted">{isTa ? "மூல கேம்பெயின் & எண்:" : "Previous campaign & sender:"}</span>
                    <span className="text-right font-semibold text-ink">
                      {preview.sourceCampaign.name} · <span className="text-muted">{preview.sourceCampaign.senderLabel}</span>
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 py-2 sm:grid-cols-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{isTa ? "பல-எண் சமீபத்தியோர்:" : "Cross-number recent:"}</span>
                      <span className="tabular font-bold text-amber-700 dark:text-amber-400">
                        {counts.crossNumberRecent.toLocaleString("en-IN")}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{isTa ? "ஒரே சலுகை (14d):" : "Same offer repeat (14d):"}</span>
                      <span className={cn("tabular font-bold", preview.sameTemplateRepeatCount > 0 ? "text-amber-700 dark:text-amber-400" : "text-ink")}>
                        {preview.sameTemplateRepeatCount.toLocaleString("en-IN")}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{isTa ? "7-நாள் எச்சரிக்கை (2–3):" : "7-day caution (2–3):"}</span>
                      <span className="tabular font-semibold text-ink">{counts.frequencyCautionCount.toLocaleString("en-IN")}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted">{isTa ? "கணக்குத் திறன் (மதிப்பீடு):" : "Est. portfolio cap left:"}</span>
                      <span className="tabular font-semibold text-ink">
                        {preview.effectiveSender.portfolioLeft === null ? "Unlimited (est.)" : preview.effectiveSender.portfolioLeft.toLocaleString("en-IN")}
                      </span>
                    </div>
                  </div>
                  {preview.overlappingCampaigns.length > 0 && (
                    <div className="py-2 space-y-1">
                      <div className="font-medium text-ink">{isTa ? "பிற திட்டமிட்ட கேம்பெயின்களில் லைவ் தாக்கம்:" : "Live ripple on other scheduled campaigns:"}</div>
                      <div className="space-y-1 text-2xs font-medium text-ink">
                        {preview.overlappingCampaigns.slice(0, 3).map((ov) => (
                          <div key={ov.campaignId} className="flex items-center justify-between gap-2 rounded bg-sunken/60 px-2 py-1">
                            <span className="truncate">{ov.campaignName}</span>
                            <span className="tabular shrink-0 font-bold text-amber-700 dark:text-amber-400">
                              {ov.totalEligible} → {ov.projectedAfter} (-{ov.overlapCount})
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Always-Locked Safety Invariants Strip */}
              <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-line bg-sunken/40 px-3 py-2 text-[11px] text-muted">
                <span className="font-semibold text-ink">
                  {isTa ? "எப்போதும் பூட்டப்பட்ட பாதுகாப்புகள்:" : "Always enforced (cannot bypass):"}
                </span>
                <span className="pill mute">STOP / Opt-in</span>
                <span className="pill mute">1/24h &amp; 3/7d</span>
                <span className="pill mute">Meta 131049 / 130472</span>
                <span className="pill mute">GREEN Health</span>
              </div>
            </div>
          </Sheet>
        </>
      )}
    </div>
  );
}
