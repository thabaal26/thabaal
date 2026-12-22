/**
 * Three-level canonical template & offer fingerprinting (Zero DDL).
 * Reuses `canonicalJson` and `sha256Json` from `src/lib/whatsapp/template-snapshot.ts`
 * so cross-WABA clones, renamed copies, creative variants, and commercial offers are
 * accurately distinguished without relying on Meta template IDs or names.
 *
 * IMPORTANT: Fingerprints are detection signals ONLY — never a hard block by themselves
 * and never alter Meta's real approved template category.
 */

import { sha256Json } from "./whatsapp/template-snapshot";

export type TemplateFingerprintInput = {
  category?: string | null;
  language?: string | null;
  headerType?: string | null;
  headerText?: string | null;
  headerMediaUrl?: string | null;
  body?: string | null;
  footer?: string | null;
  buttons?: unknown;
  variables?: unknown;
  /** Optional explicit business promotion/offer identifier (e.g. "OFFER-DEC-OIL-10PCT"). */
  offerKey?: string | null;
};

type NormalizedButton = {
  type: string;
  text: string;
  url: string;
  phone: string;
};

function normWhitespace(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Normalizes template text for structural comparison while keeping placeholder positions
 * canonical (`{{1}}`, `{{2}}`, ...) and ignoring incidental whitespace/casing noise.
 */
function normTemplateText(raw: string | null | undefined): string {
  return normWhitespace(raw)
    .replace(/\{\{\s*(\d+)\s*\}\}/g, "{{$1}}")
    .toLowerCase();
}

function normalizeUrlForDefinition(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    // Keep origin + pathname + non-ephemeral query keys (drop UTM/signature noise)
    const kept = [...u.searchParams.entries()]
      .filter(([k]) => !/^(utm_|fbclid|gclid|sig|signature|token|exp|expires|x-amz-)/i.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    const qs = kept.length ? `?${kept.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${qs}`;
  } catch {
    return s.toLowerCase();
  }
}

function normalizeButtons(raw: unknown): NormalizedButton[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const obj = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    return {
      type: String(obj.type ?? "").trim().toUpperCase(),
      text: normTemplateText(typeof obj.text === "string" ? obj.text : ""),
      url: normalizeUrlForDefinition(typeof obj.url === "string" ? obj.url : ""),
      phone: String(obj.phone ?? obj.phone_number ?? "").replace(/\D/g, ""),
    };
  });
}

function normalizeVariablesShape(raw: unknown): Record<string, { source: string; staticValue: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: Record<string, { source: string; staticValue: string }> = {};
  for (const key of Object.keys(rec).sort()) {
    const val = rec[key];
    if (typeof val === "string") {
      out[key] = { source: val.trim().toLowerCase(), staticValue: "" };
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const o = val as Record<string, unknown>;
      const source = String(o.source ?? "").trim().toLowerCase();
      // Preserve static promotional values; ignore personalized customer fields (name/phone/first_name).
      const staticValue =
        source === "static" && typeof o.value === "string" ? normTemplateText(o.value) : "";
      out[key] = { source, staticValue };
    }
  }
  return out;
}

/**
 * Extracts a stable media identity without hashing ephemeral signed CDN query strings.
 * Prefers stable internal `/api/upload/<id>` storage keys or caller-supplied content digests.
 */
export function normalizeMediaIdentity(rawUrlOrDigest: string | null | undefined): string {
  const s = (rawUrlOrDigest ?? "").trim();
  if (!s) return "";
  if (/^sha256:[a-f0-9]{16,}$/i.test(s)) return s.toLowerCase();
  const uploadMatch = s.match(/\/api\/upload\/([a-zA-Z0-9._-]+)/);
  if (uploadMatch) return `upload:${uploadMatch[1]}`;
  try {
    const u = new URL(s);
    // Strip temporary CDN tokens/signatures so two signed URLs for the same object normalize identically
    return `url:${u.origin.toLowerCase()}${u.pathname}`;
  } catch {
    return s;
  }
}

/**
 * Level 1: `templateDefinitionHash`
 * Detects cloned or renamed templates across WABAs (ignores metaId, wabaId, name, whitespace, and personalization).
 */
export function computeTemplateDefinitionHash(tpl: TemplateFingerprintInput): string {
  const payload = {
    v: 1,
    category: (tpl.category ?? "MARKETING").trim().toUpperCase(),
    language: (tpl.language ?? "en").trim().toLowerCase(),
    headerType: (tpl.headerType ?? "NONE").trim().toUpperCase(),
    headerText: (tpl.headerType ?? "NONE").toUpperCase() === "TEXT" ? normTemplateText(tpl.headerText) : "",
    body: normTemplateText(tpl.body),
    footer: normTemplateText(tpl.footer),
    buttons: normalizeButtons(tpl.buttons),
  };
  return sha256Json(payload).slice(0, 32);
}

/**
 * Level 2: `renderedPayloadHash`
 * Identifies exact outbound content including resolved static/promotional parameters and stable media identity.
 */
export function computeRenderedPayloadHash(
  tpl: TemplateFingerprintInput,
  opts: { resolvedParams?: Record<string, string>; mediaDigest?: string | null } = {},
): string {
  const defHash = computeTemplateDefinitionHash(tpl);
  const mediaId =
    (tpl.headerType ?? "NONE").toUpperCase() === "IMAGE"
      ? normalizeMediaIdentity(opts.mediaDigest ?? tpl.headerMediaUrl)
      : "";
  const vars = normalizeVariablesShape(tpl.variables);
  const resolved: Record<string, string> = {};
  if (opts.resolvedParams) {
    for (const k of Object.keys(opts.resolvedParams).sort()) {
      resolved[k] = normWhitespace(opts.resolvedParams[k]);
    }
  }
  return sha256Json({
    v: 1,
    defHash,
    mediaId,
    vars,
    resolved,
  }).slice(0, 32);
}

/**
 * Extracts explicit commercial terms (discount %, rupee off, promo/coupon codes) from template text + static vars.
 * Returns normalized tokens so `"10% off OIL10"` and `"20% off OIL20"` are recognized as distinct commercial offers,
 * while differently worded creatives sharing `"OIL10"` + `"10%"` map to the same commercial offer identity.
 */
export function extractCommercialOfferTokens(tpl: TemplateFingerprintInput): {
  explicitOfferKey: string | null;
  couponCodes: string[];
  discounts: string[];
} {
  const explicit = tpl.offerKey?.trim() ? tpl.offerKey.trim().toUpperCase() : null;
  const vars = normalizeVariablesShape(tpl.variables);
  const staticVarText = Object.values(vars)
    .map((v) => v.staticValue)
    .filter(Boolean)
    .join(" ");
  const rawCombined = [tpl.headerText ?? "", tpl.body ?? "", tpl.footer ?? "", staticVarText].join(" ");

  const discounts = new Set<string>();
  const pctMatches = rawCombined.match(/\b\d{1,2}(?:\.\d+)?\s*%/g) ?? [];
  for (const m of pctMatches) discounts.add(m.replace(/\s+/g, "").toLowerCase());
  const rsMatches = rawCombined.match(/(?:₹|rs\.?\s*|inr\s*)\d[\d,]*(?:\.\d+)?/gi) ?? [];
  for (const m of rsMatches) discounts.add(m.replace(/[^0-9.]/g, "") ? `inr:${m.replace(/[^0-9.]/g, "")}` : "");
  const bogoMatches = rawCombined.match(/\b(?:buy\s+\d+\s+get\s+\d+|bogo|free\s+delivery|free\s+shipping)\b/gi) ?? [];
  for (const m of bogoMatches) discounts.add(m.replace(/\s+/g, "_").toLowerCase());

  const couponCodes = new Set<string>();
  // Match explicit code phrases: "code OIL10", "coupon: SAVE20", "promo FEST25"
  const codePhraseRegex = /\b(?:code|coupon|promo(?:\s+code)?|use)\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{2,19})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = codePhraseRegex.exec(rawCombined)) !== null) {
    const tok = m[1].toUpperCase();
    // Ignore ordinary English words like "THE", "OUR", "THIS", "YOUR", "FOR", "NOW"
    if (/^(THE|OUR|THIS|YOUR|FOR|NOW|APP|LINK|BELOW|HERE|OFFER|ORDER|TODAY)$/.test(tok)) continue;
    // Prefer tokens with at least one digit or length >= 4
    if (/\d/.test(tok) || tok.length >= 4) couponCodes.add(tok);
  }
  // Also include COPY_CODE button text if present
  if (Array.isArray(tpl.buttons)) {
    for (const b of tpl.buttons) {
      if (b && typeof b === "object" && (b as Record<string, unknown>).type === "COPY_CODE") {
        const txt = String((b as Record<string, unknown>).text ?? "").trim().toUpperCase();
        if (txt && txt !== "COPY CODE" && txt.length >= 3 && txt.length <= 20) couponCodes.add(txt);
      }
    }
  }

  return {
    explicitOfferKey: explicit,
    couponCodes: [...couponCodes].sort(),
    discounts: [...discounts].filter(Boolean).sort(),
  };
}

/**
 * Level 3: `offerFingerprint`
 * Captures business-level commercial offer identity across creative wording variants.
 */
export function computeOfferFingerprint(tpl: TemplateFingerprintInput): string {
  const { explicitOfferKey, couponCodes, discounts } = extractCommercialOfferTokens(tpl);
  if (explicitOfferKey) {
    return sha256Json({ v: 1, kind: "explicit", key: explicitOfferKey }).slice(0, 32);
  }
  if (couponCodes.length > 0 || discounts.length > 0) {
    return sha256Json({
      v: 1,
      kind: "commercial_terms",
      category: (tpl.category ?? "MARKETING").trim().toUpperCase(),
      couponCodes,
      discounts,
    }).slice(0, 32);
  }
  // Fallback: bind to normalized definition so non-coupon offers still track repetition reliably
  return sha256Json({
    v: 1,
    kind: "definition_fallback",
    defHash: computeTemplateDefinitionHash(tpl),
  }).slice(0, 32);
}

export type TemplateFingerprintBundle = {
  templateDefinitionHash: string;
  renderedPayloadHash: string;
  offerFingerprint: string;
};

export function computeTemplateFingerprints(
  tpl: TemplateFingerprintInput,
  opts?: { resolvedParams?: Record<string, string>; mediaDigest?: string | null },
): TemplateFingerprintBundle {
  return {
    templateDefinitionHash: computeTemplateDefinitionHash(tpl),
    renderedPayloadHash: computeRenderedPayloadHash(tpl, opts),
    offerFingerprint: computeOfferFingerprint(tpl),
  };
}

export type OfferRepetitionComparison = {
  sameDefinition: boolean;
  sameRenderedPayload: boolean;
  sameOffer: boolean;
  signal: "EXACT_REPEAT" | "SAME_OFFER_VARIANT" | "CREATIVE_SIMILAR_DIFF_OFFER" | "DISTINCT";
};

/**
 * Compares two templates across all three fingerprint levels so:
 * - Cloned/renamed template across WABAs -> EXACT_REPEAT
 * - Same commercial offer with different wording -> SAME_OFFER_VARIANT
 * - Same body/layout with different discount/coupon (e.g. OIL10 vs OIL20) -> CREATIVE_SIMILAR_DIFF_OFFER
 * - Unrelated offers -> DISTINCT
 */
export function compareTemplateOfferRepetition(
  a: TemplateFingerprintInput,
  b: TemplateFingerprintInput,
): OfferRepetitionComparison {
  const fa = computeTemplateFingerprints(a);
  const fb = computeTemplateFingerprints(b);
  const sameDefinition = fa.templateDefinitionHash === fb.templateDefinitionHash;
  const sameRenderedPayload = fa.renderedPayloadHash === fb.renderedPayloadHash;
  const sameOffer = fa.offerFingerprint === fb.offerFingerprint;

  if (sameDefinition && sameOffer) {
    return { sameDefinition, sameRenderedPayload, sameOffer, signal: "EXACT_REPEAT" };
  }
  if (sameOffer && !sameDefinition) {
    return { sameDefinition, sameRenderedPayload, sameOffer, signal: "SAME_OFFER_VARIANT" };
  }
  if (sameDefinition && !sameOffer) {
    return { sameDefinition, sameRenderedPayload, sameOffer, signal: "CREATIVE_SIMILAR_DIFF_OFFER" };
  }
  // Check structural body skeleton similarity when discounts differ (e.g. "Get 10% off OIL10" vs "Get 20% off OIL20")
  const skeleton = (s: string | null | undefined) =>
    normTemplateText(s)
      .replace(/\b\d+(?:\.\d+)?\s*%/g, "<pct>")
      .replace(/(?:₹|rs\.?\s*|inr\s*)\d[\d,]*/gi, "<amt>")
      .replace(/\b[a-z]+\d+[a-z0-9]*\b/gi, "<code>");
  if (skeleton(a.body) && skeleton(a.body) === skeleton(b.body) && !sameOffer) {
    return { sameDefinition, sameRenderedPayload, sameOffer, signal: "CREATIVE_SIMILAR_DIFF_OFFER" };
  }
  return { sameDefinition, sameRenderedPayload, sameOffer, signal: "DISTINCT" };
}

/**
 * Strict Cross-WABA Template Parity check (Gap 5):
 * Matches language, category, headerType, headerText, body, footer, buttons, variable structure,
 * and media requirement — NEVER matches by template name alone!
 */
export function areTemplatesStrictParityMatch(
  source: TemplateFingerprintInput,
  target: TemplateFingerprintInput,
): boolean {
  if (computeTemplateDefinitionHash(source) !== computeTemplateDefinitionHash(target)) {
    return false;
  }
  // Also require identical variable source mapping (e.g. {{1}} -> first_name vs static)
  const va = normalizeVariablesShape(source.variables);
  const vb = normalizeVariablesShape(target.variables);
  if (sha256Json(va) !== sha256Json(vb)) return false;

  // If IMAGE header, target must also satisfy media requirement (or both rely on default image)
  if ((source.headerType ?? "NONE").toUpperCase() === "IMAGE") {
    const srcHasMedia = Boolean(source.headerMediaUrl?.trim());
    const tgtHasMedia = Boolean(target.headerMediaUrl?.trim());
    if (srcHasMedia && !tgtHasMedia) return false;
  }
  return true;
}
