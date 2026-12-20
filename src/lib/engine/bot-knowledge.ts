import "server-only";
import { generateGroundedFaqReply } from "../ai";
import { shopInfoFor } from "../catalog";
import { db } from "../db";
import { opensAtText, isShopClosed } from "../pay-settings";
import { paySettingsFor } from "../pay-settings-server";
import { clock, resolveReplyLanguage } from "../assistant-intents";
import { reserveAiQuota, settleAiQuota } from "./ai-quota";
import { retrieveTenantKnowledgeChunks } from "./knowledge-chunks";
import { normalizeChatText } from "./text-guard";

// Topics that MUST stay strictly deterministic or go to human staff — never free-tier LLM (Section 5.1).
export const PROHIBITED_LLM_TOPIC_RE =
  /\b(dosage|dose|mg|ml|tablet|capsule|syrup|symptom|side\s*effect|diagnos\w*|prescription|rx|pain|fever|bp|diabetes|insulin|pregnant|allergy|pan|aadhaar|aadhar|ifsc|bank\s*account|account\s*no|otp|pin|password|upi|utr|gpay|phonepe|paytm|paid|transaction|refund|damaged|broken|cancel|invest\w*|loan|itr|gst\s*number|stock\s*tip|price|cost|rate|mrp|how\s*much)\b|மருந்து|சீட்டு|விலை/i;

export type KnowledgeMatchResult = {
  id: string;
  question: string;
  answer: string;
  mediaAssetId: string | null;
  locale: string;
  source: "deterministic-faq" | "opt-in-llm";
};

function tokenize(raw: string): string[] {
  return normalizeChatText(raw)
    .split(" ")
    .filter((w) => w.length >= 2);
}

/** Deterministic FAQ retrieval strictly scoped to `clientId` (`enabled = true`). */
export async function lookupKnowledgeDeterministic(
  clientId: string,
  customerText: string,
  preferredLang: "en" | "ta",
): Promise<KnowledgeMatchResult | null> {
  const normQuery = normalizeChatText(customerText);
  if (!normQuery || normQuery.length < 2) return null;

  const items = await db.botKnowledgeItem.findMany({
    where: { clientId, enabled: true },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
  if (!items.length) return null;

  const queryTokens = new Set(tokenize(customerText));
  let best: { item: (typeof items)[number]; score: number } | null = null;

  for (const item of items) {
    let score = 0;
    for (const kw of item.keywords) {
      const nkw = normalizeChatText(kw);
      if (!nkw) continue;
      if (normQuery === nkw) {
        score += 100;
      } else {
        const escaped = nkw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, "u").test(normQuery)) {
          score += 35;
        }
      }
    }
    const qTokens = tokenize(item.question);
    let overlap = 0;
    for (const qt of qTokens) {
      if (queryTokens.has(qt)) overlap++;
    }
    if (overlap >= 2) score += overlap * 10;

    if (preferredLang === "ta" && item.locale === "TA") score += 4;
    if (preferredLang === "en" && item.locale === "EN") score += 4;

    if (score >= 30 && (!best || score > best.score)) {
      best = { item, score };
    }
  }

  if (!best) return null;
  return {
    id: best.item.id,
    question: best.item.question,
    answer: best.item.answer,
    mediaAssetId: best.item.mediaAssetId,
    locale: best.item.locale,
    source: "deterministic-faq",
  };
}

/** Checks if a question is safe for opt-in tenant LLM FAQ fallback (zero clinical/financial/order/PII exposure). */
export function isSafeForPublicFaqLlm(customerText: string): boolean {
  const t = customerText.trim();
  if (!t || t.length < 4 || t.length > 400) return false;
  if (PROHIBITED_LLM_TOPIC_RE.test(t)) return false;
  return true;
}

/**
 * Resolves tenant-scoped FAQ reply:
 * 1) Always runs deterministic keyword/question matching first (including optional attached PDF asset).
 * 2) Only if `tenantLlmEnabled === true` AND topic passes safety screen, invokes grounded public-fact LLM.
 */
export async function resolveTenantKnowledge(opts: {
  clientId: string;
  customerText: string;
  automationLocale?: string | null;
  preferredLocaleTag?: string | null;
  tenantLlmEnabled: boolean;
  aiDailyTokenLimit?: number;
  aiRpmLimit?: number;
  aiMaxConcurrent?: number;
}): Promise<KnowledgeMatchResult | null> {
  const lang = resolveReplyLanguage(opts.customerText, opts.automationLocale);
  const direct = await lookupKnowledgeDeterministic(opts.clientId, opts.customerText, lang);
  if (direct) return direct;

  if (!opts.tenantLlmEnabled || !isSafeForPublicFaqLlm(opts.customerText)) {
    return null;
  }

  const [chunks, items, shop, pay] = await Promise.all([
    retrieveTenantKnowledgeChunks({
      clientId: opts.clientId,
      queryText: opts.customerText,
      languageTag: opts.preferredLocaleTag ?? undefined,
      limit: 6,
    }).catch(() => []),
    db.botKnowledgeItem.findMany({ where: { clientId: opts.clientId, enabled: true }, take: 10 }),
    shopInfoFor(opts.clientId),
    paySettingsFor(opts.clientId).catch(() => null),
  ]);
  if (!chunks.length && !items.length) return null;

  const quota = await reserveAiQuota({
    clientId: opts.clientId,
    estimatedTokens: 900,
    dailyTokenLimit: opts.aiDailyTokenLimit,
    rpmLimit: opts.aiRpmLimit,
    maxConcurrent: opts.aiMaxConcurrent,
  });
  if (!quota.ok) return null;

  const s = pay?.settings;
  const hoursNote = s?.hoursOn
    ? `${clock(s.openAt)} to ${clock(s.closeAt)}${isShopClosed(s) ? ` (currently closed, opens ${opensAtText(s)})` : " (currently open)"}`
    : null;
  const cityNote = shop.homeCity ? `${shop.homeCity}${shop.supportPhone ? ` · Phone: ${shop.supportPhone}` : ""}` : null;

  const chunkFacts = chunks.map((c) => ({ question: "Verified knowledge excerpt", answer: c.content }));
  const itemFacts = items.map((i) => ({ question: i.question, answer: i.answer }));
  const mergedFacts = [...chunkFacts, ...itemFacts].slice(0, 12);

  let usedTokens = 0;
  try {
    const llm = await generateGroundedFaqReply({
      businessName: shop.name,
      customerQuestion: opts.customerText,
      facts: mergedFacts,
      hoursNote,
      cityNote,
      preferredLang: lang === "ta" ? "TA" : "EN",
    });
    if (!llm) return null;
    usedTokens = Math.ceil((opts.customerText.length + llm.answer.length) / 3.5) + 180;

    return {
      id: `llm-${opts.clientId}`,
      question: opts.customerText.slice(0, 120),
      answer: llm.answer,
      mediaAssetId: null,
      locale: lang.toUpperCase(),
      source: "opt-in-llm",
    };
  } finally {
    await settleAiQuota(quota.reservation, usedTokens);
  }
}
