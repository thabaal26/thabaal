"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Check,
  CheckCheck,
  CheckCircle2,
  CircleAlert,
  Clock,
  Copy,
  CreditCard,
  ExternalLink,
  FileText,
  Info,
  MapPin,
  Megaphone,
  Phone,
  Reply,
  ShoppingBag,
  Sparkles,
  User,
} from "@/components/icons";
import { MediaLightbox, ReplyMedia } from "@/components/reply-media";
import { parseOutboundBody } from "@/lib/chat/body-media";
import { cn } from "@/lib/cn";
import { fmtDate } from "@/lib/format";
import { plainError, templateLabel } from "@/lib/plain-error";
import { T } from "@/app/dashboard/portal-ui";
import { groupBubbles, type BubbleCandidate } from "@/lib/chat/bubble-grouping";
import { safeHistoricalUrl, safeHistoricalPhone } from "@/lib/chat/url-sanitizer";
import type {
  ContactCardData,
  LocationCardData,
  OrderCardData,
  PaymentCardData,
  QuotedPreview,
  ReferralInfo,
} from "@/lib/conversation/normalize";
import type { HistoricalTemplateResult, TemplateRenderSnapshotV1 } from "@/lib/whatsapp/template-snapshot";
import type { InteractivePresentationSource } from "@/lib/whatsapp/interactive-presentation";

export type TemplateButton = {
  type: "QUICK_REPLY" | "URL" | "PHONE_NUMBER" | "COPY_CODE" | "ORDER_DETAILS" | "CATALOG" | string;
  text: string;
  url?: string;
  phone?: string;
  phone_number?: string;
};

export type ConversationEntry =
  | {
      at: Date;
      type: "out";
      id: string;
      conversationId?: string;
      actorKey?: string;
      waMessageId?: string | null;
      template: string;
      campaign: string | null;
      status: string;
      body: string | null;
      readAt: Date | null;
      error: string | null;
      via: string | null;
      fromSender?: string | null;
      headerType?: string | null;
      headerText?: string | null;
      headerMediaUrl?: string | null;
      footer?: string | null;
      buttons?: TemplateButton[] | null;
      isSkippedNotice?: boolean;
      historicalTemplate?: HistoricalTemplateResult;
      interactivePresentationSource?: InteractivePresentationSource;
      interactiveSnapshot?: TemplateRenderSnapshotV1;
      displayKind?: "TEXT" | "IMAGE" | "DOCUMENT" | "CATALOG" | "PAYMENT" | "INTERACTIVE" | "TEMPLATE";
      documentName?: string | null;
      quotedMessage?: QuotedPreview | null;
      orderDetails?: OrderCardData | null;
      paymentDetails?: PaymentCardData | null;
      bubblePosition?: "SINGLE" | "FIRST" | "MIDDLE" | "LAST";
    }
  | {
      at: Date;
      type: "in";
      id: string;
      conversationId?: string;
      actorKey?: string;
      waMessageId?: string | null;
      text: string;
      kind: string;
      mediaId: string | null;
      mediaType: string | null;
      handled?: boolean;
      via: string | null;
      fromSender?: string | null;
      displayKind?:
        | "TEXT"
        | "IMAGE"
        | "VIDEO"
        | "AUDIO"
        | "DOCUMENT"
        | "STICKER"
        | "LOCATION"
        | "CONTACT"
        | "REACTION"
        | "ORDER"
        | "PAYMENT"
        | "BUTTON"
        | "UNSUPPORTED";
      caption?: string | null;
      documentName?: string | null;
      quotedMessage?: QuotedPreview | null;
      referral?: ReferralInfo | null;
      orderDetails?: OrderCardData | null;
      paymentDetails?: PaymentCardData | null;
      locationDetails?: LocationCardData | null;
      contactDetails?: ContactCardData | null;
      unsupportedReason?: string | null;
      bubblePosition?: "SINGLE" | "FIRST" | "MIDDLE" | "LAST";
    };

/** Sent from the chat box or a plain reply: no template label badge needed above the message. */
const TYPED = new Set(["Typed reply", "Media reply", "AI auto-reply", "Freeform reply", "Auto reply"]);

const money = (n: number, currency = "INR") =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2 }).format(n);

/** Renders WhatsApp's *bold*, _italic_, ~strike~ and ```mono``` formatting, plus clickable links. */
function formatWa(text: string): ReactNode[] {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|```[^`]+```|https?:\/\/[^\s]+)/g);
  return parts.map((p, i) => {
    if (/^\*[^*]+\*$/.test(p)) return <strong key={i} className="font-semibold">{p.slice(1, -1)}</strong>;
    if (/^_[^_]+_$/.test(p)) return <em key={i}>{p.slice(1, -1)}</em>;
    if (/^~[^~]+~$/.test(p)) return <s key={i}>{p.slice(1, -1)}</s>;
    if (/^```[^`]+```$/.test(p)) return <code key={i} className="font-mono text-xs bg-black/5 dark:bg-white/10 px-1 py-0.5 rounded">{p.slice(3, -3)}</code>;
    if (/^https?:\/\/[^\s]+$/.test(p)) {
      return (
        <a key={i} href={p} target="_blank" rel="noreferrer" className="text-wa-link hover:underline break-all text-[#027eb5] dark:text-[#53bdeb]">
          {p}
        </a>
      );
    }
    return p;
  });
}

function compactBlankLines(text: string): string {
  return text.trim().replace(/\r?\n\s*\r?\n+/g, "\n");
}

function shouldCollapseTemplateBody(text: string, hasMedia: boolean): boolean {
  const normalized = compactBlankLines(text);
  if (!normalized) return false;
  const maxChars = hasMedia ? 135 : 260;
  const maxLines = hasMedia ? 3 : 6;
  if (normalized.length > maxChars) return true;
  return normalized.split(/\r?\n/).length > maxLines;
}

/** Keeps tall promotional & text template messages compact in chat view while letting agents toggle exact full copy inline. */
function ExpandableTemplateBody({
  text,
  hasMedia,
}: {
  text: string;
  hasMedia: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = shouldCollapseTemplateBody(text, hasMedia);
  const clamped = collapsible && !expanded;
  const displayBody = clamped ? compactBlankLines(text) : text;

  return (
    <>
      <div
        className={cn(
          "wa-template-body",
          clamped && "wa-template-body--clamped",
          clamped && !hasMedia && "wa-template-body--clamped-text",
        )}
      >
        {formatWa(displayBody)}
      </div>
      {collapsible && (
        <button
          type="button"
          className="wa-template-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <T ta="சுருக்கு">Show less</T> : <T ta="மேலும் படிக்க">Read more</T>}
        </button>
      )}
    </>
  );
}

/** Measures loaded header flyer aspect ratio so marketing template bubbles scale proportionally while keeping full-width top images uncropped. */
function useTemplateMediaAspect(mediaKey?: string | null) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [ratio, setRatio] = useState<number | null>(null);

  useEffect(() => {
    setRatio(null);
    const img = cardRef.current?.querySelector(".wa-template-media img") as HTMLImageElement | null;
    if (img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setRatio(img.naturalWidth / img.naturalHeight);
    }
  }, [mediaKey]);

  const handleLoadCapture = (e: React.SyntheticEvent<HTMLDivElement>) => {
    const target = e.target;
    if (target instanceof HTMLImageElement && target.naturalWidth > 0 && target.naturalHeight > 0) {
      setRatio(target.naturalWidth / target.naturalHeight);
    }
  };

  const cardStyle =
    ratio !== null
      ? ({ "--tpl-img-ratio": String(Math.max(0.6, Math.min(2.2, ratio))) } as CSSProperties)
      : undefined;

  return { cardRef, cardStyle, handleLoadCapture };
}

const BTN_ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  QUICK_REPLY: Reply,
  URL: ExternalLink,
  PHONE_NUMBER: Phone,
  COPY_CODE: Copy,
  ORDER_DETAILS: CreditCard,
  ORDER_STATUS: Clock,
  CATALOG: ShoppingBag,
  ADDRESS: MapPin,
  LOCATION: MapPin,
  LIST: FileText,
  CALL_PERMISSION: Phone,
};

/** WhatsApp-style ticks for an outgoing message, always with words for screen readers. */
function Ticks({ status }: { status: string }) {
  const label = { QUEUED: "Queued", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Failed", SKIPPED: "Skipped" }[status] ?? status;
  const icon =
    status === "READ" ? (
      <CheckCheck aria-hidden className="size-3.5 text-[#53BDEB]" />
    ) : status === "DELIVERED" ? (
      <CheckCheck aria-hidden className="size-3.5 text-[#54656F] dark:text-[#8696A0]" />
    ) : status === "SENT" ? (
      <Check aria-hidden className="size-3.5 text-[#54656F] dark:text-[#8696A0]" />
    ) : status === "FAILED" ? (
      <CircleAlert aria-hidden className="size-3.5 text-danger" />
    ) : (
      <Clock aria-hidden className="size-3 text-[#54656F] dark:text-[#8696A0]" />
    );
  return (
    <span className={cn("inline-flex items-center gap-1", status === "FAILED" && "font-medium text-danger")}>
      {icon}
      <span className={status === "FAILED" || status === "SKIPPED" || status === "QUEUED" ? "" : "sr-only"}>{label}</span>
    </span>
  );
}

function CopyCodeButton({ label, code, className }: { label: string; code?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const value = code?.trim() || label;
  return (
    <button
      type="button"
      className={cn(className ?? "wa-card-btn w-full")}
      onClick={() => {
        navigator.clipboard?.writeText(value).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
    >
      <Copy aria-hidden className="ic size-3.5 shrink-0" />
      <span>{copied ? "Copied!" : label}</span>
    </button>
  );
}

function HistoricalTemplateImage({
  src,
  unavailable = false,
  alt,
  onOpenLightbox,
}: {
  src?: string | null;
  unavailable?: boolean;
  alt: string;
  onOpenLightbox?: (src: string, alt: string) => void;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const imageUnavailable = unavailable || !src || failedUrl === src;

  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth === 0 && src) {
      setFailedUrl(src);
    }
  }, [src]);

  if (imageUnavailable) {
    return (
      <div className="wa-template-media-fallback" role="img" aria-label="Original template image unavailable">
        <span aria-hidden="true">▧</span>
        <span>Image unavailable</span>
      </div>
    );
  }

  const imgEl = (
    // eslint-disable-next-line @next/next/no-img-element -- preserved historical template header media
    <img
      ref={imgRef}
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailedUrl(src)}
    />
  );

  return (
    <div className="wa-template-media">
      {onOpenLightbox ? (
        <button
          type="button"
          onClick={() => onOpenLightbox(src, alt)}
          className="wa-template-media-btn"
          aria-label="Enlarge template image"
        >
          {imgEl}
        </button>
      ) : (
        imgEl
      )}
    </div>
  );
}

function HistoricalTemplateCard({
  snapshot,
  integritySource,
  campaign,
  time,
  status,
  via,
  onOpenLightbox,
}: {
  snapshot: TemplateRenderSnapshotV1;
  integritySource: "SNAPSHOT" | "LEGACY_BACKFILL" | "LEGACY_CAPTURE";
  campaign?: string | null;
  time: ReactNode;
  status: string;
  via: string | null;
  onOpenLightbox?: (src: string, alt: string) => void;
}) {
  const header = snapshot.header;
  const mediaUrl = safeHistoricalUrl(header?.media?.storageKey || header?.media?.filename);
  const { cardRef, cardStyle, handleLoadCapture } = useTemplateMediaAspect(mediaUrl);
  const isLegacy = integritySource === "LEGACY_BACKFILL" || integritySource === "LEGACY_CAPTURE";
  const provenanceText =
    integritySource === "LEGACY_BACKFILL"
      ? "Historical layout reconstructed from the verified template definition recorded before sending. Original send-time payload was not stored."
      : "Original template media and button layout were not retained. Showing the saved message text.";
  const templateTitle = campaign ? `${templateLabel(snapshot.template.name)} · ${campaign}` : templateLabel(snapshot.template.name);
  const hasQuotedMediaFallback = snapshot.provenance?.mediaDisposition === "MISSING_AT_BACKFILL";

  return (
    <div
      ref={cardRef}
      onLoadCapture={handleLoadCapture}
      style={cardStyle}
      className={cn("wa-template-card", isLegacy && "wa-template-card-legacy")}
    >
      {header?.kind === "IMAGE" && (
        <HistoricalTemplateImage
          src={mediaUrl}
          unavailable={hasQuotedMediaFallback || !mediaUrl}
          alt={templateLabel(snapshot.template.name)}
          onOpenLightbox={onOpenLightbox}
        />
      )}
      {header?.kind === "DOCUMENT" && mediaUrl && (
        <div className="px-2.5 pt-2">
          <a href={mediaUrl} target="_blank" rel="noopener noreferrer" className="wa-file">
            <FileText aria-hidden className="size-4 shrink-0 text-[#00a884]" />
            <span className="truncate">{header.media?.filename || "Open document"}</span>
            <ExternalLink aria-hidden className="size-3.5 shrink-0 opacity-65" />
          </a>
        </div>
      )}
      {header?.kind === "VIDEO" && mediaUrl && (
        <div className="wa-template-media">
          <video src={mediaUrl} controls preload="metadata" className="wa-template-video" />
        </div>
      )}
      {header?.kind === "TEXT" && header.text && (
        <div className="wa-template-header-text">{formatWa(header.text)}</div>
      )}
      <div className="wa-template-content">
        <ExpandableTemplateBody
          text={snapshot.body.text}
          hasMedia={header?.kind === "IMAGE" || header?.kind === "VIDEO"}
        />
        {snapshot.footer?.text && <div className="wa-template-footer">{snapshot.footer.text}</div>}
        <div className="wa-meta wa-meta--template">
          <span className="wa-template-label" title={templateTitle}>
            Template
          </span>
          {isLegacy && (
            <button
              type="button"
              className="wa-history-info"
              title={provenanceText}
              aria-label={provenanceText}
            >
              ⓘ
            </button>
          )}
          <span className="wa-meta-time">
            {via && <T ta={`${via}-லிருந்து · `}>{`from ${via} · `}</T>}
            {time}
          </span>
          <WaTicks status={status} />
        </div>
      </div>
      {snapshot.buttons.length > 0 && (
        <div className="wa-template-actions">
          {snapshot.buttons.map((b) => {
            const typeUpper = b.type.toUpperCase();
            const isUrl = typeUpper === "URL";
            const isPhone = typeUpper === "PHONE_NUMBER";
            const isCopy = typeUpper === "COPY_CODE";
            const validUrl = isUrl ? safeHistoricalUrl(b.resolvedUrl) : null;
            const validPhone = isPhone ? safeHistoricalPhone(b.phoneNumber) : null;
            const href = validUrl ?? validPhone ?? undefined;
            const Icon = BTN_ICON[typeUpper] ?? ExternalLink;

            if (isCopy) {
              return (
                <CopyCodeButton
                  key={`${b.index}-${b.type}`}
                  className="wa-template-action"
                  label={b.label}
                  code={b.quickReplyPayload}
                />
              );
            }
            if (href) {
              return (
                <a
                  key={`${b.index}-${b.type}`}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="wa-template-action"
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span>{b.label}</span>
                </a>
              );
            }
            return (
              <span
                key={`${b.index}-${b.type}`}
                className="wa-template-action wa-template-action--display"
              >
                <Icon aria-hidden className="size-3.5 shrink-0" />
                <span>{b.label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function InteractiveMessageCard({
  snapshot,
  presentationSource,
  displayKind,
  time,
  status,
  via,
}: {
  snapshot: TemplateRenderSnapshotV1;
  presentationSource: InteractivePresentationSource;
  displayKind?: string;
  time: ReactNode;
  status: string;
  via: string | null;
}) {
  const isLegacyStatic = presentationSource === "LEGACY_STATIC_CONTRACT";
  const label = snapshot.template.name;
  const legacyNote = "Button layout inferred from fixed WhatsApp interactive message type; original interactive payload was not stored.";

  return (
    <div
      className={cn("wa-template-card", isLegacyStatic && "wa-template-card-legacy")}
    >
      {snapshot.header?.kind === "TEXT" && snapshot.header.text && (
        <div className="wa-template-header-text">{formatWa(snapshot.header.text)}</div>
      )}
      <div className="wa-template-content">
        <p className={cn("wa-lbl mb-1", (displayKind === "CATALOG" || displayKind === "PAYMENT") && "tap")}>
          {displayKind === "CATALOG" ? (
            <ShoppingBag aria-hidden className="ic" />
          ) : displayKind === "PAYMENT" ? (
            <CreditCard aria-hidden className="ic" />
          ) : (
            <Info aria-hidden className="ic" />
          )}
          <span>{label}</span>
          {isLegacyStatic && (
            <button type="button" className="wa-history-info" title={legacyNote} aria-label={legacyNote}>
              ⓘ
            </button>
          )}
        </p>
        <ExpandableTemplateBody
          text={snapshot.body.text}
          hasMedia={snapshot.header?.kind === "IMAGE" || snapshot.header?.kind === "VIDEO"}
        />
        {snapshot.footer?.text && <div className="wa-template-footer">{snapshot.footer.text}</div>}
        <div className="wa-meta wa-meta--template">
          <span className="wa-meta-time">
            {via && <T ta={`${via}-லிருந்து · `}>{`from ${via} · `}</T>}
            {time}
          </span>
          <WaTicks status={status} />
        </div>
      </div>
      {snapshot.buttons.length > 0 && (
        <div className="wa-template-actions">
          {snapshot.buttons.map((b) => {
            const typeUpper = b.type.toUpperCase();
            const isUrl = typeUpper === "URL";
            const isPhone = typeUpper === "PHONE_NUMBER";
            const isCopy = typeUpper === "COPY_CODE";
            const validUrl = isUrl ? safeHistoricalUrl(b.resolvedUrl) : null;
            const validPhone = isPhone ? safeHistoricalPhone(b.phoneNumber) : null;
            const href = validUrl ?? validPhone ?? undefined;
            const Icon = BTN_ICON[typeUpper] ?? ExternalLink;

            if (isCopy) {
              return (
                <CopyCodeButton
                  key={`${b.index}-${b.type}`}
                  className="wa-template-action"
                  label={b.label}
                  code={b.quickReplyPayload}
                />
              );
            }
            if (href) {
              return (
                <a
                  key={`${b.index}-${b.type}`}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="wa-template-action"
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span>{b.label}</span>
                </a>
              );
            }
            return (
              <span
                key={`${b.index}-${b.type}`}
                className="wa-template-action wa-template-action--display"
              >
                <Icon aria-hidden className="size-3.5 shrink-0" />
                <span>{b.label}</span>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function HistoricalTemplateRenderer({
  value,
  campaign,
  time,
  status,
  via,
  onOpenLightbox,
}: {
  value: HistoricalTemplateResult;
  campaign?: string | null;
  time: ReactNode;
  status: string;
  via: string | null;
  onOpenLightbox?: (src: string, alt: string) => void;
}) {
  switch (value.source) {
    case "SNAPSHOT": {
      const source =
        value.snapshot.provenance?.kind === "LEGACY_TEMPLATE_BACKFILL" ? "LEGACY_BACKFILL" : "SNAPSHOT";
      return (
        <HistoricalTemplateCard
          snapshot={value.snapshot}
          integritySource={source}
          campaign={campaign}
          time={time}
          status={status}
          via={via}
          onOpenLightbox={onOpenLightbox}
        />
      );
    }
    case "LEGACY_CAPTURE":
      return (
        <HistoricalTemplateCard
          snapshot={value.snapshot}
          integritySource="LEGACY_CAPTURE"
          campaign={campaign}
          time={time}
          status={status}
          via={via}
          onOpenLightbox={onOpenLightbox}
        />
      );
    case "UNAVAILABLE":
      return (
        <div className="wa-template-fallback">
          <div className="wa-template-label mb-1">Template</div>
          <div>Historical message content unavailable</div>
        </div>
      );
    case "INTEGRITY_ERROR":
      return (
        <div className="wa-template-fallback wa-template-integrity-error">
          <div className="wa-template-label mb-1">Template</div>
          <div>Historical message could not be verified</div>
        </div>
      );
    default: {
      const exhaustive: never = value;
      return exhaustive;
    }
  }
}

function QuotedStrip({
  quote,
  onJump,
}: {
  quote: QuotedPreview;
  onJump?: (id: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onJump?.(quote.id)}
      className="wa-quote"
      title="Jump to quoted message"
    >
      <span className="wa-quote-who">{quote.label}</span>
      <span className="wa-quote-txt">{quote.text}</span>
    </button>
  );
}

function ReferralBadge({ referral }: { referral: ReferralInfo }) {
  const label = referral.headline || (referral.sourceType ? `From ${referral.sourceType.toLowerCase()} ad` : "From WhatsApp ad");
  return (
    <div className="wa-ref-chip" title={referral.sourceId ? `Ad ID: ${referral.sourceId}` : undefined}>
      <Megaphone aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{label}</span>
    </div>
  );
}

function LocationCard({ loc }: { loc: LocationCardData }) {
  const safeMap = safeHistoricalUrl(loc.mapUrl);
  return (
    <div className="wa-rich-card">
      <div className="wa-loc-banner">
        <MapPin aria-hidden className="size-5 shrink-0 text-emerald-700 dark:text-emerald-300" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-[13.5px] leading-snug">{loc.label}</p>
          {loc.latitude !== undefined && loc.longitude !== undefined && (
            <p className="text-[11px] opacity-75 font-mono">
              {loc.latitude.toFixed(5)}, {loc.longitude.toFixed(5)}
            </p>
          )}
        </div>
      </div>
      {safeMap && (
        <a href={safeMap} target="_blank" rel="noreferrer" className="wa-rich-link">
          <ExternalLink aria-hidden className="size-3.5" /> Open in Google Maps
        </a>
      )}
    </div>
  );
}

function ContactCard({ contact }: { contact: ContactCardData }) {
  return (
    <div className="wa-rich-card wa-contact-card">
      <span className="wa-contact-av" aria-hidden>
        <User className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-semibold uppercase tracking-wide opacity-70">Shared Contact</p>
        <p className="font-semibold text-[13.5px] truncate">{contact.names.join(", ")}</p>
      </div>
    </div>
  );
}

function OrderCartCard({ order }: { order: OrderCardData }) {
  return (
    <div className="wa-rich-card wa-order-card">
      <div className="wa-order-hd">
        <span className="inline-flex items-center gap-1.5 font-semibold text-xs">
          <ShoppingBag aria-hidden className="size-3.5 shrink-0 text-[#00a884]" />
          <span>Order {order.ref}</span>
        </span>
        <span className="wa-order-pill">{order.status}</span>
      </div>
      {order.items.length > 0 && (
        <ul className="wa-order-items">
          {order.items.map((item, idx) => (
            <li key={idx}>
              <span>
                {item.quantity} × {item.name || item.id || "Item"}
              </span>
              {typeof item.price === "number" && (
                <span className="tabular opacity-80">{money(item.price * item.quantity, order.currency)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="wa-order-total">
        <span>Total</span>
        <strong className="tabular">{money(order.total, order.currency)}</strong>
      </div>
    </div>
  );
}

function PaymentEventCard({ payment }: { payment: PaymentCardData }) {
  const toneClass =
    payment.status === "PAID"
      ? "wa-pay-ok"
      : payment.status === "FAILED"
        ? "wa-pay-bad"
        : payment.status === "CLAIMED"
          ? "wa-pay-warn"
          : "";
  return (
    <div className={cn("wa-rich-card wa-pay-card", toneClass)}>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-xs">
          <CreditCard aria-hidden className="size-3.5 shrink-0" />
          <span>{payment.label}</span>
        </span>
        {payment.orderRef && <span className="font-mono text-[11px] opacity-75">{payment.orderRef}</span>}
      </div>
      {typeof payment.amount === "number" && payment.amount > 0 && (
        <p className="mt-1 font-semibold text-sm tabular">
          {money(payment.amount, payment.currency || "INR")}
          {payment.method ? <span className="ml-1.5 text-xs font-normal opacity-75">· {payment.method}</span> : null}
        </p>
      )}
    </div>
  );
}

/**
 * A customer's messages and replies as a chat: oldest at the top, newest at the bottom,
 * with native, smooth, responsive scrolling that auto-anchors to the latest message.
 */
export function Conversation({
  entries,
  className,
  plain,
  skin,
  onReplySelect,
}: {
  entries: ConversationEntry[];
  className?: string;
  /** No wallpaper: the parent gives the background (Chats). */
  plain?: boolean;
  /** "wa": WhatsApp's own bubbles (tails, time and ticks inside the bubble), styled by replies/chats.css. */
  skin?: "wa";
  onReplySelect?: (target: { id: string; waMessageId: string | null; label: string; preview: string }) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);

  // Oldest → newest with deterministic tie-breaker
  const chronological = [...entries].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id),
  );

  const candidates: BubbleCandidate[] = chronological.map((e) => {
    const isSys = e.type === "out" && (Boolean(e.isSkippedNotice) || (e.status === "SKIPPED" && e.body === null));
    return {
      id: e.id,
      conversationId: e.conversationId ?? "default",
      direction: isSys ? "SYSTEM" : e.type === "in" ? "INBOUND" : "OUTBOUND",
      actorKey: e.actorKey ?? (e.type === "in" ? "cust:in" : "biz:out"),
      createdAt: e.at,
      displayDayKey: fmtDate(e.at, "yyyy-MM-dd"),
      isSystemEvent: isSys,
    };
  });
  const grouped = groupBubbles(candidates);
  const posMap = new Map(grouped.map((g) => [g.id, g.bubblePosition]));

  const dayOf = (e: ConversationEntry) => fmtDate(e.at, "yyyy-MM-dd");
  const rows = chronological.flatMap((e, i) => {
    e.bubblePosition = posMap.get(e.id) ?? "SINGLE";
    const day = dayOf(e);
    const divider = i === 0 || dayOf(chronological[i - 1]) !== day ? [{ divider: fmtDate(e.at, "EEE d MMM yyyy"), key: `d-${day}` }] : [];
    return [...divider, { entry: e, key: e.id }];
  });

  // Automatically scroll to the latest message at bottom on initial load and whenever entries update
  const entriesCount = entries.length;
  const latestEntryId = chronological[chronological.length - 1]?.id;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entriesCount, latestEntryId]);

  const jumpToMessage = (id: string) => {
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("wa-msg-flash");
      setTimeout(() => el.classList.remove("wa-msg-flash"), 1400);
    }
  };

  if (skin === "wa") {
    return (
      <>
        <div
          ref={scrollRef}
          className={cn("panel-scroll flex-1 min-h-0 overflow-y-auto overscroll-contain [contain:layout_paint]", className)}
          tabIndex={0}
          aria-label="Conversation"
        >
          <WaRows
            rows={rows}
            onOpenLightbox={(src, alt) => setLightbox({ src, alt })}
            onJumpToMessage={jumpToMessage}
            onReplySelect={onReplySelect}
          />
        </div>
        <MediaLightbox src={lightbox?.src ?? null} alt={lightbox?.alt} onClose={() => setLightbox(null)} />
      </>
    );
  }

  return (
    <>
      <div
        ref={scrollRef}
        className={cn(!plain && "chat-wall", "panel-scroll flex-1 min-h-0 overflow-y-auto overscroll-contain [contain:layout_paint]", className)}
        tabIndex={0}
        aria-label="Conversation"
      >
        <ol className="flex min-h-full w-full flex-col justify-end space-y-3 p-3.5 sm:p-4">
          {rows.map((r) =>
            "divider" in r ? (
              <li key={r.key} className="flex justify-center py-1">
                <span className="rounded-lg bg-white/90 dark:bg-[#182229]/90 px-3 py-1 text-[11px] font-semibold text-[#54656F] dark:text-[#8696A0] shadow-2xs border border-black/[0.04] dark:border-white/[0.05]">{r.divider}</span>
              </li>
            ) : r.entry.type === "in" ? (
              <li key={r.key} className="flex">
                <div className="max-w-[min(90%,36rem)] rounded-[12px] bg-panel px-3 py-2 text-[13.5px] text-ink shadow-[0_1px_1px_rgba(16,40,59,0.06)] sm:rounded-[14px] sm:px-4 sm:py-2.5 sm:text-[15px]">
                  {r.entry.quotedMessage && <QuotedStrip quote={r.entry.quotedMessage} onJump={jumpToMessage} />}
                  {r.entry.referral && <ReferralBadge referral={r.entry.referral} />}
                  {r.entry.kind === "button" && <p className="mb-1 flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"><T>Tapped a button</T></p>}
                  {r.entry.locationDetails && <LocationCard loc={r.entry.locationDetails} />}
                  {r.entry.contactDetails && <ContactCard contact={r.entry.contactDetails} />}
                  {r.entry.orderDetails && <OrderCartCard order={r.entry.orderDetails} />}
                  {r.entry.paymentDetails && <PaymentEventCard payment={r.entry.paymentDetails} />}
                  {r.entry.mediaId && (
                    <ReplyMedia
                      id={r.entry.id}
                      type={r.entry.mediaType}
                      filename={r.entry.documentName}
                      onOpenLightbox={(src, alt) => setLightbox({ src, alt })}
                    />
                  )}
                  {!r.entry.locationDetails && !r.entry.contactDetails && (r.entry.caption ?? r.entry.text) && (
                    <p className="whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">{formatWa(r.entry.caption ?? r.entry.text)}</p>
                  )}
                  <p className="tabular mt-1 text-right text-[11px] text-[#54656F] dark:text-[#8696A0]">
                    {r.entry.via && <T ta={`${r.entry.via}-க்கு · `}>{`to ${r.entry.via} · `}</T>}
                    <time dateTime={r.entry.at.toISOString()}>{fmtDate(r.entry.at, "h:mm a")}</time>
                  </p>
                </div>
              </li>
            ) : r.entry.type === "out" && (r.entry.isSkippedNotice || (r.entry.status === "SKIPPED" && r.entry.body === null)) ? (
              <li key={r.key} data-msg-id={r.entry.id} className="flex justify-center py-1">
                <span className="rounded-lg bg-black/5 dark:bg-white/10 px-3 py-1 text-[12px] text-[#54656F] dark:text-[#8696A0]">
                  Skipped campaign send (not delivered)
                  {r.entry.error ? ` · ${plainError(r.entry.error)}` : ""}
                  {" · "}
                  <time dateTime={r.entry.at.toISOString()}>{fmtDate(r.entry.at, "h:mm a")}</time>
                </span>
              </li>
            ) : (
              <li key={r.key} className="flex justify-end">
                <div className={cn("max-w-[min(90%,36rem)] rounded-[12px] px-3 py-2 text-[13.5px] shadow-[0_1px_1px_rgba(16,40,59,0.06)] sm:rounded-[14px] sm:px-4 sm:py-2.5 sm:text-[15px]", "bg-[#D9FDD3] text-[#111B21] dark:bg-[#005C4B] dark:text-[#E9EDEF]")}>
                  {(() => {
                    const { text, mediaUrl: parsedMediaUrl } = parseOutboundBody(r.entry.body);
                    const headerMediaUrl = r.entry.headerMediaUrl || parsedMediaUrl;
                    const isPdf = headerMediaUrl ? /\.pdf(\?|$)/i.test(headerMediaUrl) : false;
                    return (
                      <>
                        {(!TYPED.has(r.entry.template) || r.entry.campaign) && (
                          <p className="mb-1 flex flex-wrap items-center gap-x-1.5 text-xs text-[#54656F] dark:text-[#8696A0]">
                            {!TYPED.has(r.entry.template) && <span>{templateLabel(r.entry.template)}</span>}
                            {r.entry.campaign && <span>· {r.entry.campaign}</span>}
                          </p>
                        )}
                        {headerMediaUrl && (
                          isPdf ? (
                            <a href={headerMediaUrl} target="_blank" rel="noreferrer" className="wa-file">
                              <FileText aria-hidden className="size-4 shrink-0 text-[#00a884]" />
                              <span className="truncate">{r.entry.documentName || "Open PDF attachment"}</span>
                            </a>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setLightbox({ src: headerMediaUrl, alt: "Sent image" })}
                              className="-mx-3 -mt-2 mb-2 sm:-mx-4 sm:-mt-2.5 block w-[calc(100%+1.5rem)] sm:w-[calc(100%+2rem)] overflow-hidden rounded-t-[12px] sm:rounded-t-[14px] border-0 bg-transparent p-0 cursor-zoom-in"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={headerMediaUrl} alt="Sent attachment" className="max-h-56 w-full object-cover" />
                            </button>
                          )
                        )}
                        {r.entry.headerText && <p className="mb-1 font-bold text-[14.5px] leading-snug">{formatWa(r.entry.headerText)}</p>}
                        {text && <p className="whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">{formatWa(text)}</p>}
                        {r.entry.footer && <p className="mt-1 text-xs text-[#54656F] dark:text-[#8696A0]">{r.entry.footer}</p>}
                      </>
                    );
                  })()}
                  {r.entry.error && (
                    <div className="wa-fail-strip">
                      <CircleAlert aria-hidden className="size-3.5 shrink-0" />
                      <span>{plainError(r.entry.error)}</span>
                    </div>
                  )}
                  <p className="tabular mt-1 flex flex-wrap items-center justify-end gap-1.5 text-[11px] text-[#54656F] dark:text-[#8696A0]">
                    {r.entry.via && <span><T ta={`${r.entry.via}-லிருந்து ·`}>{`from ${r.entry.via} ·`}</T></span>}
                    <time dateTime={r.entry.at.toISOString()}>{fmtDate(r.entry.at, "h:mm a")}</time>
                    <Ticks status={r.entry.status} />
                  </p>
                </div>
              </li>
            ),
          )}
        </ol>
      </div>
      <MediaLightbox src={lightbox?.src ?? null} alt={lightbox?.alt} onClose={() => setLightbox(null)} />
    </>
  );
}

type Row = { divider: string; key: string } | { entry: ConversationEntry; key: string };

/** WhatsApp's ticks: one grey (sent), two grey (delivered), two blue (read); words for screen readers. */
function WaTicks({ status }: { status: string }) {
  const label = { QUEUED: "Queued", SENT: "Sent", DELIVERED: "Delivered", READ: "Read", FAILED: "Not delivered", SKIPPED: "Skipped" }[status] ?? status;
  if (status === "FAILED") {
    return (
      <span className="fail inline-flex items-center gap-0.5">
        <CircleAlert aria-hidden /> {label}
      </span>
    );
  }
  if (status === "SKIPPED" || status === "QUEUED") {
    return (
      <span className="inline-flex items-center gap-0.5">
        <Clock aria-hidden /> {label}
      </span>
    );
  }
  return (
    <span className={status === "READ" ? "read inline-flex" : "inline-flex"}>
      {status === "SENT" ? <Check aria-hidden /> : <CheckCheck aria-hidden />}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The bubbles of the "wa" skin: messages in a row from the same side group together, and only the first has a tail. */
function WaRows({
  rows,
  onOpenLightbox,
  onJumpToMessage,
  onReplySelect,
}: {
  rows: Row[];
  onOpenLightbox: (src: string, alt: string) => void;
  onJumpToMessage: (id: string) => void;
  onReplySelect?: (target: { id: string; waMessageId: string | null; label: string; preview: string }) => void;
}) {
  return (
    <ol className="wa-msgs">
      {rows.map((r, i) => {
        if ("divider" in r) {
          return (
            <li key={r.key} className="wa-day">
              <span>{r.divider}</span>
            </li>
          );
        }
        const e = r.entry;
        const prev = rows[i - 1];
        const first = e.bubblePosition
          ? e.bubblePosition === "FIRST" || e.bubblePosition === "SINGLE"
          : !prev || "divider" in prev || prev.entry.type !== e.type;
        const time = <time dateTime={e.at.toISOString()}>{fmtDate(e.at, "h:mm a")}</time>;

        if (e.type === "in") {
          const paid = e.kind === "order" && /upi payment|payment completed/i.test(e.text);
          const isUnsupported = e.displayKind === "UNSUPPORTED";
          const bodyText =
            e.caption !== undefined && e.caption !== null
              ? e.caption
              : e.text;
          return (
            <li key={r.key} data-msg-id={e.id} className={cn("in", first && "first")}>
              <div className="wa-b group">
                {onReplySelect && e.waMessageId && (
                  <button
                    type="button"
                    onClick={() =>
                      onReplySelect({
                        id: e.id,
                        waMessageId: e.waMessageId ?? null,
                        label: "Customer",
                        preview: (bodyText || e.mediaType || "Message").slice(0, 90),
                      })
                    }
                    className="wa-b-reply"
                    aria-label="Reply to this message"
                    title="Quote & reply"
                  >
                    <Reply className="size-3.5" />
                  </button>
                )}
                {e.quotedMessage && <QuotedStrip quote={e.quotedMessage} onJump={onJumpToMessage} />}
                {e.referral && <ReferralBadge referral={e.referral} />}
                {e.kind === "button" && (
                  <p className="wa-lbl tap">
                    <T>Tapped a button</T>
                  </p>
                )}
                {e.kind === "order" && !e.orderDetails && !e.paymentDetails &&
                  (paid ? (
                    <p className="wa-lbl tap">
                      <CheckCircle2 aria-hidden className="ic" /> WhatsApp UPI Payment
                    </p>
                  ) : (
                    <p className="wa-lbl cart">
                      <ShoppingBag aria-hidden className="ic" /> <T>Catalogue Order Cart</T>
                    </p>
                  ))}
                {e.locationDetails && <LocationCard loc={e.locationDetails} />}
                {e.contactDetails && <ContactCard contact={e.contactDetails} />}
                {e.orderDetails && <OrderCartCard order={e.orderDetails} />}
                {e.paymentDetails && <PaymentEventCard payment={e.paymentDetails} />}
                {isUnsupported && (
                  <div className="wa-unsup-card">
                    <Info aria-hidden className="size-4 shrink-0 text-muted" />
                    <div>
                      <p className="font-medium text-xs">{e.unsupportedReason || "WhatsApp interactive card"}</p>
                      <p className="text-[11px] opacity-70">Interactive card / event details were omitted by Meta Cloud API.</p>
                    </div>
                  </div>
                )}
                {e.mediaId && (
                  <ReplyMedia
                    id={e.id}
                    type={e.mediaType}
                    filename={e.documentName}
                    onOpenLightbox={onOpenLightbox}
                  />
                )}
                <div className="wa-clear">
                  {!e.locationDetails && !e.contactDetails && !isUnsupported && bodyText && (
                    <span className="tx">{formatWa(bodyText)}</span>
                  )}
                  <span className="wa-meta">
                    {e.via && <T ta={`${e.via}-க்கு · `}>{`to ${e.via} · `}</T>}
                    {time}
                  </span>
                </div>
              </div>
            </li>
          );
        }

        if (e.isSkippedNotice || (e.status === "SKIPPED" && e.body === null)) {
          return (
            <li key={r.key} data-msg-id={e.id} className="wa-day wa-skipped-row">
              <span>
                Skipped campaign send (not delivered)
                {e.error ? ` · ${plainError(e.error)}` : ""}
                {" · "}
                {time}
              </span>
            </li>
          );
        }

        const { text, mediaUrl: parsedMediaUrl } = parseOutboundBody(e.body);
        const headerMediaUrl = e.headerMediaUrl || parsedMediaUrl;
        const isPdf = headerMediaUrl ? /\.pdf(\?|$)/i.test(headerMediaUrl) : false;
        const buttons = e.buttons ?? [];
        const isAiReply = e.template === "AI auto-reply" || e.template === "Auto reply";
        const isCatalog = e.displayKind === "CATALOG";
        const isPayment = e.displayKind === "PAYMENT";

        const isTemplateCard =
          e.historicalTemplate?.source === "SNAPSHOT" ||
          e.historicalTemplate?.source === "LEGACY_CAPTURE";
        const isInteractiveCard = Boolean(!isTemplateCard && e.interactiveSnapshot);
        const cardSnap = isTemplateCard && e.historicalTemplate && "snapshot" in e.historicalTemplate
          ? e.historicalTemplate.snapshot
          : e.interactiveSnapshot ?? null;
        const isRichTemplateCard = Boolean(
          cardSnap &&
            (cardSnap.header?.kind === "IMAGE" ||
              cardSnap.header?.kind === "VIDEO" ||
              cardSnap.header?.kind === "DOCUMENT" ||
              cardSnap.buttons.length > 0),
        );

        return (
          <li key={r.key} data-msg-id={e.id} className={cn("out", first && "first")}>
            <div
              className={cn(
                "wa-b group",
                (isTemplateCard || isInteractiveCard) && "wa-b--template",
                (isTemplateCard || isInteractiveCard) && (isRichTemplateCard ? "wa-b--template-rich" : "wa-b--template-text"),
                e.status === "FAILED" && "bad",
              )}
            >
              {onReplySelect && e.waMessageId && (
                <button
                  type="button"
                  onClick={() =>
                    onReplySelect({
                      id: e.id,
                      waMessageId: e.waMessageId ?? null,
                      label: "You",
                      preview: (text || templateLabel(e.template) || "Message").slice(0, 90),
                    })
                  }
                  className="wa-b-reply"
                  aria-label="Reply to this message"
                  title="Quote & reply"
                >
                  <Reply className="size-3.5" />
                </button>
              )}
              {e.quotedMessage && <QuotedStrip quote={e.quotedMessage} onJump={onJumpToMessage} />}
              {e.historicalTemplate ? (
                <>
                  <HistoricalTemplateRenderer
                    value={e.historicalTemplate}
                    campaign={e.campaign}
                    time={time}
                    status={e.status}
                    via={e.via}
                    onOpenLightbox={onOpenLightbox}
                  />
                  {!isTemplateCard && (
                    <div className="wa-clear mt-1">
                      <span className="wa-meta">
                        {e.via && <T ta={`${e.via}-லிருந்து · `}>{`from ${e.via} · `}</T>}
                        {time}
                        <WaTicks status={e.status} />
                      </span>
                    </div>
                  )}
                </>
              ) : isInteractiveCard && e.interactiveSnapshot ? (
                <InteractiveMessageCard
                  snapshot={e.interactiveSnapshot}
                  presentationSource={e.interactivePresentationSource ?? "NONE"}
                  displayKind={e.displayKind}
                  time={time}
                  status={e.status}
                  via={e.via}
                />
              ) : (
                <>
                  {isAiReply && (
                    <p className="wa-lbl">
                      <Sparkles aria-hidden className="ic text-[#00a884]" />
                      <span>Automated reply</span>
                    </p>
                  )}
                  {isCatalog && (
                    <p className="wa-lbl tap">
                      <ShoppingBag aria-hidden className="ic" />
                      <span>WhatsApp Catalogue</span>
                    </p>
                  )}
                  {isPayment && (
                    <p className="wa-lbl tap">
                      <CreditCard aria-hidden className="ic" />
                      <span>{e.template}</span>
                    </p>
                  )}
                  {!isAiReply && !isCatalog && !isPayment && (!TYPED.has(e.template) || e.campaign) && (
                    <p className="wa-lbl">
                      {!TYPED.has(e.template) && <span>{templateLabel(e.template)}</span>}
                      {e.campaign && <span>· {e.campaign}</span>}
                    </p>
                  )}
                  {headerMediaUrl &&
                    (isPdf ? (
                      <a href={headerMediaUrl} target="_blank" rel="noreferrer" className="wa-file">
                        <FileText aria-hidden className="size-4 shrink-0 text-[#00a884]" />
                        <span className="truncate">{e.documentName || "Open PDF attachment"}</span>
                        <ExternalLink aria-hidden className="size-3.5 shrink-0 opacity-65" />
                      </a>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onOpenLightbox(headerMediaUrl, "Sent image")}
                        className="wa-img wa-img-header border-0 bg-transparent p-0 cursor-zoom-in block"
                        aria-label="Enlarge sent image"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element -- outbound attachment preview */}
                        <img src={headerMediaUrl} alt="Header media" />
                      </button>
                    ))}
                  {e.headerText && <p className="mb-1 font-bold text-[14.5px] leading-snug">{formatWa(e.headerText)}</p>}
                  <div className="wa-clear">
                    {text && <span className="tx">{formatWa(text)}</span>}
                    {e.footer && <p className="wa-footer">{e.footer}</p>}
                    <span className="wa-meta">
                      {e.via && <T ta={`${e.via}-லிருந்து · `}>{`from ${e.via} · `}</T>}
                      {time}
                      <WaTicks status={e.status} />
                    </span>
                  </div>
                  {buttons.length > 0 && (
                    <div className="wa-card-buttons">
                      {buttons.map((b, btnIdx) => {
                        const Icon = BTN_ICON[b.type] ?? ExternalLink;
                        const href = b.type === "URL" ? safeHistoricalUrl(b.url) : b.type === "PHONE_NUMBER" ? safeHistoricalPhone(b.phone || b.phone_number) : null;
                        if (b.type === "COPY_CODE") {
                          return <CopyCodeButton key={btnIdx} label={b.text || "Copy code"} />;
                        }
                        if (href) {
                          return (
                            <a key={btnIdx} href={href} target="_blank" rel="noreferrer" className="wa-card-btn">
                              <Icon aria-hidden className="ic" />
                              <span>{b.text || "Button"}</span>
                            </a>
                          );
                        }
                        return (
                          <div key={btnIdx} className="wa-card-btn">
                            <Icon aria-hidden className="ic" />
                            <span>{b.text || "Button"}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
              {e.error && (
                <div className="wa-fail-strip">
                  <CircleAlert aria-hidden className="size-3.5 shrink-0" />
                  <span>{plainError(e.error)}</span>
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
