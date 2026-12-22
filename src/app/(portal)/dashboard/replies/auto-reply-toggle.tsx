"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { safeAction, toastResult } from "@/components/toast";
import { cn } from "@/lib/cn";
import { useLanguage } from "@/lib/i18n/context";
import { setWorkspaceAutoReplyAction } from "../actions/automation";

/**
 * Prominent 1-click Auto-Reply Master ON/OFF toggle shown at the top of Chats (/dashboard/replies).
 * Applies globally across all WhatsApp numbers of the workspace (Zero DDL).
 */
export function AutoReplyToggle({
  initialEnabled,
  canManage,
}: {
  initialEnabled: boolean;
  canManage: boolean;
}) {
  const { lang } = useLanguage();
  const isTa = lang === "ta";
  const router = useRouter();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [pending, start] = useTransition();

  const toggle = () => {
    if (!canManage || pending) return;
    const next = !enabled;
    start(async () => {
      const res = await safeAction(() => setWorkspaceAutoReplyAction(next));
      toastResult(res);
      if (res.ok) {
        setEnabled(next);
        router.refresh();
      }
    });
  };

  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={isTa ? "அனைத்து எண்களுக்கும் ஆட்டோ-ரிப்ளை" : "Auto-reply for all WhatsApp numbers"}
      data-testid="chats-auto-reply-toggle"
      disabled={!canManage || pending}
      onClick={toggle}
      title={
        !canManage
          ? isTa
            ? "மேலாளர் மட்டுமே மாற்ற முடியும்"
            : "Only managers can change auto-reply"
          : enabled
            ? isTa
              ? "அனைத்து WhatsApp எண்களுக்கும் ஆட்டோ-ரிப்ளை இயக்கத்தில் உள்ளது. அணைக்க கிளிக் செய்யவும்."
              : "Auto-reply is ON for all WhatsApp numbers. Click to turn OFF globally."
            : isTa
              ? "அனைத்து WhatsApp எண்களுக்கும் ஆட்டோ-ரிப்ளை நிறுத்தப்பட்டுள்ளது. கைமுறையாக பதிலளிக்கலாம்."
              : "Auto-reply is OFF for all WhatsApp numbers. Staff can still reply manually."
      }
      className={cn(
        "inline-flex min-h-10 shrink-0 items-center gap-2.5 rounded-full border px-3 py-1.5 text-xs font-bold shadow-sm transition",
        enabled
          ? "border-emerald-500/50 bg-emerald-500/12 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-500/15 dark:text-emerald-200"
          : "border-rose-500/55 bg-rose-500/12 text-rose-800 dark:border-rose-400/45 dark:bg-rose-500/15 dark:text-rose-200",
        canManage && !pending ? "cursor-pointer hover:brightness-95 active:scale-[0.98]" : "cursor-default opacity-80",
      )}
    >
      <span
        className={cn(
          "size-2 shrink-0 rounded-full",
          enabled ? "bg-emerald-500" : "bg-rose-500",
        )}
      />
      <span className="whitespace-nowrap">
        {isTa
          ? enabled
            ? "ஆட்டோ-ரிப்ளை: ON"
            : "ஆட்டோ-ரிப்ளை: OFF"
          : enabled
            ? "Auto-reply: ON"
            : "Auto-reply: OFF"}
      </span>
      <span
        aria-hidden
        className={cn(
          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
          enabled ? "bg-emerald-600" : "bg-rose-500/80",
        )}
      >
        <span
          className={cn(
            "inline-block size-3.5 rounded-full bg-white shadow transition-transform",
            enabled ? "translate-x-[18px]" : "translate-x-[3px]",
          )}
        />
      </span>
    </button>
  );
}
