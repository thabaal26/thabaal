"use client";

import Link from "@/components/intent-link";
import { ArrowRight, CheckCircle2, Clock, Phone, ShieldAlert } from "@/components/icons";
import { Badge, Card, CardHeader } from "@/components/ui";
import { useLanguage } from "@/lib/i18n/context";
import {
  formatHonestCountdown,
  type RecentCampaignSuggestion,
  type SenderAffinityCandidate,
} from "@/lib/previous-campaign-planner-shared";

/**
 * Operational recovery & ranked sender-affinity panel on /dashboard/campaigns/[id] (Surface 2).
 */
export function CampaignRecoveryPanel({
  campaignId,
  summary,
  senders,
  canManage,
}: {
  campaignId: string;
  summary: RecentCampaignSuggestion;
  senders: SenderAffinityCandidate[];
  canManage: boolean;
}) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  const isCooldownActive = summary.suggestionState === "ACTIVE_COOLDOWN";
  const recoverable = isCooldownActive ? summary.counts.heldByGap + summary.counts.heldBySoftRule : 0;
  const retryCountdown = formatHonestCountdown(summary.earliestRetry131049At, Date.now(), isTa);
  const healthyAlt = senders.find((s) => s.isHealthyForMarketing && s.id !== summary.senderId) ?? null;

  if (!recoverable && !summary.counts.meta131049 && !summary.counts.otherFailed && senders.length <= 1) return null;

  const reasonLabel = (tag: SenderAffinityCandidate["reasonTag"]) => {
    if (isTa) {
      return {
        established: "வழக்கமான எண்",
        healthy_same_waba: "GREEN · அதே WABA",
        healthy_other_waba: "GREEN · வேறு WABA",
        needs_sync: "Sync தேவை",
        unhealthy: "நிறுத்தம் (தரம்)",
        capped: "இன்றைய வரம்பு முடிந்தது",
      }[tag];
    }
    return {
      established: "Established",
      healthy_same_waba: "GREEN · Same WABA",
      healthy_other_waba: "GREEN · Other WABA",
      needs_sync: "Needs Sync",
      unhealthy: "Paused (Health)",
      capped: "Daily cap reached",
    }[tag];
  };

  return (
    <Card className="card-3d mt-4 sm:mt-6" data-testid="campaign-recovery-panel">
      <CardHeader
        tone="brand"
        icon={<Phone aria-hidden className="size-4 shrink-0" />}
        title={isTa ? "பல-எண் மீட்பு & அடுத்த படிகள்" : "Multi-Number Recovery & Next Steps"}
        description={
          isTa
            ? `மூல எண்: ${summary.senderLabel} · கடந்த ரன்னில் உள்ள தொடர்புகளின் துல்லியமான பிரிப்பு (கணக்கு அளவிலான Meta வரம்பு அனைத்து எண்களுக்கும் பொதுவானது).`
            : `Original sender: ${summary.senderLabel} · Disjoint outcomes from the latest run (Meta portfolio limits are shared across numbers).`
        }
        action={
          canManage && recoverable > 0 ? (
            summary.existingRecoveryDraftId &&
            (summary.existingRecoveryStatus === "DRAFTED" || summary.existingRecoveryStatus === "SCHEDULED") ? (
              <Link
                href={`/dashboard/campaigns/${encodeURIComponent(summary.existingRecoveryDraftId)}`}
                className="btn sm primary"
              >
                {summary.existingRecoveryStatus === "SCHEDULED"
                  ? isTa ? "திட்டமிட்ட மீட்பைத் திற" : "Open scheduled recovery"
                  : isTa ? "மீட்பு வரைவைத் திற" : "Open recovery draft"}
                <ArrowRight aria-hidden className="size-3.5 shrink-0" />
              </Link>
            ) : (
              <Link
                href={`/dashboard/campaigns/new?fromCampaign=${encodeURIComponent(campaignId)}&bucket=HELD_GAP${healthyAlt ? `&sender=${encodeURIComponent(healthyAlt.id)}` : ""}`}
                className="btn sm primary"
              >
                {isTa
                  ? healthyAlt
                    ? `${healthyAlt.label.split(" · ")[0]} மூலம் மீட்டெடு`
                    : "மீட்பு கேம்பெயின் உருவாக்கு"
                  : healthyAlt
                    ? `Recover ${recoverable.toLocaleString("en-IN")} on ${healthyAlt.label.split(" · ")[0]}`
                    : `Create recovery campaign (${recoverable.toLocaleString("en-IN")})`}
                <ArrowRight aria-hidden className="size-3.5 shrink-0" />
              </Link>
            )
          ) : !isCooldownActive && summary.gapHours > 0 ? (
            <Badge tone="green">
              {isTa
                ? `${summary.gapHours}h கேப் முடிந்தது · மூல எண் தயார்`
                : `${summary.gapHours}h gap expired · original number ready`}
            </Badge>
          ) : undefined
        }
      />

      <div className="space-y-4 p-4 sm:p-5">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="rounded-control border border-emerald-200 bg-emerald-50/70 p-2.5 dark:border-emerald-900/50 dark:bg-emerald-950/20">
            <p className="text-2xs font-medium text-emerald-800 dark:text-emerald-300">
              {isTa ? "சென்றடைந்தவை" : "Reached"}
            </p>
            <p className="tabular mt-0.5 text-lg font-bold text-emerald-700 dark:text-emerald-400">
              {summary.counts.reachedOnPrev.toLocaleString("en-IN")}
            </p>
          </div>
          <div className="rounded-control border border-sky-200 bg-sky-50/70 p-2.5 dark:border-sky-900/50 dark:bg-sky-950/20">
            <p className="text-2xs font-medium text-sky-800 dark:text-sky-300">
              {isTa ? "மீட்டெடுக்கக்கூடியவை" : "Recoverable Skips"}
            </p>
            <p className="tabular mt-0.5 text-lg font-bold text-sky-700 dark:text-sky-400">
              {recoverable.toLocaleString("en-IN")}
            </p>
          </div>
          <div className="rounded-control border border-purple-200 bg-purple-50/70 p-2.5 dark:border-purple-900/50 dark:bg-purple-950/20">
            <p className="text-2xs font-medium text-purple-800 dark:text-purple-300">
              {isTa ? "Meta நிறுத்தியவை (131049/130472)" : "Meta Hold (131049 / 130472)"}
            </p>
            <p className="tabular mt-0.5 text-lg font-bold text-purple-700 dark:text-purple-400">
              {(summary.counts.meta131049 + summary.counts.meta130472).toLocaleString("en-IN")}
            </p>
          </div>
          <div className="rounded-control border border-rose-200 bg-rose-50/70 p-2.5 dark:border-rose-900/50 dark:bg-rose-950/20">
            <p className="text-2xs font-medium text-rose-800 dark:text-rose-300">
              {isTa ? "நிரந்தரத் தடை / பிற தோல்வி" : "Blocked / Other Failed"}
            </p>
            <p className="tabular mt-0.5 text-lg font-bold text-rose-700 dark:text-rose-400">
              {(summary.counts.permanentlyBlocked + summary.counts.otherFailed).toLocaleString("en-IN")}
            </p>
            {summary.counts.otherFailed > 0 && (
              <p className="text-2xs text-rose-700/80 dark:text-rose-300/80">
                {isTa ? `பிற Meta பிழைகள்: ${summary.counts.otherFailed}` : `Other Meta errors: ${summary.counts.otherFailed}`}
              </p>
            )}
          </div>
        </div>

        {summary.counts.meta131049 > 0 && (
          <div className="flex items-start gap-2.5 rounded-control border border-purple-300/60 bg-purple-50/50 p-3 text-xs dark:border-purple-800/50 dark:bg-purple-950/20">
            <Clock aria-hidden className="mt-0.5 size-4 shrink-0 text-purple-600" />
            <div className="space-y-0.5">
              <p className="font-semibold text-ink">
                {summary.retryReady131049Count > 0
                  ? isTa
                    ? `${summary.retryReady131049Count.toLocaleString("en-IN")} Meta 131049 செய்திகள் மறுஆய்வுக்குத் தயார்`
                    : `${summary.retryReady131049Count.toLocaleString("en-IN")} Meta 131049 message(s) ready for retry review`
                  : isTa
                    ? `Meta 131049: ஆரம்ப பரிந்துரைக்கப்பட்ட மறுமுயற்சி ${retryCountdown ?? "24 மணி நேரத்திற்குப் பின்"}`
                    : `Meta 131049: Earliest recommended retry ${retryCountdown ?? "after 24 hours"}`}
              </p>
              <p className="text-muted">
                {isTa
                  ? "Meta மீண்டும் நிராகரிக்க வாய்ப்புள்ளது. எண்ணை மாற்றுவதால் 131049 கட்டுப்பாட்டைத் தவிர்க்க முடியாது; கீழே உள்ள 'Why messages failed' பிரிவில் மூல எண்ணிலிருந்து ஒருமுறை மட்டும் முயற்சிக்கலாம்."
                  : "Meta may still reject the next attempt. Switching numbers does not bypass 131049; use the single retry button under 'Why messages failed' pinned to the original sender."}
              </p>
            </div>
          </div>
        )}

        {senders.length > 1 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted">
                {isTa ? "பரிந்துரைக்கப்படும் எண்கள் (தரம் & தொடர்பு அடிப்படையில்)" : "Ranked Senders (By Health & Affinity)"}
              </h4>
              <span className="text-2xs text-muted">
                {isTa
                  ? "Meta portfolio வரம்பு அனைத்து எண்களுக்கும் பொதுவானது"
                  : "Meta portfolio limit is shared (not multiplied × number count)"}
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {senders.slice(0, 6).map((s) => (
                <div
                  key={s.id}
                  className="flex flex-col justify-between gap-2 rounded-control border border-line bg-sunken/30 p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-ink">{s.label}</p>
                      <p className="text-2xs text-muted">
                        {s.effectiveCapacity === null
                          ? isTa
                            ? "வரம்பற்றது (Meta tier பொறுத்தது)"
                            : "No daily cap set (portfolio tier applies)"
                          : isTa
                            ? `மீதித் திறன்: ${s.effectiveCapacity.toLocaleString("en-IN")}`
                            : `Effective cap left: ${s.effectiveCapacity.toLocaleString("en-IN")}`}
                      </p>
                    </div>
                    <Badge
                      tone={
                        s.reasonTag === "established" || s.reasonTag === "healthy_same_waba"
                          ? "green"
                          : s.reasonTag === "healthy_other_waba"
                            ? "blue"
                            : s.reasonTag === "unhealthy"
                              ? "red"
                              : "amber"
                      }
                    >
                      {s.isHealthyForMarketing ? (
                        <CheckCircle2 aria-hidden className="mr-1 inline size-3" />
                      ) : (
                        <ShieldAlert aria-hidden className="mr-1 inline size-3" />
                      )}
                      {reasonLabel(s.reasonTag)}
                    </Badge>
                  </div>
                  {canManage && s.isHealthyForMarketing && s.id !== summary.senderId && recoverable > 0 && (
                    <Link
                      href={`/dashboard/campaigns/new?fromCampaign=${encodeURIComponent(campaignId)}&bucket=HELD_GAP&sender=${encodeURIComponent(s.id)}`}
                      className="inline-flex items-center gap-1 text-2xs font-semibold text-brand-deep hover:underline"
                    >
                      {isTa ? "இந்த எண்ணில் மீட்டெடு" : "Recover skipped on this number"} →
                    </Link>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
