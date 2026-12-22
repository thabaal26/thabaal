"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "@/components/intent-link";
import { AlertCircle, CheckCircle2, Phone, RefreshCw, ShieldAlert } from "@/components/icons";
import { cn } from "@/lib/cn";
import { useLanguage } from "@/lib/i18n/context";
import type { WhatsAppHealthItem } from "@/app/api/whatsapp-health/route";

const AUTO_REFRESH_INTERVAL_MS = 10 * 60_000; // 10 minutes between automatic tab-focus refreshes

function formatSyncTimeIST(iso: string | null | undefined, isTa: boolean): string {
  if (!iso) return isTa ? "இன்னும் சரிபார்க்கவில்லை" : "Not synced yet";
  try {
    const d = new Date(iso);
    const diffMs = Date.now() - d.getTime();
    if (diffMs < 90_000) return isTa ? "இப்போது புதுப்பிக்கப்பட்டது" : "Synced just now";
    const fmt = (o: Intl.DateTimeFormatOptions) => d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", ...o });
    const todayStr = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "short" });
    const isToday = fmt({ dateStyle: "short" }) === todayStr;
    const label = fmt(isToday ? { hour: "numeric", minute: "2-digit" } : { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    return isTa ? `புதுப்பிப்பு: ${label}` : `Synced ${label}`;
  } catch {
    return "";
  }
}

function todayKeyIST(): string {
  try {
    return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function classifyNumberPill(n: WhatsAppHealthItem, isTa: boolean): {
  tone: "green" | "yellow" | "red" | "unknown";
  badge: string;
  dotClass: string;
  pillClass: string;
} {
  const q = (n.qualityRating || "").toUpperCase();
  if (q === "GREEN" && !n.stale) {
    return {
      tone: "green",
      badge: isTa ? "GREEN · தயார்" : "GREEN",
      dotClass: "bg-emerald-500",
      pillClass:
        "border-emerald-300/75 bg-white/85 text-emerald-900 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-200",
    };
  }
  if (q === "RED") {
    return {
      tone: "red",
      badge: isTa ? "RED · நிறுத்தம்" : "RED · Paused",
      dotClass: "bg-rose-500",
      pillClass:
        "border-rose-300/80 bg-rose-50/90 text-rose-900 dark:border-rose-800/70 dark:bg-rose-950/60 dark:text-rose-200",
    };
  }
  if (q === "YELLOW") {
    return {
      tone: "yellow",
      badge: isTa ? "YELLOW · கவனம்" : "YELLOW · Watch",
      dotClass: "bg-amber-500",
      pillClass:
        "border-amber-300/80 bg-amber-50/90 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/60 dark:text-amber-200",
    };
  }
  return {
    tone: "unknown",
    badge: isTa ? "Sync தேவை" : "Needs Sync",
    dotClass: "bg-amber-500",
    pillClass:
      "border-amber-300/80 bg-amber-50/85 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200",
  };
}

/**
 * Always-visible daily WhatsApp Number Health Status bar.
 * - Shows live status (GREEN / YELLOW / RED / Needs Sync) for EVERY connected WhatsApp number.
 * - Automatically syncs in the background on login/mount AND whenever the user reopens the tab
 *   (e.g. next morning or after 10+ minutes away), so numbers stay fresh without manual digging.
 */
export function WhatsAppHealthBar({ initialNumbers }: { initialNumbers: WhatsAppHealthItem[] }) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  const [numbers, setNumbers] = useState<WhatsAppHealthItem[]>(initialNumbers);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncMs, setLastSyncMs] = useState<number>(() => {
    const latest = initialNumbers.reduce<number>((max, n) => {
      const ms = n.statusCheckedAt ? Date.parse(n.statusCheckedAt) : 0;
      return Number.isFinite(ms) && ms > max ? ms : max;
    }, 0);
    return latest;
  });
  const lastDayRef = useRef<string>(todayKeyIST());
  const syncingRef = useRef(false);

  // Keep local state in sync when client switcher changes workspace
  useEffect(() => {
    setNumbers(initialNumbers);
  }, [initialNumbers]);

  const runSync = useCallback(async (forceManual: boolean) => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const res = await fetch("/api/whatsapp-health", {
        method: forceManual ? "POST" : "GET",
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as { numbers?: WhatsAppHealthItem[]; checkedAt?: string };
      if (Array.isArray(data.numbers)) {
        setNumbers(data.numbers);
        setLastSyncMs(Date.now());
        lastDayRef.current = todayKeyIST();
      }
    } catch {
      // Quietly keep stored statuses if offline / Meta temporarily unreachable
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, []);

  // 1. Auto-sync immediately on login / page open if any number is UNKNOWN, missing check, or >10m old
  useEffect(() => {
    if (!initialNumbers.length) return;
    const now = Date.now();
    const needsFresh = initialNumbers.some(
      (n) =>
        !n.qualityRating ||
        n.qualityRating.toUpperCase() === "UNKNOWN" ||
        n.stale ||
        !n.statusCheckedAt ||
        now - Date.parse(n.statusCheckedAt) > AUTO_REFRESH_INTERVAL_MS,
    );
    if (needsFresh) {
      void runSync(false);
    }
  }, [initialNumbers, runSync]);

  // 2. Auto-sync on morning wake-up / returning to the browser tab after being away
  useEffect(() => {
    if (!numbers.length) return;
    const onWake = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      const dayChanged = todayKeyIST() !== lastDayRef.current;
      const staleByTime = !lastSyncMs || now - lastSyncMs >= AUTO_REFRESH_INTERVAL_MS;
      const hasUnhealthyOrUnknown = numbers.some((n) => !n.qualityRating || n.qualityRating.toUpperCase() !== "GREEN" || n.stale);
      if (dayChanged || staleByTime || hasUnhealthyOrUnknown) {
        void runSync(false);
      }
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [numbers, lastSyncMs, runSync]);

  if (!numbers.length) return null;

  const classified = numbers.map((n) => ({ n, pill: classifyNumberPill(n, isTa) }));
  const hasRed = classified.some((x) => x.pill.tone === "red");
  const hasWarn = classified.some((x) => x.pill.tone === "yellow" || x.pill.tone === "unknown");
  const allGreen = !hasRed && !hasWarn;

  const latestCheckedIso = numbers.reduce<string | null>((best, n) => {
    if (!n.statusCheckedAt) return best;
    if (!best) return n.statusCheckedAt;
    return Date.parse(n.statusCheckedAt) > Date.parse(best) ? n.statusCheckedAt : best;
  }, null);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="whatsapp-health-bar"
      className={cn(
        "mb-3.5 flex flex-wrap items-center justify-between gap-2 rounded-control border px-3 py-2 text-xs shadow-xs transition-colors print:hidden sm:px-3.5",
        hasRed
          ? "border-rose-300/80 bg-rose-50/75 dark:border-rose-800/60 dark:bg-rose-950/30"
          : hasWarn
            ? "border-amber-300/80 bg-amber-50/75 dark:border-amber-800/60 dark:bg-amber-950/25"
            : "border-emerald-300/65 bg-emerald-50/65 dark:border-emerald-800/50 dark:bg-emerald-950/25",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {/* Left status title */}
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 font-semibold",
            hasRed
              ? "text-rose-800 dark:text-rose-200"
              : hasWarn
                ? "text-amber-900 dark:text-amber-200"
                : "text-emerald-900 dark:text-emerald-200",
          )}
        >
          {hasRed ? (
            <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
          ) : hasWarn ? (
            <AlertCircle aria-hidden className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          ) : (
            <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          )}
          <span>
            {allGreen
              ? isTa
                ? numbers.length > 1
                  ? `அனைத்து ${numbers.length} வாட்ஸ்அப் எண்களும் GREEN`
                  : "வாட்ஸ்அப் எண் நிலை"
                : numbers.length > 1
                  ? `All ${numbers.length} WhatsApp Numbers GREEN`
                  : "WhatsApp Status"
              : isTa
                ? "வாட்ஸ்அப் எண் நிலை"
                : "WhatsApp Number Status"}
          </span>
        </span>

        {/* Per-number live pills (scales cleanly from 1 to 5+ connected numbers) */}
        <div className="flex flex-wrap items-center gap-1.5" data-testid="whatsapp-health-pills">
          {classified.map(({ n, pill }) => (
            <Link
              key={n.id}
              href="/dashboard/settings/whatsapp"
              title={
                n.error
                  ? `${n.label}: ${n.error}`
                  : `${n.label}${n.displayPhone ? ` (${n.displayPhone})` : ""} — ${pill.badge}`
              }
              className={cn(
                "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition hover:opacity-90",
                pill.pillClass,
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  pill.dotClass,
                  syncing && "animate-pulse",
                )}
              />
              <Phone aria-hidden className="size-3 shrink-0 opacity-65 max-sm:hidden" />
              <span className="truncate max-w-[11rem] sm:max-w-[14rem] font-semibold">
                {n.label}
              </span>
              {n.displayPhone && !n.label.includes(n.displayPhone) && (
                <span className="tabular hidden opacity-75 md:inline">{n.displayPhone}</span>
              )}
              <span className="shrink-0 font-bold tracking-tight">· {pill.badge}</span>
            </Link>
          ))}
        </div>
      </div>

      {/* Right timestamp + 1-click Sync trigger */}
      <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted">
        <span className="hidden sm:inline">
          {syncing
            ? isTa
              ? "புதுப்பிக்கப்படுகிறது…"
              : "Syncing live…"
            : formatSyncTimeIST(latestCheckedIso, isTa)}
        </span>
        <button
          type="button"
          onClick={() => void runSync(true)}
          disabled={syncing}
          aria-label={isTa ? "வாட்ஸ்அப் எண் நிலையைப் புதுப்பி" : "Sync WhatsApp number status"}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition active:scale-95 disabled:opacity-60",
            hasWarn || hasRed
              ? "border-amber-400/80 bg-white text-ink hover:bg-amber-50 dark:border-amber-700 dark:bg-panel"
              : "border-emerald-300/70 bg-white/80 text-emerald-800 hover:bg-white dark:border-emerald-800/60 dark:bg-emerald-950/40 dark:text-emerald-200",
          )}
        >
          <RefreshCw aria-hidden className={cn("size-3 shrink-0", syncing && "animate-spin")} />
          <span>{isTa ? "Sync" : "Sync"}</span>
        </button>
      </div>
    </div>
  );
}
