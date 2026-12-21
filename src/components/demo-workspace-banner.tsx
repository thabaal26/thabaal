"use client";

import Link from "next/link";
import { useState } from "react";
import type { WorkspaceMode } from "@prisma/client";
import { useLanguage } from "@/lib/i18n/context";

interface DemoWorkspaceBannerProps {
  mode?: WorkspaceMode | null;
  clientId?: string | null;
  clientName?: string | null;
}

export function DemoWorkspaceBanner({ mode, clientId, clientName }: DemoWorkspaceBannerProps) {
  const { isTamil } = useLanguage();
  const [dismissed, setDismissed] = useState(false);

  // If the workspace is already fully live and active, do not show the banner
  if (!mode || mode === "LIVE_ACTIVE" || dismissed) {
    return null;
  }

  const isPendingPayment = mode === "LIVE_PENDING_PAYMENT";
  const isPendingConnection = mode === "LIVE_PENDING_CONNECTION";

  return (
    <div
      role="region"
      aria-label="Workspace Mode Status"
      className="mb-4 overflow-hidden rounded-2xl border border-amber-500/30 bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-orange-500/10 p-3.5 shadow-sm transition-all sm:p-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/20 text-amber-700 dark:text-amber-300">
            <svg
              className="size-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
            </svg>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full bg-amber-500/20 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-200">
                {isPendingPayment
                  ? isTamil
                    ? "கட்டணம் நிலுவை"
                    : "Live Pending Payment"
                  : isPendingConnection
                    ? isTamil
                      ? "வாட்ஸ்அப் இணைப்பு நிலுவை"
                      : "Live Pending WhatsApp"
                    : isTamil
                      ? "டெமோ பணியிடம்"
                      : "Demo Workspace"}
              </span>
              <span className="text-xs text-muted">
                {clientName
                  ? isTamil
                    ? `கடை: ${clientName}`
                    : `Store: ${clientName}`
                  : isTamil
                    ? "தனிமைப்படுத்தப்பட்ட சோதனை"
                    : "Isolated Sandbox"}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-ink/80 sm:text-sm">
              {isPendingPayment ? (
                isTamil ? (
                  <>உங்கள் WhatsApp Business விவரங்கள் இணைக்கப்பட்டுள்ளன. உண்மையான வாடிக்கையாளர்களுக்குச் செய்திகள் அனுப்ப சந்தா கட்டணத்தை நிறைவு செய்யுங்கள்.</>
                ) : (
                  <>Your WhatsApp Business credentials are authenticated. To activate real customer broadcast dispatching and start messaging, complete your subscription.</>
                )
              ) : isPendingConnection ? (
                isTamil ? (
                  <>உங்கள் சந்தா கட்டணம் உறுதி செய்யப்பட்டது. நேரடிச் செய்திகளை அனுப்ப <strong>அமைப்புகள் → WhatsApp</strong> சென்று இணைப்பை நிறைவு செய்யுங்கள்.</>
                ) : (
                  <>Your subscription payment is active and verified. Complete your WhatsApp connection in <strong>Settings → WhatsApp</strong> to begin live outbound messaging.</>
                )
              ) : isTamil ? (
                <>நீங்கள் தபாலை <strong>டெமோ பயன்முறையில்</strong> பார்க்கிறீர்கள். வெளிச் செல்லும் WhatsApp செய்திகள் கட்டணமின்றி பாதுகாப்பாகச் சோதிக்கப்படுகின்றன; உங்கள் வாடிக்கையாளர் பதிவுகளும் டெம்ப்ளேட்களும் பாதுகாக்கப்படுகின்றன.</>
              ) : (
                <>You are exploring Thabaal in <strong>Demo Mode</strong>. Outbound messages to Meta Graph API are safely simulated with zero real charges. Real customer records and templates are preserved.</>
              )}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 self-end sm:self-center">
          <Link
            href={isPendingConnection ? "/dashboard/settings/whatsapp" : "/dashboard/billing"}
            className="inline-flex h-9 items-center justify-center rounded-xl bg-amber-700 px-4 text-xs font-semibold text-white shadow-sm transition hover:bg-amber-800 active:scale-[0.98] dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
          >
            {isPendingPayment
              ? isTamil
                ? "கட்டணம் செலுத்து"
                : "Complete Payment"
              : isPendingConnection
                ? isTamil
                  ? "WhatsApp இணை"
                  : "Connect WhatsApp"
                : isTamil
                  ? "லைவ்-க்கு மாறு"
                  : "Upgrade to Live"}
          </Link>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            title="Dismiss banner"
            className="flex size-9 items-center justify-center rounded-xl border border-line text-muted transition hover:bg-canvas hover:text-ink"
            aria-label="Dismiss banner"
          >
            <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
