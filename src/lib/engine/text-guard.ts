/**
 * Pure Unicode-safe inbound message normalization, reaction/sticker filtering,
 * bot-to-bot greeting echo detection, and deterministic keyword matching helpers.
 * Safe to import in both server webhook runtime and client simulator.
 */

export const BOT_LOOP_GUARD = {
  welcomeCooldownHours: 24,
  maxWelcomeRepliesPerDay: 1,
  botLikeBurstWindowMs: 5 * 60_000,
  maxBotLikeExchangesInWindow: 3,
  circuitBreakerMinutes: 60,
} as const;

export const GREETING_ALIASES = {
  en: ["hi", "hii", "hiii", "hello", "helo", "hey", "heyy", "hey there", "good morning", "good afternoon", "good evening", "gm", "gi"],
  ta: ["வணக்கம்", "ஹாய்", "ஹலோ", "வணக்கம"],
  tanglish: ["vanakkam", "vanakam", "vannakkam", "hai", "haii", "namaste"],
} as const;

const ALL_GREETING_EXACT = new Set<string>([
  ...GREETING_ALIASES.en,
  ...GREETING_ALIASES.ta,
  ...GREETING_ALIASES.tanglish,
]);

/**
 * Unicode-safe normalization: preserves Tamil letters/combining marks (\p{L}\p{N})
 * while stripping zero-width chars, punctuation, and redundant spaces.
 */
export function normalizeChatText(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .normalize("NFC")
    .toLocaleLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Detects Tamil script characters (\u0B80-\u0BFF). */
export function containsTamilScript(input: string | null | undefined): boolean {
  return Boolean(input && /[\u0B80-\u0BFF]/.test(input));
}

/** Strict exact-greeting check using normalized full message text. */
export function isGreetingMessage(rawText: string | null | undefined): boolean {
  const norm = normalizeChatText(rawText);
  if (!norm) return false;
  return ALL_GREETING_EXACT.has(norm);
}

/**
 * Non-conversational events (emoji reactions, stickers, unsupported system payloads)
 * remain visible in Chats history but must never start flows, call AI, or trigger replies.
 */
export function isNonConversationalInbound(input: {
  rawType?: string | null;
  kind?: string | null;
  mediaType?: string | null;
  text?: string | null;
}): boolean {
  const rawType = (input.rawType ?? "").toLowerCase();
  const kind = (input.kind ?? "").toLowerCase();
  const mediaType = (input.mediaType ?? "").toLowerCase();
  if (rawType === "reaction" || rawType === "sticker" || rawType === "system" || rawType === "unsupported" || rawType === "errors") {
    return true;
  }
  if (kind === "reaction" || mediaType === "sticker") {
    return true;
  }
  const t = (input.text ?? "").trim();
  if (/^reacted\s+/i.test(t) || /^\[sticker\]$/i.test(t)) {
    return true;
  }
  return false;
}

const BOT_ECHO_PATTERNS: RegExp[] = [
  /^\s*thank you for contacting\b/i,
  /^\s*thanks for contacting\b/i,
  /^\s*thanks for messaging\b/i,
  /^\s*welcome to\b.{2,90}\b(let us know|how (can|may) (we|i) help|please reply)\b/i,
  /^\s*you have reached\b.{2,90}\b(away|closed|auto|automated)\b/i,
  /^\s*(away message|automated reply|auto-reply|out of office)\s*:/i,
];

/**
 * Detects automated WhatsApp Business greeting/away messages from another business's phone
 * so Thabaal never enters a bot-to-bot ping-pong loop (Section 6.1).
 */
export function detectBotEchoSignals(
  rawText: string | null | undefined,
  opts?: { recentBotLikeExchanges?: number },
): { isBotEcho: boolean; patternMatched: boolean; burstExceeded: boolean; reason: string | null } {
  const txt = (rawText ?? "").trim();
  const patternMatched = BOT_ECHO_PATTERNS.some((re) => re.test(txt));
  const burstExceeded = (opts?.recentBotLikeExchanges ?? 0) >= BOT_LOOP_GUARD.maxBotLikeExchangesInWindow;
  if (patternMatched || burstExceeded) {
    return {
      isBotEcho: true,
      patternMatched,
      burstExceeded,
      reason: patternMatched ? "bot-greeting-pattern" : "bot-burst-circuit-breaker",
    };
  }
  return { isBotEcho: false, patternMatched: false, burstExceeded: false, reason: null };
}

/** Matches either exact normalized text or whole-word/phrase token containment. */
export function matchKeyword(rawText: string, keyword: string, mode: "exact" | "contains"): boolean {
  const normText = normalizeChatText(rawText);
  const normKw = normalizeChatText(keyword);
  if (!normText || !normKw) return false;
  if (mode === "exact") return normText === normKw;
  if (normText === normKw) return true;
  const escaped = normKw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, "u").test(normText);
}
