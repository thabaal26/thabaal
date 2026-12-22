"use client";

import Link from "@/components/intent-link";
import { ArrowRight, Clock, Phone, ShieldAlert } from "@/components/icons";
import { useLanguage } from "@/lib/i18n/context";
import {
  formatHonestCountdown,
  type MultiNumberOpportunityItem,
} from "@/lib/previous-campaign-planner-shared";

/**
 * Compact actionable strip on /dashboard/campaigns (Surface 1).
 * Renders nothing when there are no real opportunities (zero noise).
 */
export function MultiNumberOpportunities({ items }: { items: MultiNumberOpportunityItem[] }) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  if (!items.length) return null;

  return (
    <section
      data-testid="multi-number-opportunities"
      aria-label={isTa ? "பல-எண் பிரச்சார வாய்ப்புகள்" : "Smart multi-number opportunities"}
      className="mb-4 rounded-card border border-brand/40 bg-gradient-to-r from-brand-soft/60 via-panel to-gold-soft/35 p-3.5 shadow-sm sm:p-4"
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand text-ink shadow-sm">
            <Phone aria-hidden className="size-4 shrink-0" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-ink">
              {isTa ? "ஸ்மார்ட் பல-எண் வாய்ப்புகள்" : "Smart Multi-Number Opportunities"}
            </h2>
            <p className="text-xs text-muted">
              {isTa
                ? "தவிர்க்கப்பட்ட தொடர்புகளை மீட்டெடுக்க அல்லது மறுமுயற்சி நிலையைச் சரிபார்க்க"
                : "Actionable recovery and retry windows from recent marketing campaigns"}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-2.5 md:grid-cols-2">
        {items.map((item) => {
          const countdown = formatHonestCountdown(item.countdownIso, Date.now(), isTa);
          const isRetry = item.kind === "retry_131049";
          return (
            <Link
              key={item.id}
              href={item.href}
              className="group flex items-start justify-between gap-3 rounded-control border border-line bg-panel px-3 py-2.5 text-left transition hover:border-brand/60 hover:bg-brand-soft/20"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`pill ${isRetry ? "warn" : "info"}`}>
                    {isRetry
                      ? isTa
                        ? "Meta 131049 மறுஆய்வு"
                        : "131049 Retry Review"
                      : isTa
                        ? "மீட்டெடுக்கத் தயார்"
                        : "Recover Skipped"}
                  </span>
                  <span className="truncate text-xs font-bold text-ink">{item.campaignName}</span>
                </div>
                <p className="text-xs text-muted">
                  {isRetry
                    ? isTa
                      ? `${item.count.toLocaleString("en-IN")} தொடர்புகள் · ${countdown ? `ஆரம்ப மறுமுயற்சி ${countdown}` : "சரிபார்க்கலாம்"} (Meta மீண்டும் நிராகரிக்கலாம்)`
                      : `${item.count.toLocaleString("en-IN")} held · ${countdown ? `earliest retry ${countdown}` : "review available"} (Meta may still reject)`
                    : isTa
                      ? `${item.count.toLocaleString("en-IN")} பேர் முன்பு அனுப்பப்படவில்லை${item.suggestedSenderLabel ? ` · ${item.suggestedSenderLabel} தயார்` : ""}`
                      : `${item.count.toLocaleString("en-IN")} unreached in ${item.senderLabel}${item.suggestedSenderLabel ? ` · ${item.suggestedSenderLabel} healthy` : ""}`}
                </p>
              </div>
              <span className="mt-1 inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-brand-deep group-hover:translate-x-0.5 transition">
                {isRetry ? <Clock aria-hidden className="size-3.5" /> : <ShieldAlert aria-hidden className="size-3.5" />}
                <ArrowRight aria-hidden className="size-3.5" />
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}
