"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Pencil, Phone, ReceiptText, RotateCcw, ShieldCheck, Trash2, User, X } from "@/components/icons";
import Link from "@/components/intent-link";
import { confirmAction } from "@/components/confirm";
import { CustomFieldInputs } from "@/components/custom-field-inputs";
import { toastResult } from "@/components/toast";
import { fmtDate, fmtNumber } from "@/lib/format";
import { formatPhone } from "@/lib/phone";
import type { ChatArchiveState } from "@/lib/chat-archive-shared";
import type { CustomField } from "@/lib/custom-fields";
import type { AutomatedFieldRecord, BotHandoffContext } from "@/lib/engine/field-registry";
import { Avatar } from "./chat-list";
import { resolveAutomationCaptureAction, updateChatCustomerProfile } from "./actions/chat-customer-profile";
import { useLanguage } from "@/lib/i18n/context";

export type EditableCustomerProfile = {
  id: string;
  name: string;
  phone: string;
  otherPhones: string;
  location: string;
  region: string;
  purchases: string;
  tags: string[];
  extra: Record<string, string>;
  capturedAutomation?: AutomatedFieldRecord[];
  optInSource: string | null;
  optedOut: boolean;
  unreachable: boolean;
  isArchived: boolean;
  chatArchive?: ChatArchiveState | null;
  since: Date;
  updatedAt: string;
  orderCount: number;
  orders: {
    id: string;
    number: number;
    ref: string | null;
    total: number;
    currency: string;
    status: string;
    createdAt: Date;
  }[];
  automation: {
    paused: boolean;
    until: Date | null;
    reason: "paused" | "staff-typing" | null;
    handoffContext?: BotHandoffContext | null;
  };
};

const money = (n: number, currency = "INR") =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2 }).format(n);

const orderRef = (o: { number: number; ref?: string | null }) => o.ref ?? `RG-${o.number}`;

const ORDER_STATUS: Record<string, [string, string]> = {
  NEW: ["New", "புதியது"],
  CONFIRMED: ["Confirmed", "உறுதி"],
  PAID: ["Paid", "செலுத்தப்பட்டது"],
  DISPATCHED: ["Sent out", "அனுப்பப்பட்டது"],
  DELIVERED: ["Delivered", "டெலிவரி ஆனது"],
  CANCELLED: ["Cancelled", "ரத்து"],
};

const RESERVED_PREFIXES = ["loyalty-bonus:", "loyalty-adj:", "system:"];
const SYSTEM_TAGS = new Set(["customer", "lapsed", "interested", "inactive", "no-item-info"]);

function isSystemDisplayTag(tag: string, clientName: string) {
  const lower = tag.trim().toLowerCase();
  if (RESERVED_PREFIXES.some((p) => lower.startsWith(p))) return true;
  if (SYSTEM_TAGS.has(lower)) return true;
  const brandNorm = clientName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return Boolean(brandNorm && lower.replace(/[^a-z0-9]+/g, "") === brandNorm);
}

/**
 * Contact 360 drawer with view & inline edit modes and split RBAC:
 * - STAFF (`canOperate`): edit conversational fields + mark customer opted-out
 * - MANAGER / ADMIN (`canManage`): edit phones, opt back in with consent source, archive/restore
 */
export function ChatDetailsPanel({
  customer,
  clientName,
  regions,
  customFields,
  canOperate,
  canManage,
  createOrderHref,
  unpaidOrderCard,
  recentOffersSummary,
  onClose,
}: {
  customer: EditableCustomerProfile;
  clientName: string;
  regions: string[];
  customFields: CustomField[];
  canOperate: boolean;
  canManage: boolean;
  createOrderHref: string;
  unpaidOrderCard?: React.ReactNode;
  recentOffersSummary?: React.ReactNode;
  onClose: () => void;
}) {
  const router = useRouter();
  const { isTamil } = useLanguage();
  const [editing, setEditing] = useState(false);
  const [saving, startSave] = useTransition();

  const editableTags = customer.tags.filter((t) => !isSystemDisplayTag(t, clientName));
  const [name, setName] = useState(customer.name);
  const [location, setLocation] = useState(customer.location);
  const [region, setRegion] = useState(customer.region || regions[0] || "");
  const [purchases, setPurchases] = useState(customer.purchases);
  const [tagsInput, setTagsInput] = useState(editableTags.join(", "));
  const [extra, setExtra] = useState<Record<string, string>>(customer.extra);
  const [phone, setPhone] = useState(formatPhone(customer.phone));
  const [otherPhones, setOtherPhones] = useState(customer.otherPhones);
  const [optInSourceInput, setOptInSourceInput] = useState(customer.optInSource || "");

  const resetDraft = () => {
    setName(customer.name);
    setLocation(customer.location);
    setRegion(customer.region || regions[0] || "");
    setPurchases(customer.purchases);
    setTagsInput(editableTags.join(", "));
    setExtra(customer.extra);
    setPhone(formatPhone(customer.phone));
    setOtherPhones(customer.otherPhones);
    setOptInSourceInput(customer.optInSource || "");
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTags = tagsInput
      .split(/[,;|]/)
      .map((t) => t.trim())
      .filter(Boolean);

    startSave(async () => {
      const res = await updateChatCustomerProfile({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
        profile: {
          name,
          location: location || null,
          region: region || null,
          purchases: purchases || null,
          tags: parsedTags,
          ...(customFields.length > 0 ? { extra } : {}),
        },
        ...(canManage && (phone !== formatPhone(customer.phone) || otherPhones !== customer.otherPhones)
          ? { identity: { phone, otherPhones } }
          : {}),
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) {
        setEditing(false);
        router.refresh();
      }
    });
  };

  const handleOptOut = async () => {
    const ok = await confirmAction({
      title: isTamil ? "வாடிக்கையாளரை நிறுத்தவா?" : "Mark customer as opted out?",
      message: isTamil
        ? "இனி இவருக்கு விளம்பரச் செய்திகள் அனுப்பப்படாது."
        : "This customer will stop receiving marketing messages immediately.",
      confirmLabel: isTamil ? "நிறுத்து" : "Opt out",
      danger: true,
    });
    if (!ok) return;
    startSave(async () => {
      const res = await updateChatCustomerProfile({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
        consent: { optedOut: true },
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) router.refresh();
    });
  };

  const handleOptIn = async () => {
    const src = optInSourceInput.trim() || "Customer requested re-subscribe in chat";
    startSave(async () => {
      const res = await updateChatCustomerProfile({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
        consent: { optedOut: false, optInSource: src },
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) router.refresh();
    });
  };

  const handleArchiveToggle = async () => {
    const action = customer.isArchived ? "RESTORE" : "ARCHIVE";
    const ok = await confirmAction({
      title: action === "ARCHIVE" ? "Remove customer record?" : "Restore customer record?",
      message:
        action === "ARCHIVE"
          ? "Soft-deletes this customer record from active Customers lists while keeping historical chat, order, and payment records (outbound campaign & direct sends stop)."
          : "Restores this customer record back to active Customers lists.",
      confirmLabel: action === "ARCHIVE" ? "Remove record" : "Restore record",
      danger: action === "ARCHIVE",
    });
    if (!ok) return;
    startSave(async () => {
      const res = await updateChatCustomerProfile({
        customerId: customer.id,
        expectedUpdatedAt: customer.updatedAt,
        archive: { action },
      });
      toastResult({ ok: res.ok, message: res.message });
      if (res.ok) router.refresh();
    });
  };

  const visibleTags = customer.tags.filter((t) => !t.toLowerCase().startsWith("loyalty-bonus:") && !t.toLowerCase().startsWith("loyalty-adj:"));

  return (
    <aside className="wa-info" aria-label={isTamil ? "வாடிக்கையாளர் விவரம்" : "Contact info"}>
      <header>
        <button type="button" className="wa-ib" onClick={onClose} aria-label={isTamil ? "மூடு" : "Close contact info"}>
          <X aria-hidden className="ic" />
        </button>
        <h2 className="flex-1">{isTamil ? "வாடிக்கையாளர் விவரம்" : "Contact info"}</h2>
        {canOperate && !editing && (
          <button
            type="button"
            className="btn sm inline-flex items-center gap-1"
            onClick={() => {
              resetDraft();
              setEditing(true);
            }}
          >
            <Pencil className="size-3.5" /> {isTamil ? "திருத்து" : "Edit"}
          </button>
        )}
      </header>

      <div className="wa-hero">
        <Avatar name={customer.name} seed={customer.id} size="lg" />
        <h3 data-data>{customer.name}</h3>
        <p>{formatPhone(customer.phone)}</p>
        {customer.location && <p className="text-xs">{customer.location}{customer.region ? ` · ${customer.region}` : ""}</p>}
        <div className="acts">
          <Link className="btn sm" href={`/dashboard/customers/${customer.id}`}>
            <User aria-hidden className="ic" style={{ width: 15, height: 15 }} /> {isTamil ? "விவரக்குறிப்பு" : "Full profile"}
          </Link>
          <Link className="btn sm" href={`/dashboard/customers/${customer.id}#call`}>
            <Phone aria-hidden className="ic" style={{ width: 15, height: 15 }} /> {isTamil ? "அழைக்க" : "Call"}
          </Link>
          {canOperate && (
            <Link className="btn sm" href={createOrderHref}>
              <ReceiptText aria-hidden className="ic" style={{ width: 15, height: 15 }} /> {isTamil ? "ஆர்டர்" : "Order"}
            </Link>
          )}
        </div>
      </div>

      {editing ? (
        <div className="wa-sec">
          <div className="flex items-center justify-between mb-2">
            <h4>{isTamil ? "விவரங்களைத் திருத்து" : "Edit customer details"}</h4>
            <button
              type="button"
              className="linkb small"
              onClick={() => {
                resetDraft();
                setEditing(false);
              }}
            >
              {isTamil ? "ரத்து" : "Cancel"}
            </button>
          </div>
          <form onSubmit={handleSave} className="wa-edit-form">
            <div className="wa-edit-field">
              <label htmlFor="chat-edit-name">{isTamil ? "பெயர்" : "Name"}</label>
              <input id="chat-edit-name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} />
            </div>

            {canManage && (
              <>
                <div className="wa-edit-field">
                  <label htmlFor="chat-edit-phone">{isTamil ? "முதன்மை எண்" : "Primary phone"}</label>
                  <input id="chat-edit-phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 98765 43210" />
                </div>
                <div className="wa-edit-field">
                  <label htmlFor="chat-edit-other-phones">{isTamil ? "மற்ற எண்கள்" : "Other linked numbers"}</label>
                  <input id="chat-edit-other-phones" value={otherPhones} onChange={(e) => setOtherPhones(e.target.value)} placeholder="Comma separated" />
                </div>
              </>
            )}

            <div className="wa-edit-field">
              <label htmlFor="chat-edit-location">{isTamil ? "பகுதி / முகவரி" : "Area / location"}</label>
              <input id="chat-edit-location" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. Anna Nagar" />
            </div>

            {regions.length > 0 && (
              <div className="wa-edit-field">
                <label htmlFor="chat-edit-region">{isTamil ? "மண்டலம்" : "Region"}</label>
                <select id="chat-edit-region" value={region} onChange={(e) => setRegion(e.target.value)}>
                  <option value="">Not set</option>
                  {regions.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="wa-edit-field">
              <label htmlFor="chat-edit-tags">{isTamil ? "குறிச்சொற்கள் (Tags)" : "Tags (comma separated)"}</label>
              <input id="chat-edit-tags" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)} placeholder="vip, wholesale, repeat" />
            </div>

            <div className="wa-edit-field">
              <label htmlFor="chat-edit-notes">{isTamil ? "வழக்கமான பொருட்கள் / குறிப்பு (ஆர்டர்களை மாற்றாது)" : "Usual items / notes (profile only)"}</label>
              <textarea id="chat-edit-notes" rows={3} value={purchases} onChange={(e) => setPurchases(e.target.value)} placeholder="Preferences, repeat items, delivery notes (does not alter order records)" />
            </div>

            {customFields.length > 0 && (
              <div className="pt-1 space-y-2">
                <CustomFieldInputs fields={customFields} values={extra} onChange={setExtra} idPrefix={`chat-cf-${customer.id}`} />
              </div>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button type="submit" disabled={saving} className="btn primary sm flex-1 inline-flex items-center justify-center gap-1.5">
                <Check className="size-4" /> {saving ? (isTamil ? "சேமிக்கிறது…" : "Saving…") : isTamil ? "சேமி" : "Save changes"}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  resetDraft();
                  setEditing(false);
                }}
              >
                {isTamil ? "ரத்து" : "Cancel"}
              </button>
            </div>
          </form>
        </div>
      ) : (
        <>
          {unpaidOrderCard}

          <div className="wa-sec">
            <h4>{isTamil ? "விவரம்" : "About"}</h4>
            <dl>
              {customer.location && (
                <>
                  <dt>{isTamil ? "பகுதி" : "Area"}</dt>
                  <dd>
                    {customer.location}
                    {customer.region && customer.region !== "Not sure" ? ` (${customer.region})` : ""}
                  </dd>
                </>
              )}
              <dt>{isTamil ? "ஆர்டர்கள்" : "Orders"}</dt>
              <dd>{fmtNumber(customer.orderCount)}</dd>
              <dt>{isTamil ? "சேர்ந்தது" : "Customer since"}</dt>
              <dd>{fmtDate(customer.since, "d MMM yyyy")}</dd>
              {(customer.optedOut || customer.unreachable) && (
                <>
                  <dt>{isTamil ? "செய்திகள்" : "Offers"}</dt>
                  <dd style={{ color: "var(--bad)" }}>
                    {customer.optedOut
                      ? isTamil
                        ? "வேண்டாம் என்றார்"
                        : "Opted out"
                      : isTamil
                        ? "WhatsApp-ல் பெற முடியாது"
                        : "Can't receive on WhatsApp"}
                  </dd>
                </>
              )}
            </dl>
          </div>

          {visibleTags.length > 0 && (
            <div className="wa-sec">
              <h4>{isTamil ? "குறிச்சொற்கள்" : "Tags"}</h4>
              <div className="wa-tags">
                {visibleTags.map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </div>
            </div>
          )}

          {customFields.length > 0 && Object.values(customer.extra).some(Boolean) && (
            <div className="wa-sec">
              <h4>{isTamil ? "கூடுதல் விவரங்கள்" : "Custom fields"}</h4>
              <dl>
                {customFields.map((f) =>
                  customer.extra[f.key] ? (
                    <span key={f.key} className="contents">
                      <dt>{f.label}</dt>
                      <dd>{customer.extra[f.key]}</dd>
                    </span>
                  ) : null,
                )}
              </dl>
            </div>
          )}

          {(customer.capturedAutomation?.length ?? 0) > 0 && (
            <div className="wa-sec space-y-2" data-testid="captured-by-chatbot">
              <h4>{isTamil ? "சாட்பாட் சேகரித்த விவரங்கள்" : "Captured by Chatbot"}</h4>
              <div className="space-y-2">
                {customer.capturedAutomation!.map((cf) => (
                  <div key={cf.key} className="rounded-control border border-line bg-sunken/40 p-2 text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <strong>{cf.label}</strong>
                      <span className={`pill ${cf.pendingValue ? "warn" : cf.verified ? "ok" : "mute"}`}>
                        {cf.pendingValue
                          ? isTamil
                            ? "புதிய மாற்றம் உள்ளது"
                            : "Conflict / Pending review"
                          : cf.verified
                            ? isTamil
                              ? "சரிபார்க்கப்பட்டது"
                              : "Verified"
                            : isTamil
                              ? "சரிபார்ப்பு தேவை"
                              : "Unverified candidate"}
                      </span>
                    </div>
                    {cf.value && (
                      <p className="text-ink break-words">
                        <span className="muted">{isTamil ? "தற்போதைய மதிப்பு: " : "Saved: "}</span>
                        {cf.value}
                      </p>
                    )}
                    {cf.pendingValue && (
                      <div className="rounded bg-amber-500/10 border border-amber-500/30 p-1.5 space-y-1">
                        <p className="text-ink break-words">
                          <span className="muted">{isTamil ? "புதிய சாட்பாட் மதிப்பு: " : "New captured: "}</span>
                          <strong>{cf.pendingValue}</strong>
                        </p>
                        {canOperate && (
                          <div className="flex flex-wrap gap-1">
                            <button
                              type="button"
                              className="btn sm primary"
                              disabled={saving}
                              onClick={() =>
                                startSave(async () => {
                                  const res = await resolveAutomationCaptureAction({
                                    customerId: customer.id,
                                    fieldKey: cf.key,
                                    decision: "CONFIRM_PENDING",
                                    expectedPendingValue: cf.pendingValue,
                                    expectedValue: cf.value,
                                  });
                                  toastResult({ ok: res.ok, message: res.message });
                                  if (res.ok) router.refresh();
                                })
                              }
                            >
                              {isTamil ? "புதியதை உறுதி செய்" : "Confirm new"}
                            </button>
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={saving}
                              onClick={() =>
                                startSave(async () => {
                                  const res = await resolveAutomationCaptureAction({
                                    customerId: customer.id,
                                    fieldKey: cf.key,
                                    decision: "KEEP_EXISTING",
                                    expectedPendingValue: cf.pendingValue,
                                    expectedValue: cf.value,
                                  });
                                  toastResult({ ok: res.ok, message: res.message });
                                  if (res.ok) router.refresh();
                                })
                              }
                            >
                              {isTamil ? "பழையதை வைத்திரு" : "Keep existing"}
                            </button>
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={saving}
                              onClick={() =>
                                startSave(async () => {
                                  const res = await resolveAutomationCaptureAction({
                                    customerId: customer.id,
                                    fieldKey: cf.key,
                                    decision: "DISMISS_PENDING",
                                    expectedPendingValue: cf.pendingValue,
                                    expectedValue: cf.value,
                                  });
                                  toastResult({ ok: res.ok, message: res.message });
                                  if (res.ok) router.refresh();
                                })
                              }
                            >
                              {isTamil ? "நிராகரி" : "Dismiss"}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {!cf.pendingValue && !cf.verified && canOperate && (
                      <button
                        type="button"
                        className="btn sm ghost"
                        disabled={saving}
                        onClick={() =>
                          startSave(async () => {
                            const res = await resolveAutomationCaptureAction({
                              customerId: customer.id,
                              fieldKey: cf.key,
                              decision: "MARK_VERIFIED",
                              expectedValue: cf.value,
                            });
                            toastResult({ ok: res.ok, message: res.message });
                            if (res.ok) router.refresh();
                          })
                        }
                      >
                        {isTamil ? "சரிபார்த்ததாகக் குறி" : "Verify"}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {customer.orders.length > 0 && (
            <div className="wa-sec">
              <h4>{isTamil ? "சமீபத்திய ஆர்டர்கள்" : "Latest orders"}</h4>
              <ul>
                {customer.orders.map((o) => (
                  <li key={o.id}>
                    <span>
                      {orderRef(o)} · <span className="muted">{fmtDate(o.createdAt, "d MMM")}</span>
                    </span>
                    <span>
                      {money(o.total, o.currency)} ·{" "}
                      <span className="muted">{(ORDER_STATUS[o.status] ?? [o.status, o.status])[isTamil ? 1 : 0]}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {customer.purchases && (
            <div className="wa-sec">
              <h4>{isTamil ? "குறிப்புகள் / வாங்கியவை" : "Bought before / notes"}</h4>
              <p style={{ fontSize: 13.5, whiteSpace: "pre-wrap" }}>{customer.purchases}</p>
            </div>
          )}

          {recentOffersSummary}

          {/* Consent & Safety Controls (Asymmetric RBAC) */}
          {canOperate && (
            <div className="wa-sec space-y-2.5">
              <h4>{isTamil ? "சம்மதம் மற்றும் மேலாண்மை" : "Consent & controls"}</h4>
              <div className="flex items-start gap-2 text-xs text-muted">
                <ShieldCheck className="size-4 shrink-0 text-[#00a884] mt-0.5" />
                <span>
                  {customer.optedOut
                    ? "Opted out of promotional campaigns."
                    : customer.optInSource
                      ? `Opt-in: ${customer.optInSource}`
                      : "No opt-in source recorded."}
                </span>
              </div>

              {!customer.optedOut ? (
                <button type="button" disabled={saving} onClick={handleOptOut} className="btn sm w-full text-danger">
                  {isTamil ? "விளம்பரச் செய்திகளை நிறுத்து (Opt out)" : "Mark opted out"}
                </button>
              ) : canManage ? (
                <div className="space-y-2">
                  <input
                    type="text"
                    value={optInSourceInput}
                    onChange={(e) => setOptInSourceInput(e.target.value)}
                    placeholder="Consent source (e.g. Customer asked to resume)"
                    className="field text-xs py-1.5"
                  />
                  <button type="button" disabled={saving} onClick={handleOptIn} className="btn sm primary w-full">
                    {isTamil ? "மீண்டும் அனுமதி (Opt back in)" : "Opt back in (Manager)"}
                  </button>
                </div>
              ) : null}

              {canManage && (
                <button type="button" disabled={saving} onClick={handleArchiveToggle} className="btn sm w-full inline-flex items-center justify-center gap-1.5">
                  {customer.isArchived ? <RotateCcw className="size-3.5" /> : <Trash2 className="size-3.5" />}
                  {customer.isArchived ? "Restore customer record" : "Remove customer record"}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
