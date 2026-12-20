/**
 * Shared pure registry, input validation, atomic Customer.extra merge logic,
 * handoff context contract, and outbound CTA URL validator (Zero DB deps).
 */

import type { CustomField } from "../custom-fields";
import { CALLING_CODE_BY_COUNTRY } from "./i18n-flow";

export type CapturableFieldType =
  | "TEXT"
  | "PHONE"
  | "EMAIL"
  | "NUMBER"
  | "DATE"
  | "DATETIME"
  | "PINCODE"
  | "POSTAL_CODE"
  | "SELECT"
  | "MULTI_SELECT"
  | "BOOLEAN";
export type OverwritePolicy = "FILL_IF_EMPTY" | "REQUIRE_CONFIRMATION" | "ALWAYS_REPLACE";

export interface CapturableField {
  key: string;
  label: string;
  type: CapturableFieldType;
  overwritePolicy: OverwritePolicy;
  maxLength: number;
}

export const RESERVED_CUSTOMER_KEYS = new Set([
  "id",
  "clientid",
  "phone",
  "phonenumber",
  "optedout",
  "optinsource",
  "optinat",
  "unreachable",
  "personid",
  "deletedat",
  "tags",
  "automation",
]);

export const AUTOMATION_BUILTIN_FIELDS: Record<string, CapturableField> = {
  customer_city: {
    key: "customer_city",
    label: "City / Area",
    type: "TEXT",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 100,
  },
  delivery_pincode: {
    key: "delivery_pincode",
    label: "Delivery Pincode",
    type: "PINCODE",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 10,
  },
  delivery_postal_code: {
    key: "delivery_postal_code",
    label: "Delivery Postal / ZIP Code",
    type: "POSTAL_CODE",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 16,
  },
  delivery_location: {
    key: "delivery_location",
    label: "Delivery GPS Location",
    type: "TEXT",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 300,
  },
  contact_email: {
    key: "contact_email",
    label: "Email",
    type: "EMAIL",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 120,
  },
  contact_phone_pending: {
    key: "contact_phone_pending",
    label: "Alternate Contact Phone",
    type: "PHONE",
    overwritePolicy: "REQUIRE_CONFIRMATION",
    maxLength: 20,
  },
  preferred_date: {
    key: "preferred_date",
    label: "Preferred Date",
    type: "DATE",
    overwritePolicy: "ALWAYS_REPLACE",
    maxLength: 20,
  },
  quantity: {
    key: "quantity",
    label: "Requested Quantity",
    type: "NUMBER",
    overwritePolicy: "ALWAYS_REPLACE",
    maxLength: 20,
  },
  inquiry_note: {
    key: "inquiry_note",
    label: "Inquiry Details",
    type: "TEXT",
    overwritePolicy: "ALWAYS_REPLACE",
    maxLength: 300,
  },
};

export type HandoffReasonCode =
  | "CUSTOMER_REQUESTED_AGENT"
  | "DOCUMENT_COLLECTION_COMPLETE"
  | "RETRY_LIMIT_REACHED"
  | "UNSUPPORTED_INPUT"
  | "BOT_LOOP_DETECTED"
  | "LOW_CONFIDENCE"
  | "FLOW_PAUSED"
  | "STAFF_TAKEOVER";

export interface BotHandoffContext {
  flowId: string;
  flowVersion: number;
  flowName: string;
  lastNodeId: string;
  reason: HandoffReasonCode;
  summaryText: string;
  collectedFields: Record<string, { label: string; value: string; type: CapturableFieldType }>;
  attachmentCount: number;
  handedOffAt: string;
  handedOffBy: "BOT" | "STAFF";
  resumable: boolean;
}

export function extractHandoffContext(rawFlowState: unknown): BotHandoffContext | null {
  if (!rawFlowState || typeof rawFlowState !== "object" || Array.isArray(rawFlowState)) return null;
  const ctx = (rawFlowState as Record<string, unknown>).handoffContext;
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  const r = ctx as Record<string, unknown>;
  if (typeof r.flowId !== "string" || typeof r.lastNodeId !== "string" || typeof r.handedOffAt !== "string") {
    return null;
  }
  const fields: Record<string, { label: string; value: string; type: CapturableFieldType }> = {};
  if (r.collectedFields && typeof r.collectedFields === "object" && !Array.isArray(r.collectedFields)) {
    for (const [k, v] of Object.entries(r.collectedFields as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const entry = v as Record<string, unknown>;
        if (typeof entry.value === "string") {
          fields[k] = {
            label: typeof entry.label === "string" ? entry.label : k,
            value: entry.value,
            type: (entry.type as CapturableFieldType) || "TEXT",
          };
        }
      }
    }
  }
  return {
    flowId: r.flowId,
    flowVersion: Number(r.flowVersion) || 1,
    flowName: typeof r.flowName === "string" ? r.flowName : "Chatbot Flow",
    lastNodeId: r.lastNodeId,
    reason: (typeof r.reason === "string" ? r.reason : "STAFF_TAKEOVER") as HandoffReasonCode,
    summaryText: typeof r.summaryText === "string" ? r.summaryText : "",
    collectedFields: fields,
    attachmentCount: Math.max(0, Number(r.attachmentCount) || 0),
    handedOffAt: r.handedOffAt,
    handedOffBy: r.handedOffBy === "STAFF" ? "STAFF" : "BOT",
    resumable: Boolean(r.resumable),
  };
}

/** Resolves an allowlisted field schema from builtin fields + tenant's defined customFields. */
export function resolveCapturableField(
  rawKey: string | null | undefined,
  tenantCustomFields: CustomField[] = [],
  overrideType?: CapturableFieldType,
  overridePolicy?: OverwritePolicy,
): CapturableField | null {
  const key = (rawKey ?? "").trim();
  if (!key || !/^[a-z0-9_]{1,40}$/.test(key) || RESERVED_CUSTOMER_KEYS.has(key.toLowerCase())) {
    return null;
  }
  const builtin = AUTOMATION_BUILTIN_FIELDS[key];
  if (builtin) {
    return {
      ...builtin,
      type: overrideType ?? builtin.type,
      overwritePolicy: overridePolicy ?? builtin.overwritePolicy,
    };
  }
  const custom = tenantCustomFields.find((f) => f.key === key && f.on === "customer");
  if (!custom) return null;
  const mappedType: CapturableFieldType =
    overrideType ??
    (custom.type === "number"
      ? "NUMBER"
      : custom.type === "date"
        ? "DATE"
        : custom.type === "select"
          ? "SELECT"
          : "TEXT");
  return {
    key: custom.key,
    label: custom.label,
    type: mappedType,
    overwritePolicy: overridePolicy ?? "REQUIRE_CONFIRMATION",
    maxLength: 200,
  };
}

const POSTAL_RULES_BY_COUNTRY: Record<string, { re: RegExp; hint: string; upper?: boolean }> = {
  IN: { re: /^[1-9]\d{5}$/, hint: "Please send a valid 6-digit Indian pincode (for example: 600040)." },
  US: { re: /^\d{5}(?:-\d{4})?$/, hint: "Please send a valid US ZIP code (for example: 10001)." },
  GB: { re: /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i, hint: "Please send a valid UK postcode (for example: SW1A 1AA).", upper: true },
  CA: { re: /^[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i, hint: "Please send a valid Canadian postal code (for example: M5V 2T6).", upper: true },
  SG: { re: /^\d{6}$/, hint: "Please send a valid 6-digit Singapore postal code." },
  DE: { re: /^\d{5}$/, hint: "Please send a valid 5-digit German postal code." },
  MY: { re: /^\d{5}$/, hint: "Please send a valid 5-digit Malaysian postcode." },
  BR: { re: /^\d{5}-?\d{3}$/, hint: "Please send a valid Brazilian CEP postal code (for example: 01001-000)." },
  AU: { re: /^\d{4}$/, hint: "Please send a valid 4-digit Australian postcode." },
};

/** Deterministic global validation & canonical formatting for conversational customer input. */
export function validateCapturedFieldValue(
  type: CapturableFieldType,
  raw: string,
  maxLenOrOpts: number | { maxLength?: number; countryCode?: string; options?: string[] } = 300,
): { ok: true; normalized: string } | { ok: false; hint: string } {
  const opts = typeof maxLenOrOpts === "number" ? { maxLength: maxLenOrOpts } : maxLenOrOpts;
  const maxLength = opts.maxLength ?? 300;
  const countryCode = (opts.countryCode ?? "IN").toUpperCase();
  const trimmed = raw.trim().slice(0, maxLength);
  if (!trimmed) return { ok: false, hint: "Please share a valid reply." };

  switch (type) {
    case "EMAIL": {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
        return { ok: false, hint: "Please share a valid email address (for example: name@example.com)." };
      }
      return { ok: true, normalized: trimmed.toLowerCase() };
    }
    case "PINCODE": {
      const compact = trimmed.replace(/\s+/g, "");
      if (!/^[1-9]\d{5}$/.test(compact)) {
        return { ok: false, hint: POSTAL_RULES_BY_COUNTRY.IN.hint };
      }
      return { ok: true, normalized: compact };
    }
    case "POSTAL_CODE": {
      const rule = POSTAL_RULES_BY_COUNTRY[countryCode];
      if (rule) {
        const cleaned = rule.upper ? trimmed.toUpperCase() : trimmed.replace(/\s+/g, "");
        if (!rule.re.test(rule.upper ? trimmed : cleaned)) {
          return { ok: false, hint: rule.hint };
        }
        return { ok: true, normalized: rule.upper ? cleaned.replace(/\s+/g, " ") : cleaned };
      }
      if (!/^[A-Za-z0-9 -]{3,12}$/.test(trimmed)) {
        return { ok: false, hint: "Please send a valid postal/ZIP code (3-12 letters or digits)." };
      }
      return { ok: true, normalized: trimmed.toUpperCase() };
    }
    case "PHONE": {
      const hasPlus = trimmed.startsWith("+");
      const digits = trimmed.replace(/\D/g, "");
      if (digits.length < 7 || digits.length > 15) {
        return { ok: false, hint: "Please send a valid phone number with country code or local digits." };
      }
      if (hasPlus || digits.length > 10) {
        return { ok: true, normalized: digits };
      }
      const calling = CALLING_CODE_BY_COUNTRY[countryCode] ?? "91";
      return { ok: true, normalized: `${calling}${digits}` };
    }
    case "NUMBER": {
      const clean = trimmed.replace(/,/g, "");
      if (!/^-?\d+(\.\d+)?$/.test(clean)) {
        return { ok: false, hint: "Please reply with numbers only (for example: 2)." };
      }
      return { ok: true, normalized: clean };
    }
    case "BOOLEAN": {
      if (/^(yes|y|true|1|ok|sure|ஆம்|சரி|si|sí|sim|oui|ja)$/i.test(trimmed)) return { ok: true, normalized: "true" };
      if (/^(no|n|false|0|nope|இல்லை|வேண்டாம்|nao|não|non|nein)$/i.test(trimmed)) return { ok: true, normalized: "false" };
      return { ok: false, hint: "Please reply Yes or No." };
    }
    case "SELECT": {
      if (opts.options && opts.options.length > 0) {
        const hit = opts.options.find((o) => o.toLowerCase() === trimmed.toLowerCase());
        if (!hit) return { ok: false, hint: `Please choose one of: ${opts.options.join(", ")}.` };
        return { ok: true, normalized: hit };
      }
      return { ok: true, normalized: trimmed };
    }
    case "MULTI_SELECT": {
      const parts = trimmed.split(/[,;/]+/).map((p) => p.trim()).filter(Boolean);
      if (!parts.length) return { ok: false, hint: "Please enter at least one option." };
      return { ok: true, normalized: parts.join(", ") };
    }
    case "DATETIME":
    case "DATE": {
      if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?$/.test(trimmed)) return { ok: true, normalized: trimmed };
      const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}:\d{2}))?$/.exec(trimmed);
      if (dmy) {
        const [, dd, mm, yyyy, hhmm] = dmy;
        const iso = `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
        const parsed = new Date(`${iso}T00:00:00Z`);
        if (!isNaN(parsed.getTime())) return { ok: true, normalized: hhmm ? `${iso} ${hhmm}` : iso };
      }
      return { ok: false, hint: "Please enter a valid date (DD/MM/YYYY or YYYY-MM-DD)." };
    }
    case "TEXT":
    default:
      return { ok: true, normalized: trimmed };
  }
}

export type CapturedFieldInput = {
  key: string;
  label: string;
  type: CapturableFieldType;
  value: string;
  overwritePolicy: OverwritePolicy;
  nodeId: string;
};

/**
 * Atomic non-destructive merge of captured fields into Customer.extra.
 * Never touches Customer.phone or unrelated keys on Customer.extra.
 */
export function mergeCustomerExtraAutomation(opts: {
  currentExtra: unknown;
  captures: CapturedFieldInput[];
  tenantCustomFields: CustomField[];
  flowId: string;
  flowVersion: number;
  now?: Date;
}): Record<string, unknown> {
  const base: Record<string, unknown> =
    opts.currentExtra && typeof opts.currentExtra === "object" && !Array.isArray(opts.currentExtra)
      ? { ...(opts.currentExtra as Record<string, unknown>) }
      : {};
  const existingAuto =
    base.automation && typeof base.automation === "object" && !Array.isArray(base.automation)
      ? { ...(base.automation as Record<string, unknown>) }
      : {};
  const customKeySet = new Set(opts.tenantCustomFields.filter((f) => f.on === "customer").map((f) => f.key));
  const capturedAt = (opts.now ?? new Date()).toISOString();

  for (const cap of opts.captures) {
    if (!cap.key || RESERVED_CUSTOMER_KEYS.has(cap.key.toLowerCase())) continue;
    const prevEntry =
      existingAuto[cap.key] && typeof existingAuto[cap.key] === "object" && !Array.isArray(existingAuto[cap.key])
        ? ({ ...(existingAuto[cap.key] as Record<string, unknown>) } as Record<string, unknown>)
        : null;
    const prevScalar = typeof base[cap.key] === "string" || typeof base[cap.key] === "number" ? String(base[cap.key]) : null;
    const currentConfirmed = prevEntry && typeof prevEntry.value === "string" ? prevEntry.value : prevScalar;
    const hasExisting = Boolean(currentConfirmed && currentConfirmed.trim());

    const source = {
      flowId: opts.flowId,
      flowVersion: opts.flowVersion,
      nodeId: cap.nodeId,
      capturedAt,
    };

    if (!hasExisting || cap.overwritePolicy === "ALWAYS_REPLACE") {
      existingAuto[cap.key] = {
        label: cap.label,
        type: cap.type,
        value: cap.value,
        verified: false,
        source,
      };
      if (customKeySet.has(cap.key) && cap.key !== "contact_phone_pending") {
        base[cap.key] = cap.value;
      }
    } else if (currentConfirmed !== cap.value) {
      // FILL_IF_EMPTY or REQUIRE_CONFIRMATION: keep existing value intact & surface pending update for staff
      existingAuto[cap.key] = {
        ...(prevEntry ?? { label: cap.label, type: cap.type, value: currentConfirmed }),
        pendingValue: cap.value,
        pendingSource: source,
      };
    }
  }

  base.automation = existingAuto;
  return base;
}

export type AutomatedFieldSource = {
  flowId?: string;
  flowVersion?: number;
  nodeId?: string;
  capturedAt?: string;
};

export type AutomatedFieldRecord = {
  key: string;
  label: string;
  type: CapturableFieldType;
  value: string;
  verified: boolean;
  pendingValue?: string;
  source?: AutomatedFieldSource;
  pendingSource?: AutomatedFieldSource;
};

function readSourceObj(raw: unknown): AutomatedFieldSource | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  return {
    ...(typeof r.flowId === "string" ? { flowId: r.flowId } : {}),
    ...(typeof r.flowVersion === "number" ? { flowVersion: r.flowVersion } : {}),
    ...(typeof r.nodeId === "string" ? { nodeId: r.nodeId } : {}),
    ...(typeof r.capturedAt === "string" ? { capturedAt: r.capturedAt } : {}),
  };
}

/** Extracts confirmed & pending chatbot-captured fields cleanly from Customer.extra.automation. */
export function extractAutomationFields(rawExtra: unknown): AutomatedFieldRecord[] {
  if (!rawExtra || typeof rawExtra !== "object" || Array.isArray(rawExtra)) return [];
  const auto = (rawExtra as Record<string, unknown>).automation;
  if (!auto || typeof auto !== "object" || Array.isArray(auto)) return [];
  const out: AutomatedFieldRecord[] = [];
  for (const [key, entry] of Object.entries(auto as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const value = typeof e.value === "string" ? e.value : typeof e.value === "number" ? String(e.value) : "";
    const pendingValue =
      typeof e.pendingValue === "string" ? e.pendingValue : typeof e.pendingValue === "number" ? String(e.pendingValue) : undefined;
    if (!value && !pendingValue) continue;
    out.push({
      key,
      label: typeof e.label === "string" && e.label.trim() ? e.label.trim() : AUTOMATION_BUILTIN_FIELDS[key]?.label ?? key,
      type: ((typeof e.type === "string" ? e.type : AUTOMATION_BUILTIN_FIELDS[key]?.type) || "TEXT") as CapturableFieldType,
      value,
      verified: Boolean(e.verified),
      ...(pendingValue ? { pendingValue } : {}),
      ...(e.source ? { source: readSourceObj(e.source) } : {}),
      ...(e.pendingSource ? { pendingSource: readSourceObj(e.pendingSource) } : {}),
    });
  }
  return out;
}

/**
 * Pure non-destructive flat custom-field merger preserving `automation` and any other nested system namespaces.
 * Prevents flat CRM forms or CSV imports from wiping chatbot-captured values or pending conflicts.
 */
export function mergeFlatCustomFieldsPreservingReserved(opts: {
  currentExtra: unknown;
  definedFieldKeys: readonly string[];
  flatPatch: Record<string, string>;
  removeUnsetDefinedKeys?: boolean;
}): Record<string, unknown> {
  const base: Record<string, unknown> =
    opts.currentExtra && typeof opts.currentExtra === "object" && !Array.isArray(opts.currentExtra)
      ? { ...(opts.currentExtra as Record<string, unknown>) }
      : {};
  const definedSet = new Set(opts.definedFieldKeys);
  const next: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(base)) {
    if (RESERVED_CUSTOMER_KEYS.has(k.toLowerCase())) {
      next[k] = v;
      continue;
    }
    if (v && typeof v === "object") {
      next[k] = v;
      continue;
    }
    if (opts.removeUnsetDefinedKeys !== false && definedSet.has(k)) {
      continue;
    }
    next[k] = v;
  }

  for (const [k, v] of Object.entries(opts.flatPatch)) {
    if (!k || RESERVED_CUSTOMER_KEYS.has(k.toLowerCase())) continue;
    if (definedSet.size > 0 && !definedSet.has(k)) continue;
    if (typeof v === "string" && v.trim()) next[k] = v.trim();
  }

  return next;
}

/**
 * Applies staff resolution (`CONFIRM_PENDING`, `KEEP_EXISTING`, `DISMISS_PENDING`, `MARK_VERIFIED`)
 * with compare-and-swap guards against stale UI conflict banners.
 */
export function applyAutomationConflictDecision(opts: {
  currentExtra: unknown;
  tenantCustomFields: CustomField[];
  fieldKey: string;
  decision: "CONFIRM_PENDING" | "KEEP_EXISTING" | "DISMISS_PENDING" | "MARK_VERIFIED";
  expectedPendingValue?: string | null;
  expectedValue?: string | null;
  now?: Date;
}):
  | { ok: true; nextExtra: Record<string, unknown>; status: "APPLIED" | "IDEMPOTENT" }
  | { ok: false; reason: "NOT_FOUND" | "STALE_CONFLICT" } {
  const base: Record<string, unknown> =
    opts.currentExtra && typeof opts.currentExtra === "object" && !Array.isArray(opts.currentExtra)
      ? { ...(opts.currentExtra as Record<string, unknown>) }
      : {};
  const auto =
    base.automation && typeof base.automation === "object" && !Array.isArray(base.automation)
      ? { ...(base.automation as Record<string, unknown>) }
      : {};
  const rawEntry = auto[opts.fieldKey];
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return opts.decision === "DISMISS_PENDING"
      ? { ok: true, nextExtra: base, status: "IDEMPOTENT" }
      : { ok: false, reason: "NOT_FOUND" };
  }

  const entry = { ...(rawEntry as Record<string, unknown>) };
  const curVal = typeof entry.value === "string" ? entry.value : "";
  const curPending = typeof entry.pendingValue === "string" ? entry.pendingValue : null;

  if (opts.expectedValue !== undefined && opts.expectedValue !== null && opts.expectedValue !== curVal) {
    return { ok: false, reason: "STALE_CONFLICT" };
  }
  if (
    opts.decision === "CONFIRM_PENDING" &&
    opts.expectedPendingValue !== undefined &&
    opts.expectedPendingValue !== null &&
    curPending !== opts.expectedPendingValue
  ) {
    return curVal === opts.expectedPendingValue && !curPending
      ? { ok: true, nextExtra: base, status: "IDEMPOTENT" }
      : { ok: false, reason: "STALE_CONFLICT" };
  }

  const stampedAt = (opts.now ?? new Date()).toISOString();
  const isCustomField = opts.tenantCustomFields.some((f) => f.key === opts.fieldKey && f.on === "customer");

  if (opts.decision === "CONFIRM_PENDING") {
    if (!curPending) return { ok: true, nextExtra: base, status: "IDEMPOTENT" };
    entry.value = curPending;
    entry.verified = true;
    entry.confirmedAt = stampedAt;
    if (entry.pendingSource) entry.source = entry.pendingSource;
    delete entry.pendingValue;
    delete entry.pendingSource;
    auto[opts.fieldKey] = entry;
    if (isCustomField && opts.fieldKey !== "contact_phone_pending") {
      base[opts.fieldKey] = curPending;
    }
  } else if (opts.decision === "KEEP_EXISTING" || opts.decision === "DISMISS_PENDING") {
    if (!curPending) return { ok: true, nextExtra: base, status: "IDEMPOTENT" };
    if (opts.decision === "KEEP_EXISTING") entry.verified = true;
    delete entry.pendingValue;
    delete entry.pendingSource;
    auto[opts.fieldKey] = entry;
  } else if (opts.decision === "MARK_VERIFIED") {
    entry.verified = true;
    entry.confirmedAt = stampedAt;
    auto[opts.fieldKey] = entry;
    if (isCustomField && opts.fieldKey !== "contact_phone_pending" && curVal) {
      base[opts.fieldKey] = curVal;
    }
  }

  base.automation = auto;
  return { ok: true, nextExtra: base, status: "APPLIED" };
}

export const CTA_DOMAIN_PREFIX = "cta_domain:";
const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Normalizes and validates an approved hostname (never an IP literal, port, or path). */
export function normalizeAllowedDomain(raw: string | null | undefined): string | null {
  const input = (raw ?? "").trim().toLowerCase();
  if (!input) return null;
  let host = input;
  try {
    if (input.includes("://")) host = new URL(input).hostname.toLowerCase();
    else if (input.includes("/")) host = new URL(`https://${input}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return null;
  return DOMAIN_RE.test(host) ? host : null;
}

/** Builds tenant's allowlisted CTA domains from website + stored approved domains + thabaal.in. */
export function extractClientAllowedDomains(client: {
  website?: string | null;
  enabledBlueprints?: string[] | null;
}): string[] {
  const domains = new Set<string>(["thabaal.in"]);
  const siteHost = normalizeAllowedDomain(client.website);
  if (siteHost) domains.add(siteHost);
  for (const item of client.enabledBlueprints ?? []) {
    if (typeof item === "string" && item.startsWith(CTA_DOMAIN_PREFIX)) {
      const dom = normalizeAllowedDomain(item.slice(CTA_DOMAIN_PREFIX.length));
      if (dom) domains.add(dom);
    }
  }
  return [...domains];
}

/**
 * Enforces strict phishing & internal-redirect rules on outbound CTA URL buttons without performing SSRF fetches.
 */
export function validateAutomationCtaUrl(
  rawUrl: string,
  allowedDomains?: readonly string[],
): { ok: true; normalized: string } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Enter a valid https:// destination URL." };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: "Only secure https:// links are allowed on CTA buttons." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Embedded URL credentials are not allowed." };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, error: "Non-standard ports are prohibited in CTA URLs." };
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.startsWith("[") ||
    host.includes(":")
  ) {
    return { ok: false, error: "Local-network or IP-address URLs are not allowed." };
  }
  if (allowedDomains && allowedDomains.length > 0) {
    const matched = allowedDomains.some((dom) => {
      const norm = dom.toLowerCase().replace(/^www\./, "");
      return host === norm || host.endsWith(`.${norm}`);
    });
    if (!matched) {
      return { ok: false, error: `Domain "${host}" is not on this workspace's approved CTA allowlist.` };
    }
  }
  return { ok: true, normalized: url.toString() };
}
