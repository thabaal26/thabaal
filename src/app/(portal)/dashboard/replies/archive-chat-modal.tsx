"use client";

import { useEffect, useState, useTransition } from "react";
import { RotateCcw, Tags } from "@/components/icons";
import { Sheet } from "@/components/sheet";
import { Button } from "@/components/ui";
import { toastResult } from "@/components/toast";
import {
  CHAT_ARCHIVE_LABEL_PRESETS,
  DEFAULT_CHAT_ARCHIVE_LABEL,
  MAX_CHAT_ARCHIVE_LABEL_LEN,
  type ChatArchiveState,
} from "@/lib/chat-archive-shared";
import { formatPhone } from "@/lib/phone";
import { useLanguage } from "@/lib/i18n/context";
import { Avatar } from "./chat-list";
import {
  archiveChatAction,
  unarchiveChatAction,
  updateChatArchiveSettingsAction,
} from "./actions/archive-chat";

export function ArchiveTrayIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect width="20" height="5" x="2" y="3" rx="1.2" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M12 11v6" />
      <path d="m9.5 14.5 2.5 2.5 2.5-2.5" />
    </svg>
  );
}

type ArchiveCustomerTarget = {
  id: string;
  name: string;
  phone: string;
  updatedAt?: string;
};

export function ArchiveChatModal({
  open,
  mode,
  customer,
  initialState,
  onClose,
  onCompleted,
}: {
  open: boolean;
  mode: "archive" | "edit";
  customer: ArchiveCustomerTarget | null;
  initialState?: ChatArchiveState | null;
  onClose: () => void;
  onCompleted: (result: {
    action: "archived" | "updated" | "restored";
    customerId: string;
    archive: ChatArchiveState | null;
    updatedAt?: string;
  }) => void;
}) {
  const { isTamil } = useLanguage();
  const [label, setLabel] = useState(DEFAULT_CHAT_ARCHIVE_LABEL);
  const [excludeFromAnalytics, setExcludeFromAnalytics] = useState(true);
  const [excludeFromCampaigns, setExcludeFromCampaigns] = useState(true);
  const [keepArchived, setKeepArchived] = useState(true);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!open) return;
    if (mode === "edit" && initialState) {
      setLabel(initialState.label || DEFAULT_CHAT_ARCHIVE_LABEL);
      setExcludeFromAnalytics(initialState.excludeFromAnalytics);
      setExcludeFromCampaigns(initialState.excludeFromCampaigns);
      setKeepArchived(initialState.keepArchived);
    } else {
      setLabel(DEFAULT_CHAT_ARCHIVE_LABEL);
      setExcludeFromAnalytics(true);
      setExcludeFromCampaigns(true);
      setKeepArchived(true);
    }
  }, [open, mode, initialState, customer?.id]);

  if (!customer) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    startTransition(async () => {
      const actionFn = mode === "edit" ? updateChatArchiveSettingsAction : archiveChatAction;
      const res = await actionFn({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
        label,
        excludeFromAnalytics,
        excludeFromCampaigns,
        keepArchived,
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) {
        onCompleted({
          action: mode === "edit" ? "updated" : "archived",
          customerId: customer.id,
          archive: res.archive ?? null,
          updatedAt: res.updatedAt,
        });
        onClose();
      }
    });
  };

  const handleRestore = () => {
    startTransition(async () => {
      const res = await unarchiveChatAction({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) {
        onCompleted({
          action: "restored",
          customerId: customer.id,
          archive: null,
          updatedAt: res.updatedAt,
        });
        onClose();
      }
    });
  };

  const title =
    mode === "edit"
      ? isTamil
        ? "காப்பக அமைப்புகளைத் திருத்து"
        : "Archived chat settings"
      : isTamil
        ? "இந்த உரையாடலைக் காப்பகப்படுத்தவா?"
        : "Archive this chat?";

  const description =
    mode === "edit"
      ? isTamil
        ? "டேக் பெயர் மற்றும் பகுப்பாய்வு / கேம்பெயின் விதிகளை மாற்றலாம்."
        : "Update the archive tag or control whether this chat affects analytics and campaigns."
      : isTamil
        ? "இந்த சாட் Active Chats-ல் இருந்து Archived பகுதிக்கு நகர்த்தப்படும். பழைய செய்திகள் மற்றும் ஆர்டர்கள் அழியாது; தேவைப்பட்டால் மீண்டும் மீட்டெடுக்கலாம்."
        : "Moves this conversation out of Active Chats into Archived without deleting any messages or orders. You can message them in Archived or restore anytime.";

  return (
    <Sheet open={open} onClose={onClose} title={title} description={description} role="dialog" className="max-w-lg">
      <form onSubmit={handleSubmit} className="space-y-4">
        {/* Customer preview card */}
        <div className="flex items-center gap-3 rounded-xl border border-line bg-panel px-3 py-2.5">
          <Avatar name={customer.name} seed={customer.id} size="sm" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-ink">{customer.name}</p>
            <p className="text-xs text-muted">{formatPhone(customer.phone)}</p>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-600 dark:text-emerald-300">
            <ArchiveTrayIcon className="size-3.5" />
            {label.trim() || DEFAULT_CHAT_ARCHIVE_LABEL}
          </span>
        </div>

        {/* Editable Archive label / tag + quick presets */}
        <div>
          <label htmlFor="archive-chat-label" className="mb-1.5 flex items-center justify-between text-xs font-semibold text-ink">
            <span className="inline-flex items-center gap-1.5">
              <Tags className="size-3.5 text-muted" />
              {isTamil ? "காப்பகப் பெயர் / டேக்" : "Archive label / tag"}
            </span>
            <span className="font-normal text-muted">
              {label.trim().length}/{MAX_CHAT_ARCHIVE_LABEL_LEN}
            </span>
          </label>
          <input
            id="archive-chat-label"
            data-testid="archive-label-input"
            type="text"
            maxLength={MAX_CHAT_ARCHIVE_LABEL_LEN}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={DEFAULT_CHAT_ARCHIVE_LABEL}
            className="field text-sm"
            data-autofocus
          />
          <div className="mt-2 flex flex-wrap gap-1.5">
            {CHAT_ARCHIVE_LABEL_PRESETS.map((preset) => {
              const active = label.trim().toLowerCase() === preset.toLowerCase();
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setLabel(preset)}
                  className={
                    active
                      ? "rounded-full border border-emerald-500/50 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
                      : "rounded-full border border-line bg-panel px-2.5 py-1 text-xs font-medium text-muted hover:text-ink"
                  }
                >
                  {preset}
                </button>
              );
            })}
          </div>
        </div>

        {/* Contextual exclusion & behavior toggles */}
        <div className="space-y-2.5 rounded-xl border border-line bg-panel/60 p-3">
          <ToggleRow
            testId="toggle-exclude-analytics"
            checked={excludeFromAnalytics}
            onChange={setExcludeFromAnalytics}
            title={
              isTamil
                ? "பகுப்பாய்வு மற்றும் எண்ணிக்கையில் சேர்க்காதே"
                : "Exclude this customer's activity from analytics"
            }
            hint={
              isTamil
                ? "ஆன் செய்திருந்தால் இந்த சாட்டின் பழைய & புதிய செய்திகள், பதில்கள், ஆர்டர் தொகை மற்றும் unread எண்ணிக்கை Home, Reports, Campaign ROI ஆகியவற்றில் வராது. ஆஃப் செய்தால் பழைய விவரங்கள் மீண்டும் கணக்கில் சேரும்."
                : "Removes this customer's historical and future activity from Home KPIs, Reports, Campaign ROI, Engagement Segments, and unread counters while enabled. Turning this off restores their historical activity to totals."
            }
          />
          <div className="border-t border-line/70 pt-2.5">
            <ToggleRow
              testId="toggle-exclude-campaigns"
              checked={excludeFromCampaigns}
              onChange={setExcludeFromCampaigns}
              title={
                isTamil
                  ? "வருங்கால கேம்பெயின்களில் சேர்க்காதே"
                  : "Exclude from future campaigns & automated reminders"
              }
              hint={
                isTamil
                  ? "திட்டமிடப்பட்ட பிராட்காஸ்டுகள், புதிய கேம்பெயின்கள் மற்றும் தானியங்கி win-back / refill செய்திகள் இந்த நம்பருக்கு அனுப்பப்படாது. Archived-ல் இருந்து நேரடியாக டெஸ்ட் மெசேஜ் அனுப்பலாம்."
                  : "Prevents scheduled broadcasts, new campaigns, and auto win-back or refill reminders from reaching this contact. You can still message them directly inside Archived."
              }
            />
          </div>
          <div className="border-t border-line/70 pt-2.5">
            <ToggleRow
              testId="toggle-keep-archived"
              checked={keepArchived}
              onChange={setKeepArchived}
              title={
                isTamil
                  ? "புதிய மெசேஜ் அனுப்பினாலும் / வந்தாலும் Archived-லேயே வைத்திரு"
                  : "Keep chat archived when messages are sent or received"
              }
              hint={
                keepArchived
                  ? isTamil
                    ? "நீங்கள் Archived பகுதியில் மெசேஜ் அனுப்பினாலும் அல்லது பதில் வந்தாலும் இது Active Chats-க்கு வராது."
                    : "Sending messages or receiving replies keeps this chat in Archived."
                  : isTamil
                    ? "ஆஃப் செய்யப்பட்டுள்ளது: புதிய மெசேஜ் வந்தால் அல்லது அனுப்பினால் இது Active Chats-க்கு தானாக மீட்டெடுக்கப்படும் (மேலும் காப்பக விலக்குகள் நீங்கும்)."
                    : "Auto-restore enabled: a genuine inbound reply or successful outbound message returns this chat to Active Chats and ends archive exclusions."
              }
            />
          </div>
        </div>

        {/* Footer buttons */}
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
          {mode === "edit" ? (
            <button
              type="button"
              data-testid="restore-from-modal"
              disabled={pending}
              onClick={handleRestore}
              className="btn sm inline-flex items-center justify-center gap-1.5 text-emerald-600 dark:text-emerald-300"
            >
              <RotateCcw className="size-3.5" />
              {isTamil ? "Active Chats-க்கு மீட்டெடு" : "Restore to Active Chats"}
            </button>
          ) : (
            <span />
          )}
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button type="button" variant="secondary" disabled={pending} onClick={onClose}>
              {isTamil ? "ரத்து" : "Cancel"}
            </Button>
            <Button type="submit" variant="primary" disabled={pending} data-testid="confirm-archive-submit">
              {pending
                ? isTamil
                  ? "சேமிக்கிறது…"
                  : "Saving…"
                : mode === "edit"
                  ? isTamil
                    ? "அமைப்புகளைச் சேமி"
                    : "Save settings"
                  : isTamil
                    ? "காப்பகப்படுத்து"
                    : "Archive chat"}
            </Button>
          </div>
        </div>
      </form>
    </Sheet>
  );
}

function ToggleRow({
  testId,
  checked,
  onChange,
  title,
  hint,
}: {
  testId: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  title: string;
  hint: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-ink sm:text-[13px]">{title}</p>
        <p className="mt-0.5 text-[11.5px] leading-relaxed text-muted">{hint}</p>
      </div>
      <button
        type="button"
        role="switch"
        data-testid={testId}
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={
          checked
            ? "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-emerald-500 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            : "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-line transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        }
      >
        <span
          className={
            checked
              ? "inline-block size-4 translate-x-[18px] rounded-full bg-white shadow transition-transform"
              : "inline-block size-4 translate-x-[2px] rounded-full bg-white shadow transition-transform"
          }
        />
      </button>
    </div>
  );
}
