import { APP_ORIGIN, currentAppUrl } from "../app-host";
import {
  sha256Json,
  type JsonValue,
  type PreparedTemplateSnapshot,
  type TemplateRenderSnapshotV1,
} from "./template-snapshot";

export type HistoricalBodyMatch =
  | {
      matched: true;
      method: "EXACT_BODY";
      bodyText: string;
      footerText?: string;
      parameters: Array<{ index: number; type: "text"; resolvedValue: string }>;
    }
  | {
      matched: true;
      method: "BODY_WITH_APPENDED_FOOTER";
      bodyText: string;
      footerText: string;
      parameters: Array<{ index: number; type: "text"; resolvedValue: string }>;
    }
  | {
      matched: false;
      method: "BODY_MISMATCH";
    };

export type HistoricalTemplateInput = {
  id: string;
  clientId: string;
  metaId: string | null;
  name: string;
  language: string;
  category: string;
  headerType: string;
  headerText: string | null;
  headerMediaUrl: string | null;
  body: string;
  footer: string | null;
  buttons: unknown;
  updatedAt: Date;
};

export type HistoricalMessageInput = {
  id: string;
  customerClientId: string;
  templateId: string | null;
  templateName: string;
  body: string | null;
  sentAt: Date | null;
  status: string;
  hasExistingSnapshot: boolean;
  wabaId?: string | null;
  phoneNumberId?: string | null;
};

export type BackfillRejectionReason =
  | "ALREADY_SNAPSHOTTED"
  | "MISSING_TEMPLATE"
  | "TENANT_MISMATCH"
  | "MISSING_SENT_AT"
  | "MISSING_MESSAGE_BODY"
  | "TEMPLATE_UPDATED_AT_OR_AFTER_SEND"
  | "BODY_MISMATCH";

export type BackfillCandidateResult =
  | {
      eligible: true;
      matchMethod: "EXACT_BODY" | "BODY_WITH_APPENDED_FOOTER";
      mediaDisposition: "AVAILABLE" | "MISSING_AT_BACKFILL" | "NONE";
      prepared: PreparedTemplateSnapshot;
      definitionSha256: string;
      requestSha256: string;
      renderSha256: string;
    }
  | {
      eligible: false;
      reason: BackfillRejectionReason;
    };

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
const ADJACENT_PLACEHOLDER_RE = /\}\}\s*\{\{/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes a legacy media URL to the canonical HTTPS Thabaal origin,
 * matching runtime `absoluteUrl()` without requiring server-only imports.
 */
export function normalizeLegacyMediaUrl(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return currentAppUrl(trimmed);
  return trimmed.startsWith("/") ? `${APP_ORIGIN}${trimmed}` : null;
}

/**
 * Extracts `/api/upload/<id>` filename or public asset filename for existence checks.
 */
export function classifyMediaAssetTarget(rawUrl: string | null | undefined):
  | { kind: "PORTAL_UPLOAD"; assetId: string; canonicalUrl: string }
  | { kind: "PUBLIC_STATIC"; relativePath: string; canonicalUrl: string }
  | { kind: "EXTERNAL"; canonicalUrl: string }
  | null {
  const canonicalUrl = normalizeLegacyMediaUrl(rawUrl);
  if (!canonicalUrl) return null;
  try {
    const parsed = new URL(canonicalUrl);
    if (parsed.pathname.startsWith("/api/upload/")) {
      const assetId = decodeURIComponent(parsed.pathname.slice("/api/upload/".length)).split("/")[0];
      if (!assetId) return null;
      return { kind: "PORTAL_UPLOAD", assetId, canonicalUrl };
    }
    if (canonicalUrl.startsWith(`${APP_ORIGIN}/`)) {
      return {
        kind: "PUBLIC_STATIC",
        relativePath: decodeURIComponent(parsed.pathname.replace(/^\/+/, "")),
        canonicalUrl,
      };
    }
    return { kind: "EXTERNAL", canonicalUrl };
  } catch {
    return null;
  }
}

/**
 * Strict, anchored full-string matcher validating that `messageBody` is a valid instantiation
 * of `templateBody` with all literal surrounding segments intact and identical repeated tokens consistent.
 */
export function matchesHistoricalTemplateBody(
  templateBody: string,
  messageBody: string,
): { matched: boolean; parameters: Array<{ index: number; type: "text"; resolvedValue: string }> } {
  if (!templateBody || messageBody === "") {
    return { matched: false, parameters: [] };
  }
  if (ADJACENT_PLACEHOLDER_RE.test(templateBody)) {
    return { matched: false, parameters: [] };
  }

  PLACEHOLDER_RE.lastIndex = 0;
  const tokens: Array<{ key: string; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = PLACEHOLDER_RE.exec(templateBody)) !== null) {
    tokens.push({ key: m[1], start: m.index, end: m.index + m[0].length });
  }

  if (tokens.length === 0) {
    return {
      matched: messageBody === templateBody,
      parameters: [],
    };
  }

  let pattern = "^";
  let cursor = 0;
  for (const tok of tokens) {
    pattern += escapeRegExp(templateBody.slice(cursor, tok.start));
    pattern += "([\\s\\S]+?)";
    cursor = tok.end;
  }
  pattern += escapeRegExp(templateBody.slice(cursor)) + "$";

  const regex = new RegExp(pattern);
  const exec = regex.exec(messageBody);
  if (!exec) {
    return { matched: false, parameters: [] };
  }

  const seenByKey = new Map<string, string>();
  const parameters: Array<{ index: number; type: "text"; resolvedValue: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const val = exec[i + 1];
    if (val === undefined || val.length === 0) {
      return { matched: false, parameters: [] };
    }
    const key = tokens[i].key;
    const prev = seenByKey.get(key);
    if (prev !== undefined && prev !== val) {
      return { matched: false, parameters: [] };
    }
    seenByKey.set(key, val);
    const numericIndex = /^\d+$/.test(key) ? Number(key) : i + 1;
    parameters.push({ index: numericIndex, type: "text", resolvedValue: val });
  }

  return { matched: true, parameters };
}

/**
 * Matches a historical Message.body against a Template.body, strictly handling the legacy
 * convention where non-empty Template.footer was appended with exact terminal `\n\n${footer}`.
 */
export function resolveHistoricalTemplateBody(
  templateBody: string,
  messageBody: string,
  templateFooter?: string | null,
): HistoricalBodyMatch {
  const trimmedMatch = matchesHistoricalTemplateBody(templateBody, messageBody);
  if (trimmedMatch.matched) {
    return {
      matched: true,
      method: "EXACT_BODY",
      bodyText: messageBody,
      footerText: templateFooter || undefined,
      parameters: trimmedMatch.parameters,
    };
  }

  if (templateFooter) {
    const exactSuffix = `\n\n${templateFooter}`;
    if (messageBody.endsWith(exactSuffix)) {
      const bodyWithoutFooter = messageBody.slice(0, -exactSuffix.length);
      const strippedMatch = matchesHistoricalTemplateBody(templateBody, bodyWithoutFooter);
      if (strippedMatch.matched) {
        return {
          matched: true,
          method: "BODY_WITH_APPENDED_FOOTER",
          bodyText: bodyWithoutFooter,
          footerText: templateFooter,
          parameters: strippedMatch.parameters,
        };
      }
    }
  }

  return {
    matched: false,
    method: "BODY_MISMATCH",
  };
}

function normalizeButtonsSnapshot(
  rawButtons: unknown,
  isAuth: boolean,
): TemplateRenderSnapshotV1["buttons"] {
  if (isAuth || !Array.isArray(rawButtons)) return [];
  return rawButtons
    .filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null)
    .map((b, index) => {
      const type = String(b.type || "QUICK_REPLY").toUpperCase();
      const label = typeof b.text === "string" && b.text.trim() ? b.text.trim() : type;
      let resolvedUrl = typeof b.url === "string" ? b.url.trim() : undefined;
      if (type === "URL" && resolvedUrl && PLACEHOLDER_RE.test(resolvedUrl)) {
        const example = typeof b.urlExample === "string" ? b.urlExample.trim() : "";
        resolvedUrl = example ? resolvedUrl.replace(/\{\{\s*1\s*\}\}/g, example) : undefined;
      }
      PLACEHOLDER_RE.lastIndex = 0;
      const phoneRaw =
        typeof b.phone === "string"
          ? b.phone.trim()
          : typeof b.phone_number === "string"
            ? b.phone_number.trim()
            : undefined;
      return {
        index,
        type,
        label,
        ...(resolvedUrl ? { resolvedUrl } : {}),
        ...(phoneRaw ? { phoneNumber: phoneRaw } : {}),
      };
    });
}

/**
 * Classifies one historical template Message and, if all strict provenance invariants pass,
 * builds a deterministic `PreparedTemplateSnapshot` without mutating Message or Template.
 */
export function classifyBackfillCandidate(opts: {
  message: HistoricalMessageInput;
  template: HistoricalTemplateInput | null;
  mediaAvailable: boolean;
}): BackfillCandidateResult {
  const { message, template, mediaAvailable } = opts;

  if (message.hasExistingSnapshot) {
    return { eligible: false, reason: "ALREADY_SNAPSHOTTED" };
  }
  if (!template || message.templateId !== template.id) {
    return { eligible: false, reason: "MISSING_TEMPLATE" };
  }
  if (message.customerClientId !== template.clientId) {
    return { eligible: false, reason: "TENANT_MISMATCH" };
  }
  if (!message.sentAt) {
    return { eligible: false, reason: "MISSING_SENT_AT" };
  }
  if (message.body === null) {
    return { eligible: false, reason: "MISSING_MESSAGE_BODY" };
  }
  if (template.updatedAt.getTime() >= message.sentAt.getTime()) {
    return { eligible: false, reason: "TEMPLATE_UPDATED_AT_OR_AFTER_SEND" };
  }

  const bodyMatch = resolveHistoricalTemplateBody(template.body, message.body, template.footer);
  if (!bodyMatch.matched) {
    return { eligible: false, reason: "BODY_MISMATCH" };
  }

  const isAuth = template.category.toUpperCase() === "AUTHENTICATION";
  const headerTypeUpper = String(template.headerType || "NONE").toUpperCase();
  const normalizedMediaUrl = normalizeLegacyMediaUrl(template.headerMediaUrl);

  let headerSnapshot: TemplateRenderSnapshotV1["header"];
  let mediaDisposition: "AVAILABLE" | "MISSING_AT_BACKFILL" | "NONE" = "NONE";

  if (!isAuth && (headerTypeUpper === "IMAGE" || headerTypeUpper === "VIDEO" || headerTypeUpper === "DOCUMENT")) {
    if (normalizedMediaUrl && mediaAvailable) {
      const cleanFile = normalizedMediaUrl.split("?")[0].split("#")[0].split("/").pop() || "header.jpg";
      headerSnapshot = {
        kind: headerTypeUpper,
        media: {
          storageKey: normalizedMediaUrl,
          filename: cleanFile,
        },
      };
      mediaDisposition = "AVAILABLE";
    } else {
      headerSnapshot = { kind: headerTypeUpper };
      mediaDisposition = "MISSING_AT_BACKFILL";
    }
  } else if (!isAuth && headerTypeUpper === "TEXT" && template.headerText?.trim()) {
    headerSnapshot = {
      kind: "TEXT",
      text: template.headerText.trim(),
    };
  }

  const buttonsSnapshot = normalizeButtonsSnapshot(template.buttons, isAuth);
  const renderSnapshot: TemplateRenderSnapshotV1 = {
    schemaVersion: 1,
    template: {
      name: template.name,
      language: template.language,
      category: template.category ?? null,
    },
    ...(headerSnapshot ? { header: headerSnapshot } : {}),
    body: {
      text: bodyMatch.bodyText,
      parameters: bodyMatch.parameters,
    },
    ...(bodyMatch.footerText ? { footer: { text: bodyMatch.footerText } } : {}),
    buttons: buttonsSnapshot,
    provenance: {
      kind: "LEGACY_TEMPLATE_BACKFILL",
      ...(mediaDisposition !== "NONE" ? { mediaDisposition } : {}),
      bodyMatchMethod: bodyMatch.method,
      sourceTemplateUpdatedAt: template.updatedAt.toISOString(),
    },
  };

  const templateDefinition: JsonValue = {
    name: template.name,
    language: template.language,
    category: template.category,
    headerType: template.headerType,
    headerText: template.headerText ?? null,
    headerMediaUrl: mediaDisposition === "AVAILABLE" ? normalizedMediaUrl : null,
    body: template.body,
    footer: template.footer ?? null,
    buttons: Array.isArray(template.buttons) ? (template.buttons as JsonValue) : [],
  };

  const requestPayload: JsonValue = {
    messaging_product: "whatsapp",
    provenance: "LEGACY_TEMPLATE_BACKFILL",
    templateName: template.name,
    language: template.language,
    bodyMatchMethod: bodyMatch.method,
    bodyParams: bodyMatch.parameters.map((p) => p.resolvedValue),
  };

  const prepared: PreparedTemplateSnapshot = {
    tenantId: message.customerClientId,
    messageId: message.id,
    wabaId: message.wabaId ?? template.clientId,
    phoneNumberId: message.phoneNumberId ?? "legacy-backfill",
    graphApiVersion: "v23.0",
    providerTemplateId: template.metaId ?? null,
    templateName: template.name,
    languageCode: template.language,
    category: template.category ?? null,
    sourceTemplateVersionId: template.id,
    templateDefinition,
    requestPayload,
    renderSnapshot,
  };

  return {
    eligible: true,
    matchMethod: bodyMatch.method,
    mediaDisposition,
    prepared,
    definitionSha256: sha256Json(templateDefinition),
    requestSha256: sha256Json(requestPayload),
    renderSha256: sha256Json(renderSnapshot as unknown as JsonValue),
  };
}
