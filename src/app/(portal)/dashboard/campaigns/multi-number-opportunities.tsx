"use client";

import { useEffect, useState } from "react";
import Link from "@/components/intent-link";
import { ArrowRight, CheckCircle2, Clock, Phone, ShieldAlert, X } from "@/components/icons";
import { useLanguage } from "@/lib/i18n/context";
import {
  formatHonestCountdown,
  type MultiNumberOpportunityItem,
} from "@/lib/previous-campaign-planner-shared";

const SNOOZE_STORAGE_KEY = "thabaal:opp-snooze:v1";
const SNOOZE_MS = 24 * 3_600_000;

function readSnoozedMap(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SNOOZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const now = Date.now();
    const cleaned: Record<string, number> = {};
    for (const [k, until] of Object.entries(parsed)) {
      if (typeof until === "number" && until > now) cleaned[k] = until;
    }
    return cleaned;
  } catch {
    return {};
  }
}

function writeSnoozedMap(map: Record<string, number>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SNOOZE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Compact actionable strip on /dashboard/campaigns (Surface 1).
 * Renders nothing when there are no real opportunities (zero noise).
 * Supports OPEN / DRAFTED / SCHEDULED lifecycle and per-user 24h persistent snooze.
 */
export function MultiNumberOpportunities({ items }: { items: MultiNumberOpportunityItem[] }) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  const [snoozed, setSnoozed] = useState<Record<string, number>>({});
  const [showHidden, setShowHidden] = useState(false);

  useEffect(() => {
    setSnoozed(readSnoozedMap());
  }, []);

  if (!items.length) return null;

  const now = Date.now();
  const visible = showHidden
    ? items
    : items.filter((item) => !(snoozed[item.id] && snoozed[item.id] > now));
  const hiddenCount = items.length - items.filter((item) => !(snoozed[item.id] && snoozed[item.id] > now)).length;

  const snoozeItem = (id: string) => {
    const next = { ...snoozed, [id]: Date.now() + SNOOZE_MS };
    setSnoozed(next);
    writeSnoozedMap(next);
  };

  const clearSnoozes = () => {
    setSnoozed({});
    setShowHidden(false);
    writeSnoozedMap({});
  };

  if (!visible.length && hiddenCount > 0) {
    return (
      <div className="mb-3 flex justify-end">
        <button
          type="button"
          onClick={clearSnoozes}
          className="text-xs font-medium text-muted underline-offset-2 hover:text-ink hover:underline"
        >
          {isTa
            ? `மறைக்கப்பட்ட ${hiddenCount} பிரச்சார வாய்ப்புகளைக் காட்டு`
            : `Show ${hiddenCount} snoozed campaign opportunit${hiddenCount === 1 ? "y" : "ies"}`}
        </button>
      </div>
    );
  }

  if (!visible.length) return null;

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
                : "Actionable recovery and retry windows from active recent marketing campaigns"}
            </p>
          </div>
        </div>
        {hiddenCount > 0 && (
          <button
            type="button"
            onClick={() => setShowHidden((v) => !v)}
            className="text-2xs font-medium text-muted hover:text-ink underline"
          >
            {showHidden
              ? isTa ? "மறைக்கப்பட்டதை ஒளி" : "Hide snoozed"
              : isTa ? `${hiddenCount} மறைக்கப்பட்டது · காட்டு` : `${hiddenCount} snoozed · show`}
          </button>
        )}
      </div>

      <div className="grid gap-2.5 md:grid-cols-2">
        {visible.map((item) => {
          const countdown = formatHonestCountdown(item.countdownIso, now, isTa);
          const isRetry = item.kind === "retry_131049";
          const isDrafted = item.status === "DRAFTED";
          const isScheduled = item.status === "SCHEDULED";

          return (
            <div
              key={item.id}
              className="group relative flex items-start justify-between gap-2 rounded-control border border-line bg-panel px-3 py-2.5 text-left transition hover:border-brand/60 hover:bg-brand-soft/20"
            >
              <Link href={item.href} className="min-w-0 flex-1 space-y-0.5 pr-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`pill ${
                      isRetry ? "warn" : isScheduled ? "ok" : isDrafted ? "info" : "info"
                    }`}
                  >
                    {isRetry
                      ? isTa ? "Meta 131049 மறுஆய்வு" : "131049 Retry Review"
                      : isScheduled
                        ? isTa ? "மீட்பு திட்டமிடப்பட்டது" : "Recovery Scheduled"
                        : isDrafted
                          ? isTa ? "மீட்பு வரைவு தயார்" : "Recovery Draft Ready"
                          : isTa ? "மீட்டெடுக்கத் தயார்" : "Recover Skipped"}
                  </span>
                  <span className="truncate text-xs font-bold text-ink">{item.campaignName}</span>
                </div>
                <p className="text-xs text-muted">
                  {isRetry
                    ? isTa
                      ? `${item.count.toLocaleString("en-IN")} தொடர்புகள் · ${countdown ? `ஆரம்ப மறுமுயற்சி ${countdown}` : "சரிபார்க்கலாம்"} (Meta மீண்டும் நிராகரிக்கலாம்)`
                      : `${item.count.toLocaleString("en-IN")} held · ${countdown ? `earliest retry ${countdown}` : "review available"} (Meta may still reject)`
                    : isScheduled
                      ? isTa
                        ? `"${item.linkedCampaignName ?? "மீட்பு"}" திட்டமிடப்பட்டுள்ளது · திறந்து சரிபார்க்கவும்`
                        : `"${item.linkedCampaignName ?? "Recovery"}" is scheduled — open to review`
                      : isDrafted
                        ? isTa
                          ? `மீட்பு வரைவு உருவாக்கப்பட்டுள்ளது (${item.count.toLocaleString("en-IN")} பேர்) — வரைவைத் திறக்கவும்`
                          : `Recovery draft created (${item.count.toLocaleString("en-IN")} contacts) — open draft`
                        : isTa
                          ? `${item.count.toLocaleString("en-IN")} பேர் முன்பு அனுப்பப்படவில்லை${item.suggestedSenderLabel ? ` · ${item.suggestedSenderLabel} தயார்` : ""}`
                          : `${item.count.toLocaleString("en-IN")} unreached in ${item.senderLabel}${item.suggestedSenderLabel ? ` · ${item.suggestedSenderLabel} healthy` : ""}`}
                </p>
              </Link>
              <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                <Link
                  href={item.href}
                  aria-label={isTa ? "திற" : "Open"}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-brand-deep transition group-hover:translate-x-0.5"
                >
                  {isRetry ? (
                    <Clock aria-hidden className="size-3.5" />
                  ) : isScheduled ? (
                    <CheckCircle2 aria-hidden className="size-3.5 text-emerald-600" />
                  ) : (
                    <ShieldAlert aria-hidden className="size-3.5" />
                  )}
                  <ArrowRight aria-hidden className="size-3.5" />
                </Link>
                <button
                  type="button"
                  title={isTa ? "24 மணி நேரம் ஒத்திவை" : "Snooze for 24h (only for you)"}
                  aria-label={isTa ? "24 மணி நேரம் ஒத்திவை" : "Snooze for 24h"}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    snoozeItem(item.id);
                  }}
                  className="grid size-6 place-items-center rounded-full text-muted hover:bg-sunken hover:text-ink"
                >
                  <X aria-hidden className="size-3" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
