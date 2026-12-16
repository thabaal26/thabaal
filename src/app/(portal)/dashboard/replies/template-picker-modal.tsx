"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Copy, ExternalLink, FileText, Phone, Reply, Search, Send, ShoppingBag, X } from "@/components/icons";
import Link from "@/components/intent-link";
import { confirmAction } from "@/components/confirm";
import { toastResult } from "@/components/toast";
import { resolveTemplateWithAudit, unmappedVars, type TemplateButton, type VarMap } from "@/lib/template";
import { templateLabel } from "@/lib/plain-error";
import { sendToCustomer } from "../actions/send";
import { useLanguage } from "@/lib/i18n/context";

export type ChatTemplateOption = {
  id: string;
  name: string;
  language: string;
  category: "MARKETING" | "UTILITY" | "AUTHENTICATION";
  headerType: "NONE" | "TEXT" | "IMAGE";
  headerText: string | null;
  headerMediaUrl: string | null;
  body: string;
  footer: string | null;
  variables: unknown;
  buttons: unknown;
  codeExpiryMins: number | null;
  securityNote: boolean;
  businessAccountId: string | null;
};

export type ChatNumberOption = {
  id: string;
  label: string;
  displayPhone: string | null;
  businessAccountId: string;
};

const CAT_BADGE: Record<string, string> = {
  MARKETING: "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300",
  UTILITY: "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-300",
  AUTHENTICATION: "bg-violet-100 text-violet-900 dark:bg-violet-950/60 dark:text-violet-300",
};

const BTN_IC: Record<string, React.ComponentType<{ className?: string }>> = {
  QUICK_REPLY: Reply,
  URL: ExternalLink,
  PHONE_NUMBER: Phone,
  COPY_CODE: Copy,
  CATALOG: ShoppingBag,
};

/**
 * Inline WhatsApp Template Picker & Live Preview modal inside Chats.
 * Keeps agents inside `/dashboard/replies` (works whether the 24h window is open or closed).
 */
export function TemplatePickerModal({
  open,
  onClose,
  customer,
  templates,
  numbers,
  defaultSenderId = null,
  canSend,
  blockedReason,
  defaultImageUrl,
}: {
  open: boolean;
  onClose: () => void;
  customer: {
    id: string;
    name: string;
    phone: string;
    location?: string | null;
    region?: string | null;
    purchases?: string | null;
    extra?: unknown;
  };
  templates: ChatTemplateOption[];
  numbers: ChatNumberOption[];
  defaultSenderId?: string | null;
  canSend: boolean;
  blockedReason: string | null;
  defaultImageUrl?: string | null;
}) {
  const router = useRouter();
  const { isTamil } = useLanguage();
  const [search, setSearch] = useState("");
  const [cat, setCat] = useState<"ALL" | "MARKETING" | "UTILITY" | "AUTHENTICATION">("ALL");
  const [selectedId, setSelectedId] = useState<string>(templates[0]?.id ?? "");
  const [senderId, setSenderId] = useState<string>(defaultSenderId || (numbers[0]?.id ?? ""));

  useEffect(() => {
    if (open && defaultSenderId && numbers.some((n) => n.id === defaultSenderId)) {
      setSenderId(defaultSenderId);
    }
  }, [open, defaultSenderId, numbers]);
  const [otpCode, setOtpCode] = useState("");
  const [varOverridesByTpl, setVarOverridesByTpl] = useState<Record<string, Record<string, string>>>({});
  const [expandedPreviewTplId, setExpandedPreviewTplId] = useState<string | null>(null);
  const [previewRatio, setPreviewRatio] = useState<number | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);
  const [sending, startSend] = useTransition();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    setPreviewRatio(null);
    if (!open) return;
    const img = previewImgRef.current;
    if (img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setPreviewRatio(img.naturalWidth / img.naturalHeight);
    }
  }, [open, selectedId, cat, search]);

  if (!open) return null;

  const filtered = templates.filter((t) => {
    if (cat !== "ALL" && t.category !== cat) return false;
    if (!search.trim()) return true;
    const q = search.trim().toLowerCase();
    return (
      t.name.toLowerCase().includes(q) ||
      templateLabel(t.name).toLowerCase().includes(q) ||
      t.body.toLowerCase().includes(q)
    );
  });

  const activeTemplate =
    filtered.find((t) => t.id === selectedId) ??
    templates.find((t) => t.id === selectedId) ??
    filtered[0] ??
    null;

  const usableNumbers = numbers.filter(
    (n) => !activeTemplate?.businessAccountId || n.businessAccountId === activeTemplate.businessAccountId,
  );
  const pickedSender = usableNumbers.some((n) => n.id === senderId)
    ? senderId
    : (usableNumbers[0]?.id ?? "");

  const activeOverrides = activeTemplate ? (varOverridesByTpl[activeTemplate.id] ?? {}) : {};
  const missingSlots = activeTemplate
    ? unmappedVars({
        category: activeTemplate.category,
        body: activeTemplate.body,
        variables: (activeTemplate.variables ?? {}) as VarMap,
      })
    : [];

  const rendered = activeTemplate
    ? resolveTemplateWithAudit(
        {
          ...activeTemplate,
          headerText: activeTemplate.headerText ?? "",
          footer: activeTemplate.footer ?? "",
          variables: (activeTemplate.variables ?? {}) as VarMap,
        },
        customer,
        otpCode || undefined,
        activeOverrides,
      )
    : null;

  const unresolvedVariables = rendered?.unresolved ?? [];
  const canSendTemplate = Boolean(
    activeTemplate && canSend && !blockedReason && usableNumbers.length > 0 && unresolvedVariables.length === 0,
  );

  const buttons = (Array.isArray(activeTemplate?.buttons) ? activeTemplate?.buttons : []) as TemplateButton[];
  const headerImg =
    activeTemplate?.headerType === "IMAGE"
      ? activeTemplate.headerMediaUrl || defaultImageUrl || null
      : null;

  const handleSend = (force = false) => {
    if (!activeTemplate || !canSendTemplate) return;
    startSend(async () => {
      const cleanOverrides = Object.fromEntries(
        Object.entries(activeOverrides).filter(([, v]) => v.trim().length > 0),
      );
      const r = await sendToCustomer(
        customer.id,
        activeTemplate.id,
        pickedSender || null,
        force,
        otpCode || undefined,
        Object.keys(cleanOverrides).length > 0 ? cleanOverrides : undefined,
      );
      if (r.soft) {
        if (await confirmAction({ message: r.message ?? "Send anyway?", confirmLabel: "Send anyway" })) {
          handleSend(true);
        }
        return;
      }
      toastResult(r);
      if (r.ok) {
        router.refresh();
        onClose();
      }
    });
  };

  return (
    <div className="wa-tpl-backdrop" role="dialog" aria-modal="true" aria-label="Send WhatsApp Template" onClick={onClose}>
      <div className="wa-tpl-modal" onClick={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between gap-3 border-b border-line px-3 py-2 sm:px-4 sm:py-3">
          <div>
            <h3 className="text-base font-bold text-ink">
              {isTamil ? "WhatsApp டெம்ப்ளேட் அனுப்பு" : "Send WhatsApp Template"}
            </h3>
            <p className="text-xs text-muted">
              {isTamil ? `${customer.name}-க்கு அனுப்பும் முன் நேரடி மாதிரியைப் பார்க்கவும்.` : `Previewing live variables for ${customer.name}.`}
            </p>
          </div>
          <button type="button" className="wa-ib" onClick={onClose} aria-label="Close template picker">
            <X className="ic" />
          </button>
        </header>

        {!canSend && (
          <div className="border-b border-amber-300/60 bg-amber-50 dark:bg-amber-950/40 px-4 py-2 text-xs text-amber-900 dark:text-amber-200">
            {isTamil ? "மேலாளர்கள் அல்லது நிர்வாகிகள் மட்டுமே டெம்ப்ளேட் செய்திகளை அனுப்ப முடியும்." : "Only business managers or administrators can send approved WhatsApp templates."}
          </div>
        )}
        {blockedReason && (
          <div className="border-b border-red-300/60 bg-red-50 dark:bg-red-950/40 px-4 py-2 text-xs text-red-900 dark:text-red-200">
            {blockedReason}
          </div>
        )}

        <div className="wa-tpl-grid">
          {/* Left: Template search & selection list */}
          <div className="flex flex-col min-h-0 border-r border-line">
            <div className="p-3 space-y-2 border-b border-line">
              <div className="relative">
                <Search className="size-4 text-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={isTamil ? "டெம்ப்ளேட் தேடு…" : "Search approved templates…"}
                  className="field pl-8 py-1.5 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-1">
                {(["ALL", "MARKETING", "UTILITY", "AUTHENTICATION"] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setCat(k)}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                      cat === k ? "bg-[#FFC329] text-[#10283B]" : "bg-sunken text-muted hover:text-ink"
                    }`}
                  >
                    {k === "ALL" ? (isTamil ? "அனைத்தும்" : "All") : k.charAt(0) + k.slice(1).toLowerCase()}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-line">
              {filtered.length ? (
                filtered.map((t) => {
                  const selected = activeTemplate?.id === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setSelectedId(t.id)}
                      className={`w-full text-left px-3 py-2.5 transition hover:bg-sunken ${
                        selected ? "bg-brand-soft/60 border-l-4 border-l-brand" : ""
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-xs text-ink truncate">{templateLabel(t.name)}</span>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${CAT_BADGE[t.category] ?? ""}`}>
                          {t.category}
                        </span>
                      </div>
                      <p className="mt-1 text-[11.5px] text-muted line-clamp-2">{t.body}</p>
                    </button>
                  );
                })
              ) : (
                <p className="p-4 text-xs text-muted">
                  {isTamil ? "அங்கீகரிக்கப்பட்ட டெம்ப்ளேட்டுகள் இல்லை." : "No matching approved templates."}
                </p>
              )}
            </div>
          </div>

          {/* Right: Live WhatsApp Bubble Preview & Controls */}
          <div className="flex flex-col min-h-0">
            <div className="wa-tpl-preview-wall flex-1">
              {activeTemplate && rendered ? (
                (() => {
                  const compactBody = rendered.body.trim().replace(/\r?\n\s*\r?\n+/g, "\n");
                  const previewBodyLong =
                    compactBody.length > (headerImg ? 135 : 260) ||
                    compactBody.split(/\r?\n/).length > (headerImg ? 3 : 6);
                  const previewExpanded = expandedPreviewTplId === activeTemplate.id;
                  const displayBody = previewBodyLong && !previewExpanded ? compactBody : rendered.body;
                  const ratioClamped = previewRatio !== null ? Math.max(0.6, Math.min(2.2, previewRatio)) : 1.15;
                  const bubbleStyle = headerImg
                    ? { width: `min(290px, max(164px, ${Math.round(164 * ratioClamped)}px))`, maxWidth: "100%" }
                    : { width: "min(340px, 100%)", maxWidth: "100%" };
                  return (
                    <div className="mx-auto" style={bubbleStyle}>
                      <div className="rounded-[10px] bg-[#D9FDD3] dark:bg-[#005C4B] text-[#111B21] dark:text-[#E9EDEF] shadow-sm overflow-hidden">
                        {activeTemplate.headerType === "IMAGE" && (
                          headerImg ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              ref={previewImgRef}
                              src={headerImg}
                              alt="Template header"
                              onLoad={(e) => {
                                if (e.currentTarget.naturalWidth && e.currentTarget.naturalHeight) {
                                  setPreviewRatio(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight);
                                }
                              }}
                              className="block w-full h-auto"
                            />
                          ) : (
                            <div className="flex items-center gap-2 bg-black/5 px-3 py-3 text-xs text-muted">
                              <FileText className="size-4" /> Image header required (set in Templates or Branding)
                            </div>
                          )
                        )}
                        <div className="px-2.5 py-1.5 space-y-1">
                          <p className="text-[10px] font-semibold uppercase tracking-wide opacity-65">
                            {templateLabel(activeTemplate.name)} · {activeTemplate.language}
                          </p>
                          {activeTemplate.headerType === "TEXT" && rendered.header && (
                            <p className="font-bold text-[13px] leading-snug">{rendered.header}</p>
                          )}
                          <p
                            className={`whitespace-pre-wrap text-[12.5px] leading-[1.33] ${
                              previewBodyLong && !previewExpanded
                                ? headerImg
                                  ? "line-clamp-3"
                                  : "line-clamp-6"
                                : ""
                            }`}
                          >
                            {displayBody}
                          </p>
                          {previewBodyLong && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedPreviewTplId(previewExpanded ? null : activeTemplate.id)
                              }
                              className="text-left text-[11.8px] font-semibold text-[#008069] dark:text-[#25d366] hover:underline"
                            >
                              {previewExpanded
                                ? isTamil
                                  ? "சுருக்கு"
                                  : "Show less"
                                : isTamil
                                  ? "மேலும் படிக்க"
                                  : "Read more"}
                            </button>
                          )}
                          {rendered.footer && <p className="text-[11px] opacity-75">{rendered.footer}</p>}
                          <p className="text-right text-[10.5px] opacity-70">Now · ✓✓</p>
                        </div>
                        {buttons.length > 0 && (
                          <div className="border-t border-black/10 dark:border-white/10 divide-y divide-black/10 dark:divide-white/10">
                            {buttons.map((b, idx) => {
                              const Icon = BTN_IC[b.type] ?? ExternalLink;
                              return (
                                <div key={idx} className="flex items-center justify-center gap-1.5 py-1.5 px-2.5 text-[12px] font-semibold text-[#008069] dark:text-[#25d366]">
                                  <Icon className="size-3.5 shrink-0" />
                                  <span>{b.text}</span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()
              ) : (
                <div className="m-auto text-xs text-muted">Select a template to preview</div>
              )}
            </div>

            {activeTemplate && (missingSlots.length > 0 || unresolvedVariables.length > 0) && (
              <div className="border-t border-amber-300/60 bg-amber-50/90 dark:bg-amber-950/35 px-3 py-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                    <AlertTriangle className="size-3.5 shrink-0" />
                    {unresolvedVariables.length > 0
                      ? isTamil
                        ? `${unresolvedVariables.length} மாறி(கள்) நிரப்பப்பட வேண்டும் (${unresolvedVariables.map((n) => `{{${n}}}`).join(", ")})`
                        : `${unresolvedVariables.length} template variable${unresolvedVariables.length === 1 ? "" : "s"} need attention (${unresolvedVariables.map((n) => `{{${n}}}`).join(", ")})`
                      : isTamil
                        ? "அனைத்து மாறிகளும் நிரப்பப்பட்டுள்ளன."
                        : "All template variables supplied."}
                  </span>
                  <Link href={`/dashboard/templates/${activeTemplate.id}`} className="linkb text-[11px]">
                    {isTamil ? "டெம்ப்ளேட் அமைப்புகள்" : "Edit mappings"}
                  </Link>
                </div>
                {missingSlots.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {missingSlots.map((n) => (
                      <div key={n} className="flex items-center gap-1.5">
                        <label htmlFor={`tpl-var-${activeTemplate.id}-${n}`} className="text-[11px] font-mono font-semibold text-muted shrink-0">
                          {`{{${n}}}`}
                        </label>
                        <input
                          id={`tpl-var-${activeTemplate.id}-${n}`}
                          type="text"
                          value={activeOverrides[String(n)] ?? ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            setVarOverridesByTpl((prev) => ({
                              ...prev,
                              [activeTemplate.id]: {
                                ...(prev[activeTemplate.id] ?? {}),
                                [String(n)]: val,
                              },
                            }));
                          }}
                          placeholder={`Value for {{${n}}}`}
                          className="field py-1 text-xs"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeTemplate && (
              <div className="border-t border-line bg-panel p-2.5 sm:p-3 flex flex-wrap items-end gap-2 sm:gap-3">
                {usableNumbers.length > 0 && (
                  <div className="min-w-[160px] flex-1">
                    <label className="block text-[11px] font-semibold text-muted mb-1">
                      {isTamil ? "அனுப்பும் எண்" : "Send from"}
                    </label>
                    <select className="field py-1.5 text-xs" value={pickedSender} onChange={(e) => setSenderId(e.target.value)}>
                      {usableNumbers.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.label} {n.displayPhone ? `(${n.displayPhone})` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {activeTemplate.category === "AUTHENTICATION" && (
                  <div className="w-36">
                    <label className="block text-[11px] font-semibold text-muted mb-1">OTP Code</label>
                    <input
                      type="text"
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value.slice(0, 12))}
                      placeholder="Auto 6-digit"
                      className="field py-1.5 text-xs font-mono"
                    />
                  </div>
                )}
                <div className="flex items-center gap-2 ml-auto">
                  <button type="button" className="btn sm" onClick={onClose}>
                    {isTamil ? "ரத்து" : "Cancel"}
                  </button>
                  <button
                    type="button"
                    disabled={!canSendTemplate || sending}
                    onClick={() => handleSend(false)}
                    className="btn primary sm inline-flex items-center gap-1.5"
                  >
                    {sending ? <CheckCircle2 className="size-4 animate-pulse" /> : <Send className="size-4" />}
                    {sending ? (isTamil ? "அனுப்புகிறது…" : "Sending…") : isTamil ? "இப்போது அனுப்பு" : "Send template"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
