import { templateLabel } from "@/lib/plain-error";
import { parseOutboundBody } from "@/lib/chat/body-media";
import type { HistoricalTemplateResult, TemplateRenderSnapshotV1 } from "@/lib/whatsapp/template-snapshot";
import {
  resolveInteractivePresentation,
  type InteractivePresentationSource,
} from "@/lib/whatsapp/interactive-presentation";

/**
 * Outbound `Message.templateName` values created for freeform 1:1 replies, automations,
 * catalogue cards, and order/payment notifications (never Meta-approved templates).
 * Meta template names are strictly lowercase `[a-z0-9_]`, so these display labels never collide.
 */
export const FREEFORM_MESSAGE_NAMES = new Set<string>([
  "Typed reply",
  "Media reply",
  "AI auto-reply",
  "Freeform reply",
  "Auto reply",
  "Catalogue",
  "Price list",
  "Payment request",
  "Payment reminder",
  "Last payment reminder",
  "Payment received",
  "Order confirmed",
  "Order packed",
  "Order dispatched",
  "Order delivered",
  "Order cancelled",
  "Order status update",
  "Welcome",
  "Offers stopped",
  "Call permission",
  "Payment link problem",
  "Payment choice (cancelled)",
  "Payment choice (no change)",
  "COD already confirmed",
  "COD unavailable",
  "COD button (no change)",
  "COD Cancelled",
  "COD Confirmation Prompt",
  "Payment choice",
  "Payment failed",
  "Address form",
  "Address check",
  "Address request",
  "Add to order?",
  "Reorder",
  "Orders on another number",
  "Delivered",
  "Cancel request",
  "Order status",
  "Closed reply",
  "Order by message",
  "Introduction",
  "Problem reported",
  "Call request",
  "Shop info",
  "Thank you",
]);

export type QuotedPreview = {
  id: string;
  direction: "INBOUND" | "OUTBOUND";
  kind: string;
  label: string;
  text: string;
};

export type ReferralInfo = {
  sourceType: string | null;
  sourceId: string | null;
  headline: string | null;
  ctwaClid: string | null;
};

export type OrderCardData = {
  id: string;
  ref: string;
  total: number;
  currency: string;
  status: string;
  items: { id?: string; name?: string; quantity: number; price?: number }[];
};

export type PaymentCardData = {
  status: "REQUESTED" | "CLAIMED" | "PAID" | "FAILED" | "INFO";
  label: string;
  amount?: number;
  currency?: string;
  orderRef?: string;
  method?: string | null;
};

export type LocationCardData = {
  label: string;
  latitude?: number;
  longitude?: number;
  mapUrl?: string;
};

export type ContactCardData = {
  names: string[];
};

/** Returns true only when an outbound `Message` represents an actual Meta/WAHA template send. */
export function isTemplateMessageRecord(m: { templateId?: string | null; templateName: string }): boolean {
  if (m.templateId) return true;
  const name = (m.templateName ?? "").trim();
  if (!name) return false;
  return !FREEFORM_MESSAGE_NAMES.has(name);
}

/** Parses `"Location: <label> (https://maps.google.com/?q=lat,lng)"` strings written by `metaReplyContent`. */
export function parseLocationReply(text: string): LocationCardData | null {
  if (!/^Location:\s*/i.test(text)) return null;
  const raw = text.replace(/^Location:\s*/i, "").trim();
  const urlMatch = raw.match(/\((https:\/\/maps\.google\.com\/\?q=([^,)\s]+),([^)\s]+))\)\s*$/i);
  const mapUrl = urlMatch?.[1];
  const lat = urlMatch?.[2] ? Number(urlMatch[2]) : undefined;
  const lng = urlMatch?.[3] ? Number(urlMatch[3]) : undefined;
  const label = (urlMatch ? raw.slice(0, urlMatch.index).trim() : raw) || "Shared location";
  return {
    label,
    ...(lat !== undefined && Number.isFinite(lat) ? { latitude: lat } : {}),
    ...(lng !== undefined && Number.isFinite(lng) ? { longitude: lng } : {}),
    ...(mapUrl ? { mapUrl } : {}),
  };
}

/** Parses `"Shared contact: Name 1, Name 2"` strings written by `metaReplyContent`. */
export function parseSharedContactsReply(text: string): ContactCardData | null {
  if (!/^Shared contact:\s*/i.test(text)) return null;
  const list = text
    .replace(/^Shared contact:\s*/i, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { names: list.length ? list : ["Shared contact"] };
}

/** Extracts a safe display filename from a URL or path. */
export function mediaFilenameFromUrl(url: string | null | undefined, fallback = "Attachment"): string {
  if (!url) return fallback;
  try {
    const clean = url.split("?")[0].split("#")[0];
    const seg = clean.split("/").filter(Boolean).pop();
    if (!seg) return fallback;
    if (/^[a-f0-9]{16,}\.(pdf|jpg|jpeg|png|webp)$/i.test(seg)) {
      const ext = seg.split(".").pop()?.toUpperCase() ?? "FILE";
      return ext === "PDF" ? "Document.pdf" : `Attachment.${ext.toLowerCase()}`;
    }
    return decodeURIComponent(seg).slice(0, 64) || fallback;
  } catch {
    return fallback;
  }
}

/** Formats an inbound media caption saved as `"Photo: ..."` or `"[Photo]"` cleanly without redundant prefixes. */
export function stripInboundMediaPrefix(text: string, mediaType: string | null): string {
  const t = text.trim();
  if (!t) return "";
  if (/^\[(Photo|Video|Voice note|Document|Sticker|Location|Message.*)\]$/i.test(t)) return "";
  const m = t.match(/^(Photo|Video|Voice note|Document|Sticker):\s*(.*)$/i);
  if (m && mediaType) {
    return m[2].trim();
  }
  return t;
}

export type QuoteSourceMessage = {
  id: string;
  direction: "INBOUND" | "OUTBOUND";
  waMessageId: string | null;
  kind: string;
  text: string;
  mediaType?: string | null;
};

/**
 * Resolves quoted message context strictly within a single tenant-owned conversation map.
 * Never performs cross-tenant or global queries.
 */
export function buildQuotedPreviewMap(items: QuoteSourceMessage[]): Map<string, QuotedPreview> {
  const map = new Map<string, QuotedPreview>();
  for (const item of items) {
    if (!item.waMessageId) continue;
    let raw = item.text.trim();
    let mediaType = item.mediaType;
    if (item.direction === "OUTBOUND") {
      const parsed = parseOutboundBody(raw);
      raw = parsed.text;
      if (!mediaType && parsed.mediaUrl) {
        mediaType = /\.pdf(\?|$)/i.test(parsed.mediaUrl) ? "document" : "image";
      }
    } else if (mediaType) {
      raw = stripInboundMediaPrefix(raw, mediaType);
    }
    const snippet =
      raw ||
      (mediaType === "image"
        ? "Photo"
        : mediaType === "video"
          ? "Video"
          : mediaType === "audio"
            ? "Voice note"
            : mediaType
              ? "Document"
              : "Message");
    map.set(item.waMessageId, {
      id: item.id,
      direction: item.direction,
      kind: item.kind,
      label: item.direction === "INBOUND" ? "Customer" : "You",
      text: snippet.length > 110 ? `${snippet.slice(0, 107)}...` : snippet,
    });
  }
  return map;
}

/**
 * Correlates a reply or message to a verified tenant Order when `waMessageId` or explicit ref matches,
 * ensuring we never fabricate transaction details for unverified webhook payloads.
 */
export function resolveLinkedOrder(
  opts: { waMessageId?: string | null; text?: string | null },
  orders: Array<{
    id: string;
    number: number;
    ref: string | null;
    waMessageId: string | null;
    total: number;
    currency: string;
    status: string;
    items: unknown;
    paidAt: Date | null;
    paymentClaimedAt: Date | null;
    paymentMethod: string | null;
  }>,
): OrderCardData | null {
  if (!orders.length) return null;
  let found = opts.waMessageId ? orders.find((o) => o.waMessageId === opts.waMessageId) : undefined;
  if (!found && opts.text) {
    const refMatch = opts.text.match(/\b([A-Z]{2,6}-\d+)\b/);
    if (refMatch) {
      const code = refMatch[1];
      found = orders.find((o) => (o.ref ?? `RG-${o.number}`) === code);
    }
  }
  if (!found) return null;
  const rawItems = Array.isArray(found.items) ? found.items : [];
  const items = rawItems
    .slice(0, 8)
    .map((it: any) => ({
      id: typeof it?.id === "string" ? it.id : undefined,
      name: typeof it?.name === "string" ? it.name : typeof it?.id === "string" ? it.id : "Item",
      quantity: Number(it?.quantity) > 0 ? Number(it.quantity) : 1,
      price: typeof it?.price === "number" ? it.price : undefined,
    }));
  return {
    id: found.id,
    ref: found.ref ?? `RG-${found.number}`,
    total: found.total,
    currency: found.currency || "INR",
    status: found.status,
    items,
  };
}

/** Classifies outbound `Message` display presentation cleanly without passing freeform replies to `HistoricalTemplateCard`. */
export function classifyOutboundMessage(m: {
  status?: string;
  templateId?: string | null;
  templateName: string;
  body: string | null;
  historicalTemplate?: HistoricalTemplateResult;
}): {
  isTemplate: boolean;
  isSkippedNotice: boolean;
  displayKind: "TEXT" | "IMAGE" | "DOCUMENT" | "CATALOG" | "PAYMENT" | "INTERACTIVE" | "TEMPLATE";
  cleanText: string;
  mediaUrl: string | null;
  documentName: string | null;
  label: string | null;
  historicalTemplate?: HistoricalTemplateResult;
  interactivePresentationSource: InteractivePresentationSource;
  interactiveSnapshot?: TemplateRenderSnapshotV1;
} {
  const status = (m.status ?? "").toUpperCase();
  if (status === "SKIPPED" && m.body === null) {
    return {
      isTemplate: false,
      isSkippedNotice: true,
      displayKind: "TEXT",
      cleanText: "",
      mediaUrl: null,
      documentName: null,
      label: null,
      interactivePresentationSource: "NONE",
    };
  }

  const isTemplate = isTemplateMessageRecord(m);
  if (isTemplate) {
    return {
      isTemplate: true,
      isSkippedNotice: false,
      displayKind: "TEMPLATE",
      cleanText: m.body ?? "",
      mediaUrl: null,
      documentName: null,
      label: templateLabel(m.templateName),
      historicalTemplate: m.historicalTemplate,
      interactivePresentationSource: m.historicalTemplate?.source === "SNAPSHOT" ? "LIVE_SNAPSHOT" : "NONE",
    };
  }

  const interactivePresentation = resolveInteractivePresentation({
    templateId: m.templateId,
    templateName: m.templateName,
    body: m.body,
    status,
    isTemplate: false,
    historicalTemplate: m.historicalTemplate,
  });

  const { text, mediaUrl } = parseOutboundBody(m.body);
  const isPdf = Boolean(mediaUrl && /\.pdf(\?|$)/i.test(mediaUrl));
  const name = m.templateName;

  if (interactivePresentation.presentationSource !== "NONE" && interactivePresentation.snapshot) {
    const kind =
      name === "Catalogue" || name === "Price list"
        ? ("CATALOG" as const)
        : name === "Payment request" || name === "Payment reminder" || name === "Last payment reminder" || name === "Payment received"
          ? ("PAYMENT" as const)
          : ("INTERACTIVE" as const);
    return {
      isTemplate: false,
      isSkippedNotice: false,
      displayKind: kind,
      cleanText: interactivePresentation.snapshot.body.text,
      mediaUrl: null,
      documentName: null,
      label: name,
      interactivePresentationSource: interactivePresentation.presentationSource,
      interactiveSnapshot: interactivePresentation.snapshot,
    };
  }

  if (mediaUrl) {
    return {
      isTemplate: false,
      isSkippedNotice: false,
      displayKind: isPdf ? "DOCUMENT" : "IMAGE",
      cleanText: text,
      mediaUrl,
      documentName: isPdf ? mediaFilenameFromUrl(mediaUrl, "Document.pdf") : null,
      label: name === "Media reply" || name === "Typed reply" ? null : name,
      interactivePresentationSource: "NONE",
    };
  }

  if (name === "Catalogue" || name === "Price list") {
    return {
      isTemplate: false,
      isSkippedNotice: false,
      displayKind: "CATALOG",
      cleanText: text,
      mediaUrl: null,
      documentName: null,
      label: name,
      interactivePresentationSource: "NONE",
    };
  }

  if (name === "Payment request" || name === "Payment reminder" || name === "Last payment reminder" || name === "Payment received") {
    return {
      isTemplate: false,
      isSkippedNotice: false,
      displayKind: "PAYMENT",
      cleanText: text,
      mediaUrl: null,
      documentName: null,
      label: name,
      interactivePresentationSource: "NONE",
    };
  }

  const hideLabel = name === "Typed reply" || name === "AI auto-reply" || name === "Freeform reply" || name === "Auto reply";
  return {
    isTemplate: false,
    isSkippedNotice: false,
    displayKind: "TEXT",
    cleanText: text,
    mediaUrl: null,
    documentName: null,
    label: hideLabel ? null : name,
    interactivePresentationSource: "NONE",
  };
}

const RESERVED_TAG_PREFIXES = ["loyalty-bonus:", "loyalty-adj:", "system:"];
const SYSTEM_LIFECYCLE_TAGS = new Set(["customer", "lapsed", "interested", "inactive", "no-item-info"]);

function isReservedTag(tag: string, clientBrandNormalized: string): boolean {
  const lower = tag.trim().toLowerCase();
  if (!lower) return false;
  if (RESERVED_TAG_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (SYSTEM_LIFECYCLE_TAGS.has(lower)) return true;
  const normalized = lower.replace(/[^a-z0-9]+/g, "");
  return Boolean(clientBrandNormalized && normalized === clientBrandNormalized);
}

/**
 * Pure tag merge utility: always retains reserved loyalty ledger and lifecycle tags intact,
 * forbidding client-supplied mutations to reserved prefixes or tags.
 */
export function mergeChatCustomerTags(
  existingTags: string[],
  requestedUserTags: string[],
  clientName = "",
): string[] {
  const brandNorm = clientName.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const preserved = existingTags.filter((t) => isReservedTag(t, brandNorm));
  const cleanUser = requestedUserTags
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && t.length <= 48 && !isReservedTag(t, brandNorm));
  return [...new Set([...preserved, ...cleanUser])];
}
