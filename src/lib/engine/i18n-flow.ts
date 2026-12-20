/**
 * Global BCP 47 localization, script-vs-language precedence resolution, translation overlays,
 * IANA timezone date/time formatting, and ISO 4217 currency helpers (Zero DB dependencies).
 */

import { formatInTimeZone } from "date-fns-tz";
import { FLOW_LIMITS, type BotGraphV1, type BotNode } from "./flow-schema";

export type WritingStyle = "NATIVE_SCRIPT" | "ROMANIZED" | "STANDARD";

export interface LanguagePreference {
  languageTag: string; // Valid BCP 47 tag (e.g. ta-IN, ta-Latn-IN, en-US)
  writingStyle: WritingStyle;
  displayName: string;
}

export const SUPPORTED_GLOBAL_LOCALES: readonly LanguagePreference[] = [
  { languageTag: "en-IN", writingStyle: "STANDARD", displayName: "English (India)" },
  { languageTag: "en-US", writingStyle: "STANDARD", displayName: "English (US)" },
  { languageTag: "en-GB", writingStyle: "STANDARD", displayName: "English (UK)" },
  { languageTag: "ta-IN", writingStyle: "NATIVE_SCRIPT", displayName: "தமிழ் (Tamil)" },
  { languageTag: "ta-Latn-IN", writingStyle: "ROMANIZED", displayName: "Tanglish (Romanized Tamil)" },
  { languageTag: "hi-IN", writingStyle: "NATIVE_SCRIPT", displayName: "हिन्दी (Hindi)" },
  { languageTag: "es-ES", writingStyle: "STANDARD", displayName: "Español (Spanish)" },
  { languageTag: "ar-AE", writingStyle: "NATIVE_SCRIPT", displayName: "العربية (Arabic)" },
  { languageTag: "pt-BR", writingStyle: "STANDARD", displayName: "Português (Brazil)" },
  { languageTag: "ms-MY", writingStyle: "STANDARD", displayName: "Bahasa Melayu" },
  { languageTag: "id-ID", writingStyle: "STANDARD", displayName: "Bahasa Indonesia" },
  { languageTag: "fr-FR", writingStyle: "STANDARD", displayName: "Français" },
  { languageTag: "de-DE", writingStyle: "STANDARD", displayName: "Deutsch" },
];

export type CountryPreset = {
  countryCode: string; // ISO 3166-1 alpha-2
  name: string;
  callingCode: string; // E.164 country code digits without '+'
  defaultLocale: string;
  defaultCurrency: string; // ISO 4217
  timezone: string; // IANA tz identifier
  samplePostal: string;
};

export const GLOBAL_COUNTRY_PRESETS: readonly CountryPreset[] = [
  { countryCode: "IN", name: "India", callingCode: "91", defaultLocale: "en-IN", defaultCurrency: "INR", timezone: "Asia/Kolkata", samplePostal: "600040" },
  { countryCode: "US", name: "United States", callingCode: "1", defaultLocale: "en-US", defaultCurrency: "USD", timezone: "America/New_York", samplePostal: "10001" },
  { countryCode: "GB", name: "United Kingdom", callingCode: "44", defaultLocale: "en-GB", defaultCurrency: "GBP", timezone: "Europe/London", samplePostal: "SW1A 1AA" },
  { countryCode: "AE", name: "United Arab Emirates", callingCode: "971", defaultLocale: "ar-AE", defaultCurrency: "AED", timezone: "Asia/Dubai", samplePostal: "00000" },
  { countryCode: "SG", name: "Singapore", callingCode: "65", defaultLocale: "en-SG", defaultCurrency: "SGD", timezone: "Asia/Singapore", samplePostal: "018956" },
  { countryCode: "MY", name: "Malaysia", callingCode: "60", defaultLocale: "ms-MY", defaultCurrency: "MYR", timezone: "Asia/Kuala_Lumpur", samplePostal: "50050" },
  { countryCode: "BR", name: "Brazil", callingCode: "55", defaultLocale: "pt-BR", defaultCurrency: "BRL", timezone: "America/Sao_Paulo", samplePostal: "01001-000" },
  { countryCode: "DE", name: "Germany", callingCode: "49", defaultLocale: "de-DE", defaultCurrency: "EUR", timezone: "Europe/Berlin", samplePostal: "10115" },
  { countryCode: "CA", name: "Canada", callingCode: "1", defaultLocale: "en-CA", defaultCurrency: "CAD", timezone: "America/Toronto", samplePostal: "M5V 2T6" },
  { countryCode: "AU", name: "Australia", callingCode: "61", defaultLocale: "en-AU", defaultCurrency: "AUD", timezone: "Australia/Sydney", samplePostal: "2000" },
  { countryCode: "ES", name: "Spain", callingCode: "34", defaultLocale: "es-ES", defaultCurrency: "EUR", timezone: "Europe/Madrid", samplePostal: "28001" },
  { countryCode: "ID", name: "Indonesia", callingCode: "62", defaultLocale: "id-ID", defaultCurrency: "IDR", timezone: "Asia/Jakarta", samplePostal: "10110" },
];

export const CALLING_CODE_BY_COUNTRY: Record<string, string> = Object.fromEntries(
  GLOBAL_COUNTRY_PRESETS.map((p) => [p.countryCode, p.callingCode]),
);

const BCP47_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/;

/** Validates a canonical BCP 47 tag (and rejects invented non-standard tags like raw 'TANGLISH'). */
export function isValidBcp47Tag(tag: string | null | undefined): boolean {
  if (!tag) return false;
  return BCP47_RE.test(tag.trim());
}

/** Validates an ISO 4217 currency code via Intl.NumberFormat. */
export function isValidCurrencyCode(code: string | null | undefined): boolean {
  const c = (code ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) return false;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: c });
    return true;
  } catch {
    return false;
  }
}

/** Validates an IANA timezone identifier (handles DST-capable zones cleanly). */
export function isValidIanaTimezone(tz: string | null | undefined): boolean {
  const clean = (tz ?? "").trim();
  if (!clean || clean.length > 64) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

export function normalizeLegacyLocaleToken(raw: string | null | undefined, defaultCountry = "IN"): string {
  const s = (raw ?? "").trim();
  if (isValidBcp47Tag(s)) return s;
  const upper = s.toUpperCase();
  if (upper === "TA") return "ta-IN";
  if (upper === "TANGLISH") return "ta-Latn-IN";
  if (upper === "EN") return defaultCountry === "US" ? "en-US" : defaultCountry === "GB" ? "en-GB" : "en-IN";
  return defaultCountry === "US" ? "en-US" : "en-IN";
}

const ROMANIZED_TAMIL_WORDS_RE =
  /\b(vanakkam|nandri|nanri|venum|evlo|eppo|epdi|unga|enakku|irukka|irukkaa|sollunga|kudunga|pannunga|panunga|varala|varum)\b/i;

/**
 * Separates language from script:
 * - Native scripts (Tamil, Devanagari, Arabic) map clearly to language + script tag.
 * - Distinct Romanized Tamil markers return 'ta-Latn-IN' (NOT English!).
 * - Generic Latin script without distinctive signal returns null so mixed or short texts don't overwrite saved preferences.
 */
export function detectHighConfidenceLocale(rawText: string, defaultCountry = "IN"): string | null {
  const text = (rawText ?? "").trim();
  if (text.length < 2) return null;
  if (/[\u0B80-\u0BFF]/.test(text)) return "ta-IN";
  if (/[\u0900-\u097F]/.test(text)) return "hi-IN";
  if (/[\u0600-\u06FF]/.test(text)) return "ar-AE";
  if (ROMANIZED_TAMIL_WORDS_RE.test(text)) return "ta-Latn-IN";
  // Spanish diacritics + distinctive greetings
  if (/[¿¡ñ]|\b(hola|gracias|buenos\s+dias|buenas\s+tardes|precio|envio)\b/i.test(text)) return "es-ES";
  if (/\b(ola|obrigado|obrigada|bom\s+dia|boa\s+tarde|entrega)\b/i.test(text) && defaultCountry === "BR") return "pt-BR";
  // Uncertain plain Latin text ("ok", "price?", "hi") -> null so saved preference stays untouched
  return null;
}

/**
 * Deterministic 5-tier locale precedence resolver:
 * 1. Explicit selection in current session
 * 2. Verified saved Customer preference (valid BCP 47 tag)
 * 3. High-confidence language/script detection from inbound message
 * 4. Tenant defaultLocale
 * 5. Safe English fallback
 */
export function resolveConversationLocale(opts: {
  explicitSessionLocale?: string | null;
  customerPreferredLocale?: string | null;
  inboundText?: string | null;
  tenantDefaultLocale?: string | null;
  tenantEnabledLocales?: readonly string[] | null;
  fallbackCountry?: string;
}): string {
  const country = opts.fallbackCountry || "IN";
  const enabled = opts.tenantEnabledLocales?.length ? new Set(opts.tenantEnabledLocales) : null;
  const pickIfUsable = (candidate: string | null | undefined): string | null => {
    if (!candidate) return null;
    const norm = normalizeLegacyLocaleToken(candidate, country);
    if (!isValidBcp47Tag(norm)) return null;
    if (!enabled || enabled.has(norm)) return norm;
    // Language-base match (e.g. ta-Latn-IN -> ta-IN or ta-Latn-IN)
    const base = norm.split("-")[0];
    for (const allowed of enabled) {
      if (allowed.split("-")[0] === base) return allowed;
    }
    return null;
  };

  return (
    pickIfUsable(opts.explicitSessionLocale) ??
    pickIfUsable(opts.customerPreferredLocale) ??
    pickIfUsable(opts.inboundText ? detectHighConfidenceLocale(opts.inboundText, country) : null) ??
    (isValidBcp47Tag(opts.tenantDefaultLocale) ? opts.tenantDefaultLocale! : null) ??
    "en-IN"
  );
}

export type LocalizedNodeOverlay = {
  title?: string;
  body?: string;
  text?: string;
  header?: string;
  footer?: string;
  buttonLabel?: string;
  buttonText?: string;
  promptText?: string;
  invalidRetryText?: string;
  replyText?: string;
  buttonLabels?: Record<string, string>; // key = btn.id
  rowLabels?: Record<string, { title: string; description?: string }>; // key = row.id
};

/** translations[bcp47LocaleTag][nodeId] */
export type FlowTranslationsMap = Record<string, Record<string, LocalizedNodeOverlay>>;

function pickOverlayForNode(
  nodeId: string,
  localeTag: string,
  defaultLocale: string,
  translations?: FlowTranslationsMap | null,
): LocalizedNodeOverlay | null {
  if (!translations) return null;
  const exact = translations[localeTag]?.[nodeId];
  if (exact) return exact;
  const langBase = localeTag.split("-")[0];
  if (langBase) {
    for (const [tag, map] of Object.entries(translations)) {
      if (tag.split("-")[0] === langBase && map?.[nodeId]) return map[nodeId];
    }
  }
  return translations[defaultLocale]?.[nodeId] ?? null;
}

/** Applies localized node copy while strictly keeping node.id, button IDs, row IDs, and variable keys intact. */
export function applyNodeTranslation<T extends BotNode>(
  node: T,
  localeTag: string,
  defaultLocale: string,
  translations?: FlowTranslationsMap | null,
): T {
  const ov = pickOverlayForNode(node.id, localeTag, defaultLocale, translations);
  if (!ov) return node;

  switch (node.type) {
    case "send_message":
      return { ...node, text: ov.text?.trim() || ov.body?.trim() || node.text };
    case "interactive_buttons":
      return {
        ...node,
        header: ov.header !== undefined ? ov.header : node.header,
        body: ov.body?.trim() || node.body,
        footer: ov.footer !== undefined ? ov.footer : node.footer,
        buttons: node.buttons.map((b) => ({
          id: b.id,
          title: (ov.buttonLabels?.[b.id]?.trim() || b.title).slice(0, FLOW_LIMITS.maxButtonTitleChars),
        })),
      };
    case "interactive_list":
      return {
        ...node,
        header: ov.header !== undefined ? ov.header : node.header,
        body: ov.body?.trim() || node.body,
        footer: ov.footer !== undefined ? ov.footer : node.footer,
        buttonLabel: (ov.buttonLabel?.trim() || node.buttonLabel).slice(0, FLOW_LIMITS.maxListButtonChars),
        rows: node.rows.map((r) => ({
          id: r.id,
          title: (ov.rowLabels?.[r.id]?.title?.trim() || r.title).slice(0, FLOW_LIMITS.maxListRowTitleChars),
          description: ov.rowLabels?.[r.id]?.description !== undefined ? ov.rowLabels[r.id].description : r.description,
        })),
      };
    case "collect_input":
      return {
        ...node,
        promptText: ov.promptText?.trim() || ov.body?.trim() || node.promptText,
        invalidRetryText: ov.invalidRetryText?.trim() || node.invalidRetryText,
      };
    case "cta_url":
      return {
        ...node,
        body: ov.body?.trim() || node.body,
        footer: ov.footer !== undefined ? ov.footer : node.footer,
        buttonText: (ov.buttonText?.trim() || node.buttonText).slice(0, FLOW_LIMITS.maxButtonTitleChars),
      };
    case "request_location":
      return {
        ...node,
        promptText: ov.promptText?.trim() || ov.body?.trim() || node.promptText,
        invalidRetryText: ov.invalidRetryText?.trim() || node.invalidRetryText,
      };
    case "whatsapp_flow":
      return {
        ...node,
        body: ov.body?.trim() || node.body,
        footer: ov.footer !== undefined ? ov.footer : node.footer,
        ctaText: (ov.buttonText?.trim() || node.ctaText).slice(0, 30),
      };
    case "ai_agent":
      return {
        ...node,
        welcomePrompt: ov.promptText?.trim() || ov.body?.trim() || node.welcomePrompt,
      };
    case "handoff":
      return {
        ...node,
        replyText: ov.replyText?.trim() || ov.body?.trim() || node.replyText,
      };
    default:
      return node;
  }
}

/** Validates flow translation overlays against provider character caps and enabled locale coverage. */
export function validateTranslationsForLocales(
  graph: { nodes?: readonly BotNode[]; translations?: FlowTranslationsMap | null },
  enabledLocales: readonly string[] = [],
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const translations = graph.translations;
  if (!translations) return { errors, warnings };
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];

  for (const [localeTag, nodeMap] of Object.entries(translations)) {
    if (!isValidBcp47Tag(localeTag)) {
      errors.push(`Translation uses invalid BCP 47 locale tag "${localeTag}".`);
      continue;
    }
    if (!nodeMap || typeof nodeMap !== "object") continue;
    for (const [nodeId, ov] of Object.entries(nodeMap)) {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      if (node.type === "interactive_buttons" && ov.buttonLabels) {
        for (const [btnId, label] of Object.entries(ov.buttonLabels)) {
          if (label.trim().length > FLOW_LIMITS.maxButtonTitleChars) {
            errors.push(`[${localeTag}] Button "${btnId}" on "${node.label}" exceeds ${FLOW_LIMITS.maxButtonTitleChars} characters.`);
          }
        }
      }
      if (node.type === "interactive_list" && ov.rowLabels) {
        for (const [rowId, rOv] of Object.entries(ov.rowLabels)) {
          if (rOv?.title && rOv.title.trim().length > FLOW_LIMITS.maxListRowTitleChars) {
            errors.push(`[${localeTag}] List row "${rowId}" on "${node.label}" exceeds ${FLOW_LIMITS.maxListRowTitleChars} characters.`);
          }
        }
      }
      if (node.type === "cta_url" && ov.buttonText && ov.buttonText.trim().length > FLOW_LIMITS.maxButtonTitleChars) {
        errors.push(`[${localeTag}] CTA button label on "${node.label}" exceeds ${FLOW_LIMITS.maxButtonTitleChars} characters.`);
      }
    }
  }

  for (const reqLocale of enabledLocales) {
    if (!translations[reqLocale]) continue;
    const missingCount = nodes.filter(
      (n) =>
        (n.type === "send_message" || n.type === "interactive_buttons" || n.type === "handoff") &&
        !translations[reqLocale]?.[n.id],
    ).length;
    if (missingCount > 0) {
      warnings.push(`[${reqLocale}] ${missingCount} step(s) will fall back to workspace default language.`);
    }
  }

  return { errors, warnings };
}

/** Formats monetary values strictly using stored ISO 4217 currency code (never inferred from customer spoken language). */
export function formatTenantMoney(amount: number, currencyCode = "INR", locale = "en-IN"): string {
  const safeCur = isValidCurrencyCode(currencyCode) ? currencyCode.toUpperCase() : "INR";
  const safeLoc = isValidBcp47Tag(locale) ? locale : "en-US";
  try {
    return new Intl.NumberFormat(safeLoc, { style: "currency", currency: safeCur, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${safeCur} ${amount.toFixed(2)}`;
  }
}

/** Formats UTC instant in tenant's IANA timezone (DST-aware). */
export function formatTenantTimestamp(date: Date, timezone = "Asia/Kolkata", pattern = "d MMM yyyy, h:mm a"): string {
  const tz = isValidIanaTimezone(timezone) ? timezone : "Asia/Kolkata";
  return formatInTimeZone(date, tz, pattern);
}
