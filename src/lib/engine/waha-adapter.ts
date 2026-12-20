/**
 * Capability-aware WAHA provider adapter & scoped numbered-menu state guard (`P0-G` / `P1-C`).
 * Strictly distinguishes non-production / explicitly authorized WAHA QA sessions from Meta Cloud API.
 */

export type BotProviderType = "META" | "LOCAL";

export type ProviderCapabilityLevel =
  | "native"
  | "numbered_text_fallback"
  | "text_fallback"
  | "unsupported";

export const WAHA_CAPABILITY_MATRIX: Record<string, ProviderCapabilityLevel> = {
  send_message: "native",
  interactive_buttons: "numbered_text_fallback",
  interactive_list: "numbered_text_fallback",
  cta_url: "text_fallback",
  collect_input: "native",
  action: "native",
  condition: "native",
  ai_agent: "native",
  request_location: "text_fallback",
  whatsapp_flow: "unsupported",
  send_template: "unsupported",
  wait: "native",
  http_request: "native",
  handoff: "native",
  ab_split: "native",
  call_flow: "native",
};

/**
 * Compliance gate (`P0-G`): WAHA uses unofficial WhatsApp Web sessions whose Terms restrict
 * multi-tenant SaaS automation without written permission. Keep strictly disabled unless opted in.
 */
export function isWahaBotAutomationEnabled(): boolean {
  return process.env.WAHA_BOT_AUTOMATION_ENABLED === "true";
}

export type PendingPromptOption = {
  num: string;
  id: string;
  title: string;
  handle: string;
};

export type PendingPromptState = {
  promptId: string;
  flowSessionId: string;
  flowVersionId: number;
  nodeId: string;
  options: PendingPromptOption[];
  expiresAt: string;
  provider: BotProviderType;
};

/** Converts Meta interactive buttons/list/CTA/location actions into clean WAHA plain-text fallback prompts. */
export function formatActionForWahaText(
  act:
    | { kind: "interactive_buttons"; header?: string | null; body: string; footer?: string | null; buttons: { id: string; title: string }[] }
    | { kind: "interactive_list"; header?: string | null; body: string; footer?: string | null; rows: { id: string; title: string; description?: string | null }[] }
    | { kind: "cta_url"; body: string; footer?: string | null; buttonText: string; url: string }
    | { kind: "request_location"; body: string },
): string {
  if (act.kind === "interactive_buttons") {
    const lines = act.buttons.map((b, i) => `${i + 1}. ${b.title}`);
    return [act.header, act.body, lines.join("\n"), `Reply with 1-${act.buttons.length}.`, act.footer]
      .filter(Boolean)
      .join("\n\n");
  }
  if (act.kind === "interactive_list") {
    const lines = act.rows.map((r, i) => `${i + 1}. ${r.title}${r.description ? ` — ${r.description}` : ""}`);
    return [act.header, act.body, lines.join("\n"), `Reply with 1-${act.rows.length}.`, act.footer]
      .filter(Boolean)
      .join("\n\n");
  }
  if (act.kind === "cta_url") {
    return [act.body, `${act.buttonText}: ${act.url}`, act.footer].filter(Boolean).join("\n\n");
  }
  return `${act.body}\n\n(Share your WhatsApp location pin here.)`;
}

/** Validates a numeric or option reply strictly against an active, unexpired PendingPromptState. */
export function matchPendingPromptReply(
  inboundText: string,
  pendingPrompt: PendingPromptState | null | undefined,
  activeSession: { sessionId: string; publishedVersion: number; nodeId: string },
  now: Date = new Date(),
): { status: "matched"; handle: string } | { status: "expired" } | { status: "unmatched" } {
  if (!pendingPrompt) return { status: "unmatched" };
  if (
    pendingPrompt.flowSessionId !== activeSession.sessionId ||
    pendingPrompt.flowVersionId !== activeSession.publishedVersion ||
    pendingPrompt.nodeId !== activeSession.nodeId
  ) {
    return { status: "unmatched" };
  }
  const expMs = Date.parse(pendingPrompt.expiresAt);
  if (Number.isFinite(expMs) && now.getTime() > expMs) {
    return { status: "expired" };
  }
  const norm = inboundText.trim().toLowerCase();
  if (!norm) return { status: "unmatched" };
  const numHit = pendingPrompt.options.find((o) => o.num === norm || o.title.trim().toLowerCase() === norm);
  return numHit ? { status: "matched", handle: numHit.handle } : { status: "unmatched" };
}

export type NormalizedWahaInbound = {
  providerMessageId: string;
  phone: string;
  text: string;
  kind: "text" | "media";
  hasMedia: boolean;
  mediaUrl: string | null;
  mediaType: string | null;
  timestampSec: number;
  sessionName: string;
  isGroup: boolean;
  fromMe: boolean;
};

/** Normalizes both `message` and `message.any` WAHA webhook payloads across NOWEB/GOWS/WEBJS engines. */
export function normalizeWahaInboundPayload(eventName: string, rawEvent: unknown): NormalizedWahaInbound | null {
  if (eventName !== "message" && eventName !== "message.any") return null;
  const ev = rawEvent as { session?: unknown; payload?: Record<string, unknown> } | null;
  const p = ev?.payload;
  if (!p || typeof p !== "object") return null;

  const fromRaw = typeof p.from === "string" ? p.from : "";
  const phone = fromRaw.split("@")[0].replace(/\D/g, "");
  if (!phone) return null;

  const body = typeof p.body === "string" ? p.body.trim() : "";
  const hasMedia = Boolean(p.hasMedia);
  const mediaObj = p.media && typeof p.media === "object" ? (p.media as Record<string, unknown>) : null;
  const mediaUrl = typeof mediaObj?.url === "string" ? mediaObj.url : null;
  const mediaType = typeof mediaObj?.mimetype === "string" ? mediaObj.mimetype : typeof p.type === "string" ? p.type : null;
  const tsRaw = typeof p.timestamp === "number" ? p.timestamp : 0;
  const timestampSec = tsRaw > 1e11 ? Math.floor(tsRaw / 1000) : tsRaw;

  return {
    providerMessageId: typeof p.id === "string" && p.id ? p.id : `waha_in_${phone}_${timestampSec}`,
    phone,
    text: body || (hasMedia ? "[Photo or file]" : ""),
    kind: body ? "text" : "media",
    hasMedia,
    mediaUrl,
    mediaType,
    timestampSec,
    sessionName: typeof ev?.session === "string" ? ev.session : "",
    isGroup: fromRaw.endsWith("@g.us"),
    fromMe: Boolean(p.fromMe),
  };
}
