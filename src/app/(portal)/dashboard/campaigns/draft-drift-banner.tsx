"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, Clock, RefreshCw, ShieldAlert } from "@/components/icons";
import { Button, Callout } from "@/components/ui";
import { confirmAction } from "@/components/confirm";
import { safeAction, toastResult } from "@/components/toast";
import { useLanguage } from "@/lib/i18n/context";
import type { DraftDriftReport } from "@/lib/previous-campaign-planner-shared";
import { refreshDraftAudienceAction } from "../actions/campaigns";

/**
 * Live Pre-Launch Draft Drift & Lineage-Safe Audience Refresh Banner (Gap 10).
 * Shown on /dashboard/campaigns/[id] for unlaunched marketing drafts when audience,
 * parent 72h cooldown, sender health, or family history has shifted since draft creation.
 */
export function DraftDriftBanner({
  report,
  canManage,
}: {
  report: DraftDriftReport;
  canManage: boolean;
}) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  const router = useRouter();
  const [pending, start] = useTransition();

  if (!report.hasMaterialDrift && !report.isParentGapExpired) return null;

  const dropped =
    report.newlyOptedOut +
    report.newlyUnreachable +
    report.newly131049 +
    report.newly130472 +
    report.newlyFreqBlocked +
    report.newlyReachedInFamily +
    report.newlyReachedElsewhere;

  const runRefresh = async (mode: "KEEP_HISTORY" | "INDEPENDENT_COPY") => {
    if (pending) return;
    if (mode === "INDEPENDENT_COPY") {
      const ok = await confirmAction({
        title: isTa ? "தனிப் பிரச்சாரம் உருவாக்கவா?" : "Create an independent campaign?",
        message: isTa
          ? "புதிய தனி வரைவு உருவாகும் (மூல பிரச்சாரத்தின் வரலாறு அழிக்கப்படாது). ஆனால் மூலப் பிரச்சாரத்தில் ஏற்கனவே செய்தி பெற்றவர்களுக்கும் மீண்டும் அனுப்பப்படும் அபாயம் உள்ளது — தொடரவா?"
          : "This creates a brand-new independent draft without erasing the original campaign's history. Contacts reached by the original campaign will NOT be automatically deduplicated under ONCE family rules. Continue?",
        confirmLabel: isTa ? "தனி வரைவு உருவாக்கு" : "Create independent draft",
      });
      if (!ok) return;
    }
    start(async () => {
      const res = await safeAction(() => refreshDraftAudienceAction(report.campaignId, mode));
      toastResult(res);
      if (res.ok) {
        if (mode === "INDEPENDENT_COPY" && res.id && res.id !== report.campaignId) {
          router.push(`/dashboard/campaigns/${res.id}`);
        } else {
          router.refresh();
        }
      }
    });
  };

  return (
    <div className="mb-5" data-testid="draft-drift-banner">
      <Callout
        tone={!report.senderHealthy || !report.templateApproved ? "danger" : report.isParentGapExpired ? "info" : "warning"}
        title={
          !report.senderHealthy || !report.templateApproved
            ? isTa
              ? "அனுப்புவதற்கு முன் எண் / டெம்ப்ளேட் சரிபார்ப்பு தேவை"
              : "Sender or template check required before launching"
            : report.isParentGapExpired
              ? isTa
                ? `மூல ${report.parentGapHours}h கூல்டவுன் முடிந்துவிட்டது — பார்வையாளர்களைப் புதுப்பிக்கலாம்`
                : `Original ${report.parentGapHours}h cooldown expired — refresh before launching`
              : isTa
                ? "வரைவு சேமித்த பிறகு வாடிக்கையாளர் நிலை மாறியுள்ளது"
                : "Audience status changed since this draft was saved"
        }
      >
        <div className="space-y-2.5 text-xs">
          {!report.senderHealthy && report.senderHealthReason && (
            <p className="flex items-center gap-1.5 font-semibold text-danger">
              <ShieldAlert aria-hidden className="size-3.5 shrink-0" />
              {report.senderHealthReason}
            </p>
          )}
          {!report.templateApproved && (
            <p className="flex items-center gap-1.5 font-semibold text-danger">
              <AlertCircle aria-hidden className="size-3.5 shrink-0" />
              {isTa
                ? "தேர்ந்தெடுத்த டெம்ப்ளேட் இன்னும் Meta-வால் அனுமதிக்கப்படவில்லை."
                : "Selected template is not APPROVED by Meta yet."}
            </p>
          )}
          {report.isParentGapExpired && report.originCampaignName && (
            <p className="flex items-start gap-1.5 leading-relaxed text-ink">
              <Clock aria-hidden className="mt-0.5 size-3.5 shrink-0 text-brand-deep" />
              <span>
                {isTa
                  ? `"${report.originCampaignName}"-ன் ${report.parentGapHours} மணி நேர கூல்டவுன் முடிந்துவிட்டது. முன்பு தவிர்க்கப்பட்டவர்கள் இப்போது தகுதி பெறுவார்கள்; ஏற்கனவே செய்தி சென்றவர்கள் தொடர்ந்து பாதுகாப்பாகத் தவிர்க்கப்படுவார்கள்.`
                  : `The ${report.parentGapHours}h cooldown from "${report.originCampaignName}" has expired. Previously deferred contacts are now eligible, while contacts already reached by the root campaign remain safely deduplicated.`}
              </span>
            </p>
          )}
          <div className="flex flex-wrap gap-2 pt-0.5 tabular">
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-300/70 bg-emerald-50/70 px-2.5 py-0.5 font-semibold text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
              <CheckCircle2 aria-hidden className="size-3" />
              {isTa ? `இப்போது தயார்: ${report.stillReady}` : `Still ready: ${report.stillReady}`} / {report.originalCount}
            </span>
            {report.newlyOptedOut > 0 && (
              <span className="pill bad">{isTa ? `STOP: ${report.newlyOptedOut}` : `Opted out: ${report.newlyOptedOut}`}</span>
            )}
            {report.newlyUnreachable > 0 && (
              <span className="pill bad">{isTa ? `தடை: ${report.newlyUnreachable}` : `Unreachable/Blocked: ${report.newlyUnreachable}`}</span>
            )}
            {report.newly131049 + report.newly130472 > 0 && (
              <span className="pill warn">
                Meta Hold: {report.newly131049 + report.newly130472}
              </span>
            )}
            {report.newlyFreqBlocked > 0 && (
              <span className="pill info">
                {isTa ? `1/24h–3/7d வரம்பு: ${report.newlyFreqBlocked}` : `1/24h–3/7d cap: ${report.newlyFreqBlocked}`}
              </span>
            )}
            {report.newlyReachedInFamily > 0 && (
              <span className="pill mute">
                {isTa ? `மூலத்தில் சென்றது: ${report.newlyReachedInFamily}` : `Already reached in family: ${report.newlyReachedInFamily}`}
              </span>
            )}
            {report.newlyReachedElsewhere > 0 && (
              <span className="pill warn">
                {isTa ? `பிற கேம்பெயினில் சென்றது: ${report.newlyReachedElsewhere}` : `Reached elsewhere: ${report.newlyReachedElsewhere}`}
              </span>
            )}
            {dropped === 0 && !report.isParentGapExpired && (
              <span className="text-muted">
                {isTa ? "கூடுதல் நீக்கம் எதுவுமில்லை." : "No contacts dropped since creation."}
              </span>
            )}
          </div>
          {canManage && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                size="sm"
                variant="primary"
                loading={pending}
                onClick={() => runRefresh("KEEP_HISTORY")}
              >
                <RefreshCw aria-hidden className="size-3.5 shrink-0" />
                {isTa
                  ? "பார்வையாளர்களைப் புதுப்பி (மூல வரலாற்றைக் காப்பாற்று)"
                  : "Refresh audience — keep original campaign history"}
              </Button>
              {report.isParentGapExpired && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pending}
                  onClick={() => runRefresh("INDEPENDENT_COPY")}
                >
                  {isTa ? "புதிய தனிப் பிரச்சாரம் உருவாக்கு" : "Create independent campaign"}
                </Button>
              )}
            </div>
          )}
        </div>
      </Callout>
    </div>
  );
}
