"use client";

import { useEffect, useState } from "react";
import Link from "@/components/intent-link";
import { AlertCircle, CheckCircle2, Clock, Phone, ShieldAlert, X } from "@/components/icons";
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

export type ActiveRecoveryPlan = {
  sourceCampaignId: string;
  strategy: PreviousCampaignStrategy;
  splitSecondRunAt?: string;
  riskAck?: {
    accepted: boolean;
    audienceFingerprint: string;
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
 * Decision & Risk-Confirmation Surface inside /dashboard/campaigns/new (Surface 3).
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
  onPlanChange: (plan: ActiveRecoveryPlan | null) => void;
}) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";

  const [suggestions, setSuggestions] = useState<RecentCampaignSuggestion[]>([]);
  const [dismissed, setDismissed] = useState(false);
  const [sourceId, setSourceId] = useState<string>(initialFromCampaignId ?? "");
  // Default strictly to the safest strategy: FRESH_AND_UNREACHED (never pre-checks cross-number sends!).
  const [strategy, setStrategy] = useState<PreviousCampaignStrategy>(initialStrategy ?? "FRESH_AND_UNREACHED");
  const [preview, setPreview] = useState<CombinedSplitPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [splitSecondRunAt, setSplitSecondRunAt] = useState<string>("");

  // Risk Modal state bound to exact server-computed audienceFingerprint
  const [riskModalOpen, setRiskModalOpen] = useState(false);
  const [riskChecked, setRiskChecked] = useState(false);
  const [acceptedFingerprint, setAcceptedFingerprint] = useState<string | null>(null);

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
      if (rows.length > 0 && !sourceId && !dismissed) {
        const preferred = initialFromCampaignId && rows.some((r) => r.campaignId === initialFromCampaignId)
          ? initialFromCampaignId
          : rows[0].campaignId;
        setSourceId(preferred);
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
      // Automatically invalidate acceptance if fingerprint changed!
      const isAckValid =
        !res.requiresRiskAck ||
        (acceptedFingerprint !== null && acceptedFingerprint === res.audienceFingerprint);
      onPlanChange({
        sourceCampaignId: sourceId,
        strategy,
        splitSecondRunAt: splitSecondRunAt ? new Date(`${splitSecondRunAt}:00+05:30`).toISOString() : res.unlocks.recommendedPart2At ?? undefined,
        riskAck: res.requiresRiskAck && isAckValid
          ? {
              accepted: true,
              audienceFingerprint: res.audienceFingerprint,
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
  }, [prevKey, dismissed, acceptedFingerprint, splitSecondRunAt]);

  if (dismissed || !suggestions.length) return null;

  const currentSug = suggestions.find((s) => s.campaignId === sourceId) ?? suggestions[0];
  const counts = preview?.counts;
  const total = counts?.total ?? 0;
  const isAckValid = Boolean(
    preview && (!preview.requiresRiskAck || (acceptedFingerprint && acceptedFingerprint === preview.audienceFingerprint)),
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
        : `Includes contacts who got "${currentSug.campaignName}" earlier (risk confirmation required).`,
      descTa: preview?.combineBlockedReason
        ? "உங்கள் கணக்கு PORTFOLIO விதியைப் பயன்படுத்துவதால் இது நிறுத்தப்பட்டுள்ளது."
        : `"${currentSug.campaignName}" பெற்றவர்களையும் சேர்க்கும் (அபாய உறுதிப்படுத்தல் அவசியம்).`,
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
                ? `"${currentSug.campaignName}" · ${currentSug.daysAgo === 0 ? "இன்று" : `${currentSug.daysAgo} நாள் முன்`} (${currentSug.senderLabel})`
                : `"${currentSug.campaignName}" · ${currentSug.daysAgo === 0 ? `${currentSug.hoursAgo}h ago` : `${currentSug.daysAgo}d ago`} from ${currentSug.senderLabel}`}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            setDismissed(true);
            onPlanChange(null);
          }}
          className="inline-flex items-center gap-1 rounded-full border border-line bg-panel px-2.5 py-1 text-2xs font-medium text-muted hover:text-ink"
        >
          <X aria-hidden className="size-3" />
          {isTa ? "புறக்கணி" : "Ignore"}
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
                        {st.badge && (
                          <span className={`pill ${st.tone ?? "mute"}`}>{st.badge}</span>
                        )}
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

          {strategy === "COMBINE_ALL_ELIGIBLE" && preview.requiresRiskAck && !isAckValid && (
            <Callout tone="warning">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-1.5 font-medium">
                  <AlertCircle aria-hidden className="size-4 shrink-0" />
                  {isTa
                    ? `${counts.crossNumberRecent} பேருக்கு பழைய எண்ணில் சமீபத்தில் செய்தி சென்றுள்ளது — தொடர உறுதிப்படுத்தல் தேவை.`
                    : `Risk confirmation required before sending to ${counts.crossNumberRecent} cross-number recent contacts.`}
                </span>
                <Button size="sm" variant="primary" onClick={() => setRiskModalOpen(true)}>
                  {isTa ? "அபாயத்தைச் சரிபார்த்து உறுதிப்படுத்து" : "Review & Confirm Risk"}
                </Button>
              </div>
            </Callout>
          )}

          {strategy === "COMBINE_ALL_ELIGIBLE" && preview.requiresRiskAck && isAckValid && (
            <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 aria-hidden className="size-4 shrink-0" />
              {isTa
                ? "அபாய உறுதிப்படுத்தல் பதிவானது (STOP, opt-in, 131049/130472, 24h/7d வரம்புகள் தொடர்ந்து செயல்படும்)."
                : "Cross-number risk acknowledged (bound to this exact audience, sender, template & schedule)."}
            </p>
          )}

          {/* Explicit Risk Confirmation Modal */}
          <Sheet
            open={riskModalOpen}
            onClose={() => setRiskModalOpen(false)}
            title={isTa ? RISK_MODAL_COPY.ta.title : RISK_MODAL_COPY.en.title}
            className="sm:max-w-lg"
            footer={
              <div className="flex w-full justify-end gap-2">
                <Button variant="secondary" onClick={() => setRiskModalOpen(false)}>
                  {isTa ? "ரத்து செய்" : "Cancel"}
                </Button>
                <Button
                  variant="primary"
                  disabled={!riskChecked}
                  onClick={() => {
                    if (preview) setAcceptedFingerprint(preview.audienceFingerprint);
                    setRiskModalOpen(false);
                  }}
                >
                  {isTa ? "உறுதிப்படுத்தித் தொடர்" : "Acknowledge & Continue"}
                </Button>
              </div>
            }
          >
            <div className="space-y-3 text-sm">
              <Callout tone="warning">
                <div className="flex items-start gap-2">
                  <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                  <p className="text-xs leading-relaxed">
                    {isTa ? RISK_MODAL_COPY.ta.warning : RISK_MODAL_COPY.en.warning}
                  </p>
                </div>
              </Callout>
              <dl className="divide-y divide-line rounded-control border border-line bg-panel p-3 text-xs">
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "முந்தைய கேம்பெயின்:" : "Previous campaign:"}</dt>
                  <dd className="font-semibold text-ink">{preview.sourceCampaign.name}</dd>
                </div>
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "முன்பு அனுப்பிய எண்:" : "Previous sender:"}</dt>
                  <dd className="font-semibold text-ink">{preview.sourceCampaign.senderLabel}</dd>
                </div>
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "பாதிக்கப்படும் நபர்கள்:" : "Cross-number contacts:"}</dt>
                  <dd className="tabular font-bold text-amber-700 dark:text-amber-400">
                    {counts.crossNumberRecent.toLocaleString("en-IN")}
                  </dd>
                </div>
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "7-நாள் எச்சரிக்கை (2–3 செய்திகள்):" : "7-day caution (2–3 touches):"}</dt>
                  <dd className="tabular font-semibold text-ink">{counts.frequencyCautionCount.toLocaleString("en-IN")}</dd>
                </div>
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "மதிப்பிடப்பட்ட Meta செலவு:" : "Est. Meta charge (incl. GST):"}</dt>
                  <dd className="tabular font-semibold text-ink">₹{preview.estimates.costNowInr.toLocaleString("en-IN")}</dd>
                </div>
                <div className="flex justify-between py-1.5">
                  <dt className="text-muted">{isTa ? "கணக்குத் திறன் (Portfolio):" : "Est. portfolio cap left:"}</dt>
                  <dd className="tabular font-semibold text-ink">
                    {preview.effectiveSender.portfolioLeft === null ? "Unlimited" : preview.effectiveSender.portfolioLeft.toLocaleString("en-IN")}
                  </dd>
                </div>
              </dl>
              <label className="flex items-start gap-2.5 rounded-control border border-amber-400/60 bg-amber-50/40 p-3 text-xs cursor-pointer dark:bg-amber-950/20">
                <input
                  type="checkbox"
                  checked={riskChecked}
                  onChange={(e) => setRiskChecked(e.target.checked)}
                  className="mt-0.5 text-brand focus:ring-brand"
                />
                <span className="leading-relaxed text-ink">
                  {isTa ? RISK_MODAL_COPY.ta.checkbox : RISK_MODAL_COPY.en.checkbox}
                </span>
              </label>
            </div>
          </Sheet>
        </>
      )}
    </div>
  );
}
