import "server-only";
import { absoluteUrl, isEphemeralCdnUrl, resolveImageBytes, validateProfilePictureAsset } from "./media";
import { signMediaUrlIfNeeded } from "./media-token";
import type { MetaComponent } from "./template";
import { canSendLiveOutbound, getTenantWorkspaceMode } from "./workspace-guard";

// WhatsApp Cloud API client. When the Meta variables are missing the portal runs in
// demo mode: sends are simulated and templates are approved locally.

const rawVersion = process.env.META_GRAPH_VERSION?.trim();
const VERSION = rawVersion && /^v\d+\.\d+$/.test(rawVersion) ? rawVersion : "v23.0";
const GRAPH = `https://graph.facebook.com/${VERSION}`;

/** Cache of uploaded WhatsApp media IDs keyed by `${phoneNumberId}:${url}` (Meta media IDs last 30 days; we refresh every 12h). */
const mediaIdCache = new Map<string, { id: string; expiresAt: number }>();
const MEDIA_TTL_MS = 12 * 60 * 60 * 1000;

/** Credentials of one sending number: its token, phone number ID and WhatsApp Business Account. */
export type WaSource = { token: string | null; phoneNumberId: string | null; businessAccountId: string | null; clientId?: string | null };

/** Shown wherever a client without its own WhatsApp number tries to send or manage templates. */
export const NOT_CONNECTED =
  "This business hasn't connected its own WhatsApp number yet. Add its number and access token under Clients first; nothing is sent from another business's number.";
/** Our own code for that refusal (not a Meta code); meta-errors treats it as a setup problem, so campaigns wait. */
export const NOT_CONNECTED_CODE = 990001;

/**
 * That number when all three are set. Called with no argument it is the deployment's own number (env), for
 * platform-level checks only. A client's number that is missing or incomplete is NOT CONNECTED: it never falls
 * back to the deployment's number, which belongs to another business.
 */
export function waConfig(src?: WaSource | null) {
  const own = Boolean(src?.token && src.phoneNumberId && src.businessAccountId);
  const platform = src === undefined;
  const token = own ? src!.token! : platform ? process.env.WHATSAPP_TOKEN : undefined;
  const phoneNumberId = own ? src!.phoneNumberId! : platform ? process.env.WHATSAPP_PHONE_NUMBER_ID : undefined;
  const wabaId = own ? src!.businessAccountId! : platform ? process.env.WHATSAPP_BUSINESS_ACCOUNT_ID : undefined;
  return {
    live: Boolean(token && phoneNumberId && wabaId),
    own,
    clientId: src?.clientId ?? null,
    /** A client's number that isn't set up: sending must refuse, not simulate. */
    notConnected: !own && !platform,
    token,
    phoneNumberId,
    wabaId,
    appId: process.env.META_APP_ID,
    version: VERSION,
  };
}

export type WaConfig = ReturnType<typeof waConfig>;

export class MetaError extends Error {
  constructor(message: string, public code?: number, public fbtraceId?: string) {
    super(message);
  }
}

/** No live credentials: demo mode simulates the send, but a client that isn't connected is refused outright. */
function offline(cfg: WaConfig): { id: string; simulated: true } {
  if (cfg.notConnected) throw new MetaError(NOT_CONNECTED, NOT_CONNECTED_CODE);
  return { id: `demo.${crypto.randomUUID()}`, simulated: true };
}

/**
 * Checks both live credentials and tenant workspace mode.
 * In DEMO, LIVE_PENDING_PAYMENT, LIVE_PENDING_CONNECTION, or SUSPENDED mode,
 * all outbound sends are strictly simulated or blocked.
 */
async function isOutboundLiveAllowed(cfg: WaConfig, op?: string): Promise<boolean> {
  if (!cfg.live) return false;
  if (cfg.notConnected) return false;
  if (cfg.clientId) {
    const guard = await canSendLiveOutbound(cfg.clientId, op);
    if (!guard.allowed) return false;
  }
  return true;
}

async function graph<T>(cfg: WaConfig, path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method?.toUpperCase() || "GET";
  if (method === "POST" && (path.includes("/messages") || path.includes("/media"))) {
    if (!(await isOutboundLiveAllowed(cfg, "Meta Graph API outbound call"))) {
      throw new MetaError("Outbound live messaging is disabled in non-live workspace.", 403);
    }
  }
  const { token } = cfg;
  const res = await fetch(`${GRAPH}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
    cache: "no-store",
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new MetaError(
      e.error_user_msg || e.message || `Meta API error (${res.status})`,
      e.code,
      typeof e.fbtrace_id === "string" ? e.fbtrace_id : undefined,
    );
  }
  return json as T;
}

/**
 * Uploads an image directly to Meta's WhatsApp Media endpoint (`/{phone_number_id}/media`) and returns its `media_id`.
 * Sending `image: { id: mediaId }` instead of `image: { link }` guarantees Meta already holds the verified binary
 * before queueing the message, permanently preventing asynchronous webhook error 131053.
 */
export async function uploadWhatsAppMedia(cfg: WaConfig, imageUrl: string): Promise<string | null> {
  if (!cfg.live || !cfg.phoneNumberId || !cfg.token) return null;
  if (!(await isOutboundLiveAllowed(cfg, "media upload"))) return null;
  const normalizedKey = absoluteUrl(imageUrl) ?? imageUrl.trim();
  const cacheKey = `${cfg.phoneNumberId}:${cfg.clientId || "default"}:${normalizedKey}`;
  const cached = mediaIdCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.id;
  }
  // A campaign sends 10 at once: they share one upload instead of each sending the picture to Meta.
  const pending = mediaUploads.get(cacheKey);
  if (pending) return pending;
  const upload = uploadMediaOnce(cfg, imageUrl, cacheKey).finally(() => mediaUploads.delete(cacheKey));
  mediaUploads.set(cacheKey, upload);
  return upload;
}

const mediaUploads = new Map<string, Promise<string | null>>();

async function uploadMediaOnce(cfg: WaConfig, imageUrl: string, cacheKey: string): Promise<string | null> {
  try {
    const resolved = await resolveImageBytes(imageUrl);
    if (!resolved) return null;

    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", resolved.mimeType);
    form.append("file", new Blob([new Uint8Array(resolved.bytes)], { type: resolved.mimeType }), resolved.filename);

    const res = await fetch(`${GRAPH}/${cfg.phoneNumberId}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}` },
      body: form,
      cache: "no-store",
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    if (res.ok && json.id) {
      mediaIdCache.set(cacheKey, { id: json.id, expiresAt: Date.now() + MEDIA_TTL_MS });
      return json.id;
    }
  } catch (e) {
    console.warn("WhatsApp direct media upload failed, falling back to link:", e instanceof Error ? e.message : e);
  }
  return null;
}

export type SendInput = {
  to: string;
  templateName: string;
  language: string;
  headerType: "NONE" | "TEXT" | "IMAGE";
  headerMediaUrl?: string | null;
  headerParams: string[];
  bodyParams: string[];
  /** Position of a "View catalog" button; Meta needs a parameter for it on every send. */
  catalogButtonIndex?: number;
  /** Optional SKU (retailer_id) to display as the thumbnail on a CATALOG button. */
  catalogThumbnailProductId?: string | null;
  /** Dynamic URL button parameters (index + suffix value for {{1}}). */
  urlButtonParams?: { index: number; value: string }[];
  /** One-time passcode for AUTHENTICATION (OTP) templates. */
  otpCode?: string | null;
  /** Our payload on each quick-reply button ("tb:<key>", lib/engine/keys.ts), so a tap says which button it was. */
  quickReplyPayloads?: { index: number; payload: string }[];
  /** Internal opaque identifier (e.g. Message.id) echoed back in status webhooks for deterministic correlation. */
  bizOpaqueCallbackData?: string | null;
};

export async function sendTemplateMessage(cfg: WaConfig, input: SendInput): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "template message"))) return offline(cfg);

  const components: Record<string, unknown>[] = [];
  if (input.otpCode) {
    components.push({ type: "body", parameters: [{ type: "text", text: input.otpCode }] });
    components.push({
      type: "button",
      sub_type: "url",
      index: 0,
      parameters: [{ type: "text", text: input.otpCode }],
    });
  } else {
    if (input.headerType === "IMAGE") {
      if (!input.headerMediaUrl) {
        throw new MetaError("IMAGE header template requires a valid headerMediaUrl", 132012);
      }
      const mediaId = await uploadWhatsAppMedia(cfg, input.headerMediaUrl);
      const rawFallback = absoluteUrl(input.headerMediaUrl) ?? input.headerMediaUrl;
      const fallbackLink = await signMediaUrlIfNeeded(rawFallback, cfg.clientId);

      // FAIL-CLOSED: If direct Meta upload failed and the fallback link is an ephemeral Meta preview link,
      // fail closed immediately with MetaError 131053 to prevent submitting a guaranteed-to-fail request to Meta Cloud API.
      if (!mediaId && isEphemeralCdnUrl(rawFallback)) {
        throw new MetaError(
          `Template header image upload failed and the fallback link is an ephemeral Meta preview link (${rawFallback.slice(0, 48)}...). Failing closed to prevent Meta Error 131053.`,
          131053
        );
      }

      components.push({
        type: "header",
        parameters: [{ type: "image", image: mediaId ? { id: mediaId } : { link: fallbackLink } }],
      });
    } else if (input.headerType === "TEXT" && input.headerParams.length) {
      components.push({ type: "header", parameters: input.headerParams.map((text) => ({ type: "text", text })) });
    }
    if (input.bodyParams.length) {
      components.push({ type: "body", parameters: input.bodyParams.map((text) => ({ type: "text", text })) });
    }
    if (input.catalogButtonIndex != null && input.catalogButtonIndex >= 0) {
      const action = input.catalogThumbnailProductId
        ? { thumbnail_product_retailer_id: input.catalogThumbnailProductId }
        : {};
      components.push({
        type: "button",
        sub_type: "CATALOG",
        index: input.catalogButtonIndex,
        parameters: [{ type: "action", action }],
      });
    }
    for (const ub of input.urlButtonParams ?? []) {
      components.push({
        type: "button",
        sub_type: "url",
        index: ub.index,
        parameters: [{ type: "text", text: ub.value }],
      });
    }
    for (const qr of input.quickReplyPayloads ?? []) {
      components.push({ type: "button", sub_type: "quick_reply", index: qr.index, parameters: [{ type: "payload", payload: qr.payload }] });
    }
  }

  const payload: Record<string, unknown> = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: input.to,
    type: "template",
    template: { name: input.templateName, language: { code: input.language }, components },
  };
  if (input.bizOpaqueCallbackData) {
    payload.biz_opaque_callback_data = input.bizOpaqueCallbackData;
  }

  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** A plain text message. WhatsApp only allows it within 24 hours of the customer's last message. */
export async function sendTextMessage(
  cfg: WaConfig,
  to: string,
  body: string,
  options?: { bizOpaqueCallbackData?: string | null; replyToMessageId?: string | null },
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "text message"))) return offline(cfg);
  const payload: Record<string, unknown> = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: { body, preview_url: false },
  };
  if (options?.replyToMessageId) {
    payload.context = { message_id: options.replyToMessageId };
  }
  if (options?.bizOpaqueCallbackData) {
    payload.biz_opaque_callback_data = options.bizOpaqueCallbackData;
  }
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** Sends an image or document inside the customer's 24-hour service window. */
export async function sendMediaMessage(
  cfg: WaConfig,
  to: string,
  mediaUrl: string,
  caption?: string,
  options?: {
    bizOpaqueCallbackData?: string | null;
    replyToMessageId?: string | null;
    mediaType?: "image" | "document" | "video" | "audio";
    filename?: string | null;
    mimeType?: string | null;
  },
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "media message"))) return offline(cfg);
  const inferredPdf = Boolean(options?.mimeType?.toLowerCase().includes("pdf")) || /\.pdf(\?|$)/i.test(mediaUrl);
  const type = options?.mediaType ?? (inferredPdf ? "document" : "image");
  const safeFilename = (options?.filename ?? "attachment.pdf").replace(/[^\w.\- ]+/g, "_").slice(0, 80) || "attachment.pdf";
  const signedUrl = await signMediaUrlIfNeeded(mediaUrl, cfg.clientId);
  const normalizedUrl = absoluteUrl(signedUrl) ?? signedUrl;
  const mediaId = await uploadWhatsAppMedia(cfg, mediaUrl);
  const payload =
    type === "document"
      ? mediaId
        ? { id: mediaId, ...(caption ? { caption } : {}), filename: safeFilename }
        : { link: normalizedUrl, ...(caption ? { caption } : {}), filename: safeFilename }
      : mediaId
        ? { id: mediaId, ...(caption ? { caption } : {}) }
        : { link: normalizedUrl, ...(caption ? { caption } : {}) };
  const bodyPayload: Record<string, unknown> = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type,
    [type]: payload,
  };
  if (options?.replyToMessageId) {
    bodyPayload.context = { message_id: options.replyToMessageId };
  }
  if (options?.bizOpaqueCallbackData) {
    bodyPayload.biz_opaque_callback_data = options.bizOpaqueCallbackData;
  }
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify(bodyPayload),
  });
  return { id: res.messages[0].id, simulated: false };
}

export type CallAction = "pre_accept" | "accept" | "reject" | "terminate";

/** Answers, rejects or hangs up a WhatsApp voice call; accepting sends the browser's SDP answer. */
export async function callAction(cfg: WaConfig, callId: string, action: CallAction, sdp?: string) {
  if (!cfg.live) {
    if (cfg.notConnected) throw new MetaError(NOT_CONNECTED, NOT_CONNECTED_CODE);
    return;
  }
  await graph(cfg, `${cfg.phoneNumberId}/calls`, {
    method: "POST",
    body: JSON.stringify({ messaging_product: "whatsapp", call_id: callId, action, ...(sdp && { session: { sdp_type: "answer", sdp } }) }),
  });
}

/** Rings a customer on WhatsApp with the browser's SDP offer; their answer arrives on the calls webhook. */
export async function startMetaCall(cfg: WaConfig, to: string, sdp: string): Promise<string> {
  if (!cfg.live) throw new MetaError("Calling needs the WhatsApp Cloud API connected.");
  const res = await graph<{ calls?: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/calls`, {
    method: "POST",
    body: JSON.stringify({ messaging_product: "whatsapp", to, action: "connect", session: { sdp_type: "offer", sdp } }),
  });
  const id = res.calls?.[0]?.id;
  if (!id) throw new MetaError("Meta did not return a call id.");
  return id;
}

/**
 * Asks a customer to allow calls from us. Like a typed message, WhatsApp only allows it
 * within 24 hours of the customer's last message.
 */
export async function sendCallPermissionRequest(cfg: WaConfig, to: string, body: string): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "call permission request"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: { type: "call_permission_request", action: { name: "call_permission_request" }, body: { text: body } },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** Rupees as WhatsApp payment amounts: an integer with offset 100 (paise). */
const paise = (n: number) => ({ value: Math.round(n * 100), offset: 100 });

export type PaymentRequest = {
  /** Unique per order; Meta echoes it back on the payment webhook. Max 35 characters. */
  referenceId: string;
  configuration: string;
  items: { id: string; name: string; quantity: number; price: number }[];
  total: number;
  /** The catalogue the items came from; WhatsApp then shows each product's picture. */
  catalogId?: string | null;
};

/** The order_details parameters behind WhatsApp's "Review and pay" button (UPI). */
function orderDetails(p: PaymentRequest) {
  const lines = p.items.filter((i) => i.quantity > 0);
  const itemsTotal = lines.reduce((sum, i) => sum + i.price * i.quantity, 0);
  const shippingAmount = itemsTotal > 0 ? Math.max(0, Math.round((p.total - itemsTotal) * 100) / 100) : 0;
  // Meta checks that items + shipping + tax == total_amount; when item prices are missing, send one line for the order.
  const itemized = itemsTotal > 0 && Math.abs(itemsTotal + shippingAmount - p.total) < 0.01;
  const items = itemized
    ? lines.map((i) => ({ retailer_id: i.id.slice(0, 50), name: i.name.slice(0, 60), amount: paise(i.price), quantity: i.quantity }))
    : [{ retailer_id: "order", name: "Your order", amount: paise(p.total), quantity: 1 }];
  return {
    reference_id: p.referenceId,
    type: "physical-goods",
    payment_type: "upi",
    payment_configuration: p.configuration,
    currency: "INR",
    total_amount: paise(p.total),
    // Only itemized carts can point at the catalogue: every retailer_id must be one of its products.
    order: {
      status: "pending",
      ...(itemized && p.catalogId && { catalog_id: p.catalogId }),
      items,
      subtotal: paise(itemized ? itemsTotal : p.total),
      ...(itemized && shippingAmount > 0 ? { shipping: { ...paise(shippingAmount), description: "Shipping" } } : {}),
      tax: { ...paise(0), description: "Included" },
    },
  };
}

/** Within the 24-hour window: an interactive order_details message with the "Review and pay" button. */
export async function sendPaymentRequest(cfg: WaConfig, to: string, body: string, p: PaymentRequest): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "payment request"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: { type: "order_details", body: { text: body.slice(0, 1024) }, action: { name: "review_and_pay", parameters: orderDetails(p) } },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * Outside the window: an approved template with WhatsApp's "Review and pay" button, either our own
 * or one added from Meta's template library (those are approved straight away).
 */
export async function sendPaymentTemplate(
  cfg: WaConfig,
  to: string,
  template: { name: string; language: string; bodyParams: string[]; headerParams: string[]; headerImage?: string | null },
  p: PaymentRequest,
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "payment template"))) return offline(cfg);
  const mediaId = template.headerImage ? await uploadWhatsAppMedia(cfg, template.headerImage) : null;
  const rawFallback = template.headerImage ? (absoluteUrl(template.headerImage) ?? template.headerImage) : null;
  const fallbackLink = rawFallback ? await signMediaUrlIfNeeded(rawFallback, cfg.clientId) : null;
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: template.name,
        language: { code: template.language },
        components: [
          ...(template.headerImage
            ? [
                {
                  type: "header",
                  parameters: [{ type: "image", image: mediaId ? { id: mediaId } : { link: fallbackLink } }],
                },
              ]
            : []),
          ...(template.headerParams.length ? [{ type: "header", parameters: template.headerParams.map((text) => ({ type: "text", text })) }] : []),
          ...(template.bodyParams.length ? [{ type: "body", parameters: template.bodyParams.map((text) => ({ type: "text", text })) }] : []),
          { type: "button", sub_type: "order_details", index: 0, parameters: [{ type: "action", action: { order_details: orderDetails(p) } }] },
        ],
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * Updates the order card in the customer's chat after a "Review and pay" message, e.g. to "processing"
 * once paid. Sent as a reply to their payment, inside the window it opens.
 */
export async function sendOrderStatus(cfg: WaConfig, to: string, referenceId: string, status: "processing" | "partially-shipped" | "shipped" | "completed" | "canceled", body: string, description?: string) {
  if (!(await isOutboundLiveAllowed(cfg, "order status update"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "order_status",
        body: { text: body.slice(0, 1024) },
        action: { name: "review_order", parameters: { reference_id: referenceId, order: { status, ...(description && { description: description.slice(0, 120) }) } } },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * WhatsApp's "View catalog" message: opens the catalogue linked to the sending number. Free inside the
 * customer's 24-hour window (a service message), unlike a catalogue template.
 */
export async function sendCatalogMessage(cfg: WaConfig, to: string, body: string): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "catalog message"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: { type: "catalog_message", body: { text: body.slice(0, 1024) }, action: { name: "catalog_message" } },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

export type InteractiveReplyButton = { id: string; title: string };

/**
 * Sends interactive reply buttons (up to 3 buttons) inside the customer's 24-hour service window.
 * E.g. "Confirm COD" vs "Cancel Order".
 */
export async function sendInteractiveButtons(
  cfg: WaConfig,
  to: string,
  body: string,
  buttons: InteractiveReplyButton[],
  opts: { header?: string; footer?: string } = {}
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "interactive buttons"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "button",
        ...(opts.header ? { header: { type: "text", text: opts.header.slice(0, 60) } } : {}),
        body: { text: body.slice(0, 1024) },
        ...(opts.footer ? { footer: { text: opts.footer.slice(0, 60) } } : {}),
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: {
              id: b.id.slice(0, 256),
              title: b.title.slice(0, 20),
            },
          })),
        },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * A message with one button that opens a link (WhatsApp's "cta_url"), inside the customer's 24-hour window.
 * E.g. "Chat to Order", opening a chat with the shop's main number.
 */
export async function sendCtaUrl(
  cfg: WaConfig,
  to: string,
  body: string,
  button: { text: string; url: string },
  opts: { footer?: string } = {},
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "cta url message"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "cta_url",
        body: { text: body.slice(0, 1024) },
        ...(opts.footer ? { footer: { text: opts.footer.slice(0, 60) } } : {}),
        action: { name: "cta_url", parameters: { display_text: button.text.slice(0, 20), url: button.url } },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * A list message (up to 10 rows) inside the 24-hour window: the customer taps the button, then one row; the answer
 * comes back as a list_reply with the row's id.
 */
export async function sendInteractiveList(
  cfg: WaConfig,
  to: string,
  body: string,
  button: string,
  rows: { id: string; title: string; description?: string }[],
  opts: { header?: string; footer?: string } = {},
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "interactive list"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "list",
        ...(opts.header ? { header: { type: "text", text: opts.header.slice(0, 60) } } : {}),
        body: { text: body.slice(0, 1024) },
        ...(opts.footer ? { footer: { text: opts.footer.slice(0, 60) } } : {}),
        action: {
          button: button.slice(0, 20),
          sections: [
            {
              rows: rows.slice(0, 10).map((r) => ({
                id: r.id.slice(0, 200),
                title: r.title.slice(0, 24),
                ...(r.description ? { description: r.description.slice(0, 72) } : {}),
              })),
            },
          ],
        },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/**
 * WhatsApp's own address form (India only): the customer taps the button, fills in name, phone, pincode, house,
 * area, city and state, and the answer comes back as an nfm_reply. values fills fields in; validation_errors
 * marks fields to fix (the customer can't send until they do).
 */
export async function sendAddressMessage(
  cfg: WaConfig,
  to: string,
  body: string,
  opts: { values?: Record<string, string>; errors?: Record<string, string> } = {},
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "address message"))) return offline(cfg);
  const values = opts.values && Object.keys(opts.values).length ? opts.values : undefined;
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "address_message",
        body: { text: body.slice(0, 1024) },
        action: {
          name: "address_message",
          parameters: { country: "IN", ...(values ? { values } : {}), ...(opts.errors ? { validation_errors: opts.errors } : {}) },
        },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** A message with WhatsApp's "Send location" button; the customer's pin comes back as a location message. */
export async function sendLocationRequest(cfg: WaConfig, to: string, body: string): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "location request"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: { type: "location_request_message", body: { text: body.slice(0, 1024) }, action: { name: "send_location" } },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** Sends a native Meta WhatsApp Flow interactive message with a cryptographically signed flow_token (V3-C). */
export async function sendWhatsAppFlowMessage(
  cfg: WaConfig,
  to: string,
  opts: {
    body: string;
    footer?: string | null;
    metaFlowId: string;
    flowToken: string;
    ctaText: string;
    initialScreen?: string | null;
    data?: Record<string, unknown>;
    draftMode?: boolean;
  },
): Promise<{ id: string; simulated: boolean }> {
  if (!(await isOutboundLiveAllowed(cfg, "whatsapp flow"))) return offline(cfg);
  const res = await graph<{ messages: { id: string }[] }>(cfg, `${cfg.phoneNumberId}/messages`, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "flow",
        body: { text: opts.body.slice(0, 1024) },
        ...(opts.footer ? { footer: { text: opts.footer.slice(0, 60) } } : {}),
        action: {
          name: "flow",
          parameters: {
            flow_message_version: "3",
            flow_token: opts.flowToken.slice(0, 200),
            flow_id: opts.metaFlowId.trim(),
            flow_cta: opts.ctaText.trim().slice(0, 30),
            mode: opts.draftMode ? "draft" : "published",
            flow_action: "navigate",
            flow_action_payload: {
              screen: opts.initialScreen?.trim() || "START",
              ...(opts.data && Object.keys(opts.data).length ? { data: opts.data } : {}),
            },
          },
        },
      },
    }),
  });
  return { id: res.messages[0].id, simulated: false };
}

/** Best-effort Meta capability: marks inbound customer message read and optionally shows typing indicator (V3-C). */
export async function markMessageReadAndTyping(
  cfg: WaConfig,
  inboundMessageId: string,
  showTyping = true,
): Promise<boolean> {
  if (!cfg.live || !cfg.token || !cfg.phoneNumberId || !inboundMessageId) return false;
  try {
    await graph(cfg, `${cfg.phoneNumberId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: inboundMessageId,
        ...(showTyping ? { typing_indicator: { type: "text" } } : {}),
      }),
    });
    return true;
  } catch {
    return false;
  }
}

export type MetaTemplate = {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  rejected_reason?: string;
  components: MetaComponent[];
};

export type MetaPhoneNumber = { id: string; display_phone_number: string; verified_name: string; quality_rating?: string };

/** The sending numbers in a WhatsApp Business Account. Only the token in `cfg` is used. */
export async function listPhoneNumbers(cfg: WaConfig, businessAccountId: string) {
  const res = await graph<{ data: MetaPhoneNumber[] }>(cfg, `${businessAccountId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`);
  return res.data;
}

export type MetaBusinessProfile = {
  about?: string;
  address?: string;
  description?: string;
  email?: string;
  profile_picture_url?: string;
  websites?: string[];
  vertical?: string;
  messaging_product?: string;
};

export type MetaBusinessProfileResult =
  | { ok: true; profile: MetaBusinessProfile }
  | { ok: false; simulated?: boolean; notConnected?: boolean; code?: number; message: string };

export type MetaProfilePhotoUpdateResult =
  | { ok: true; simulated?: boolean; profilePictureUrl?: string }
  | { ok: false; notConnected?: boolean; code?: number; message: string };

function friendlyMetaProfileError(err: unknown): { code?: number; message: string } {
  if (err instanceof MetaError) {
    if (err.code === 10 || err.code === 200) {
      return {
        code: err.code,
        message: "Meta blocked profile edits for this number (missing whatsapp_business_management permission on this connection).",
      };
    }
    if (err.code === 100) {
      return {
        code: err.code,
        message: "Meta does not allow updating the WhatsApp profile picture on this phone number ID.",
      };
    }
    if (err.code === 190) {
      return {
        code: err.code,
        message: "Meta access token expired or invalid. Reconnect WhatsApp Integration to update this number's DP.",
      };
    }
    return { code: err.code, message: err.message };
  }
  return { message: err instanceof Error ? err.message : "Could not reach Meta Graph API." };
}

/**
 * Fetches live WhatsApp Business Profile metadata (including `profile_picture_url`) for one connected phone number.
 * Never mutates remote state and skips remote HTTP calls in DEMO or disconnected workspaces.
 */
export async function getMetaBusinessProfile(cfg: WaConfig): Promise<MetaBusinessProfileResult> {
  if (cfg.clientId) {
    const mode = await getTenantWorkspaceMode(cfg.clientId);
    if (mode === "DEMO") {
      return { ok: false, simulated: true, notConnected: true, message: "Demo workspace: live Meta profile fetch skipped." };
    }
    if (mode === "SUSPENDED") {
      return { ok: false, message: "Workspace is suspended." };
    }
  }
  if (!cfg.live || cfg.notConnected || !cfg.token || !cfg.phoneNumberId) {
    return { ok: false, notConnected: true, message: "WhatsApp Cloud API is not connected for this number." };
  }
  try {
    const res = await graph<{ data?: MetaBusinessProfile[] }>(
      cfg,
      `${cfg.phoneNumberId}/whatsapp_business_profile?fields=about,description,email,profile_picture_url,websites,vertical`,
    );
    const profile = Array.isArray(res?.data) ? (res.data[0] ?? {}) : {};
    return { ok: true, profile };
  } catch (err) {
    return { ok: false, ...friendlyMetaProfileError(err) };
  }
}

/**
 * Validates a 1:1 square JPEG/PNG (>=192x192, <=5 MB), uploads it via Meta's Resumable Upload API
 * to obtain `profile_picture_handle`, and sets the WhatsApp Business profile picture for `cfg.phoneNumberId`.
 */
export async function updateMetaBusinessProfilePicture(
  cfg: WaConfig,
  imageUrl: string,
): Promise<MetaProfilePhotoUpdateResult> {
  const check = await validateProfilePictureAsset(imageUrl, cfg.clientId);
  if (!check.ok) {
    return { ok: false, message: check.reason };
  }

  if (cfg.clientId) {
    const mode = await getTenantWorkspaceMode(cfg.clientId);
    if (mode === "DEMO") {
      return { ok: true, simulated: true };
    }
    if (mode === "SUSPENDED") {
      return { ok: false, message: "Workspace is suspended. Profile updates are disabled." };
    }
  }

  if (!cfg.live || cfg.notConnected || !cfg.token || !cfg.phoneNumberId) {
    return { ok: false, notConnected: true, message: "WhatsApp Cloud API is not connected for this number." };
  }

  try {
    const handle = await uploadHeaderSample(cfg, imageUrl);
    await graph<{ success?: boolean }>(cfg, `${cfg.phoneNumberId}/whatsapp_business_profile`, {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        profile_picture_handle: handle,
      }),
    });
    const refreshed = await getMetaBusinessProfile(cfg);
    return {
      ok: true,
      simulated: false,
      profilePictureUrl: refreshed.ok ? refreshed.profile.profile_picture_url : undefined,
    };
  } catch (err) {
    return { ok: false, ...friendlyMetaProfileError(err) };
  }
}

export async function listMetaTemplates(cfg: WaConfig) {
  const { wabaId } = cfg;
  const all: MetaTemplate[] = [];
  let path: string | null =
    `${wabaId}/message_templates?fields=id,name,language,status,category,rejected_reason,components&limit=100`;
  while (path) {
    const page: { data: MetaTemplate[]; paging?: { next?: string } } = await graph(cfg, path);
    all.push(...page.data);
    path = page.paging?.next ? page.paging.next.replace(`${GRAPH}/`, "") : null;
  }
  return all;
}

export async function createMetaTemplate(cfg: WaConfig, t: { name: string; language: string; category: string; components: unknown[] }) {
  const { wabaId } = cfg;
  return graph<{ id: string; status: string; category: string }>(cfg, `${wabaId}/message_templates`, {
    method: "POST",
    body: JSON.stringify({ ...t, allow_category_change: true }),
  });
}

export async function editMetaTemplate(cfg: WaConfig, metaId: string, components: unknown[]) {
  return graph<{ success: boolean }>(cfg, metaId, { method: "POST", body: JSON.stringify({ components }) });
}

export async function deleteMetaTemplate(cfg: WaConfig, name: string) {
  const { wabaId } = cfg;
  return graph(cfg, `${wabaId}/message_templates?name=${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** Uploads an image through the Resumable Upload API and returns the handle Meta needs as an example. */
export async function uploadHeaderSample(cfg: WaConfig, imageUrl: string) {
  const { token } = cfg;
  let { appId } = cfg;

  const resolved = await resolveImageBytes(imageUrl);
  let bytes: ArrayBuffer;
  let type = "image/jpeg";
  if (resolved) {
    bytes = resolved.bytes.buffer.slice(resolved.bytes.byteOffset, resolved.bytes.byteOffset + resolved.bytes.byteLength) as ArrayBuffer;
    type = resolved.mimeType;
  } else {
    const img = await fetch(absoluteUrl(imageUrl) ?? imageUrl, { cache: "no-store" });
    if (!img.ok) throw new MetaError("Could not download the header image. Check the URL is public.");
    bytes = await img.arrayBuffer();
    type = img.headers.get("content-type")?.split(";")[0] ?? "image/jpeg";
  }

  // Resolve the exact Meta App ID that issued this token if not matching or missing
  try {
    const appInfo = await graph<{ id?: string }>(cfg, "app");
    if (appInfo?.id) appId = appInfo.id;
  } catch {
    // Fallback to configured appId
  }
  if (!appId) throw new MetaError("Set META_APP_ID to use image headers.");

  const session = await graph<{ id: string }>(
    cfg,
    `${appId}/uploads?file_length=${bytes.byteLength}&file_type=${encodeURIComponent(type)}`,
    { method: "POST" },
  );
  const res = await fetch(`${GRAPH}/${session.id}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${token}`, file_offset: "0" },
    body: bytes,
  });
  const json = await res.json();
  if (!res.ok || !json.h) throw new MetaError(json.error?.message ?? "Image upload to Meta failed.");
  return json.h as string;
}

export function mapMetaStatus(s: string) {
  switch (s) {
    case "APPROVED":
      return "APPROVED" as const;
    case "REJECTED":
      return "REJECTED" as const;
    case "PAUSED":
      return "PAUSED" as const;
    case "DISABLED":
      return "DISABLED" as const;
    default:
      return "PENDING" as const; // PENDING, IN_APPEAL, PENDING_DELETION…
  }
}

/**
 * Strict state transition matrix for WhatsApp message delivery lifecycles.
 * Prevents out-of-order or duplicate webhooks from downgrading terminal statuses.
 * Specifically guarantees:
 * 1. FAILED cannot overwrite DELIVERED or READ.
 * 2. SENT cannot downgrade DELIVERED or READ.
 * 3. READ is terminal.
 * 4. Confirmed FAILED is terminal (cannot be revived by delayed SENT).
 * 5. SKIPPED is terminal.
 * 6. Ambiguous UNKNOWN_OUTCOME / timeouts stored as FAILED can be safely reconciled by late valid Meta webhooks.
 */
export const UNKNOWN_OUTCOME_PREFIX = "UNKNOWN_OUTCOME";
export const UNKNOWN_OUTCOME_CODE = 990002;

/**
 * Checks whether an error or errorCode indicates an ambiguous/unknown outcome (e.g. timeout during HTTP request)
 * rather than a confirmed failure from Meta.
 */
export function isUnknownOutcome(error?: string | null, errorCode?: number | null): boolean {
  if (errorCode === UNKNOWN_OUTCOME_CODE) return true;
  if (!error) return false;
  return error.startsWith(UNKNOWN_OUTCOME_PREFIX) || error.includes("UNKNOWN_OUTCOME");
}

export const ALLOWED_STATUS_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  QUEUED: new Set(["SENT", "DELIVERED", "READ", "FAILED", "SKIPPED", "UNKNOWN_OUTCOME"]),
  UNKNOWN_OUTCOME: new Set(["SENT", "DELIVERED", "READ", "FAILED"]),
  SENT: new Set(["DELIVERED", "READ", "FAILED"]),
  DELIVERED: new Set(["READ"]),
  READ: new Set<string>(),
  FAILED: new Set<string>(),
  SKIPPED: new Set<string>(),
};

export function canTransitionStatus(
  current: string,
  next: string,
  options?: { isUnknownOutcome?: boolean; currentError?: string | null; currentErrorCode?: number | null }
): boolean {
  const c = current?.toUpperCase();
  const n = next?.toUpperCase();

  // If the current message has an ambiguous/unknown outcome (e.g. timeout before response was received),
  // a late genuine webhook callback (SENT, DELIVERED, READ) proves Meta did receive and process it.
  // Such unknown outcomes are safely reconcilable, whereas confirmed failures (Meta error codes) remain terminal.
  const unknown = options?.isUnknownOutcome || isUnknownOutcome(options?.currentError, options?.currentErrorCode);
  if ((c === "FAILED" && unknown) || c === "UNKNOWN_OUTCOME") {
    return n === "SENT" || n === "DELIVERED" || n === "READ" || n === "FAILED";
  }

  return Boolean(ALLOWED_STATUS_TRANSITIONS[c]?.has(n));
}

/**
 * Product names for retailer ids in a catalogue. Carts only carry ids, so orders look them up here.
 * Needs the token to have catalog_management (or business_management) permission.
 */
export async function catalogProductNames(cfg: WaConfig, catalogId: string, retailerIds: string[]) {
  const names = new Map<string, string>();
  if (!cfg.live || !retailerIds.length) return names;
  const filter = encodeURIComponent(JSON.stringify({ retailer_id: { is_any: retailerIds } }));
  const res = await graph<{ data: { retailer_id: string; name: string }[] }>(cfg, `${catalogId}/products?fields=retailer_id,name&limit=100&filter=${filter}`);
  for (const p of res.data ?? []) if (p.retailer_id && p.name) names.set(p.retailer_id, p.name);
  return names;
}

/** Syncs the WhatsApp Business Profile (about/tagline, website, description) on a phone number in Meta. */
export async function syncMetaBusinessProfile(
  cfg: WaConfig,
  profile: { about?: string | null; description?: string | null; website?: string | null; address?: string | null; email?: string | null },
) {
  if (!cfg.live || !cfg.phoneNumberId) return false;
  const body: Record<string, unknown> = { messaging_product: "whatsapp" };
  if (profile.about?.trim()) body.about = profile.about.trim().slice(0, 139);
  if (profile.description?.trim()) body.description = profile.description.trim().slice(0, 512);
  if (profile.address?.trim()) body.address = profile.address.trim().slice(0, 256);
  if (profile.email?.trim()) body.email = profile.email.trim().slice(0, 128);
  if (profile.website?.trim()) body.websites = [profile.website.trim()];
  if (Object.keys(body).length <= 1) return false;
  try {
    await graph(cfg, `${cfg.phoneNumberId}/whatsapp_business_profile`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return true;
  } catch (e) {
    console.warn("Meta business profile sync skipped:", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Ensures WhatsApp Cloud API voice calling is enabled on a phone number in Meta. */
export async function enableMetaCalling(cfg: WaConfig) {
  if (!cfg.live || !cfg.phoneNumberId) return false;
  try {
    await graph(cfg, `${cfg.phoneNumberId}/settings`, {
      method: "POST",
      body: JSON.stringify({
        calling: {
          status: "ENABLED",
          call_icon_visibility: "DEFAULT",
          callback_permission_status: "ENABLED",
        },
      }),
    });
    return true;
  } catch (e) {
    console.warn("Meta calling settings sync skipped:", e instanceof Error ? e.message : e);
    return false;
  }
}

/**
 * Incoming WhatsApp calls on a number (Meta: POST /{phone-number-id}/settings, "calling").
 * On: calling enabled and the call button shown, so customers can call the business.
 * Off: the call button is hidden and customers can't call on their own; calling itself stays enabled, so the
 * business can still call customers who allowed it.
 */
export type IncomingCalls = "on" | "off";

/** What Meta has for this number now; null when it can't be read (not connected, or Meta refused). */
export async function getIncomingCalls(cfg: WaConfig): Promise<IncomingCalls | null> {
  if (!cfg.live || !cfg.phoneNumberId) return null;
  const res = await graph<{ calling?: { status?: string; call_icon_visibility?: string } }>(cfg, `${cfg.phoneNumberId}/settings`);
  const c = res.calling;
  return c?.status === "ENABLED" && c.call_icon_visibility !== "DISABLE_ALL" ? "on" : "off";
}

export async function setIncomingCalls(cfg: WaConfig, on: boolean): Promise<void> {
  if (!cfg.live || !cfg.phoneNumberId) throw new MetaError("Calling needs the WhatsApp Cloud API connected.");
  await graph(cfg, `${cfg.phoneNumberId}/settings`, {
    method: "POST",
    body: JSON.stringify({ calling: on ? { status: "ENABLED", call_icon_visibility: "DEFAULT" } : { call_icon_visibility: "DISABLE_ALL" } }),
  });
}
