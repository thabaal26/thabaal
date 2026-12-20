import type { CapturableFieldType, OverwritePolicy } from "./field-registry";
import { validateAutomationCtaUrl } from "./field-registry";
import { validateTranslationsForLocales, type FlowTranslationsMap } from "./i18n-flow";
import type { PendingPromptState } from "./waha-adapter";

export const FLOW_LIMITS = {
  maxNodes: 25,
  maxEdges: 50,
  maxAutoTransitions: 10,
  maxSubflowTransitions: 30,
  maxSubflowDepth: 3,
  maxBodyChars: 1024,
  maxHeaderChars: 60,
  maxFooterChars: 60,
  maxButtons: 3,
  maxButtonTitleChars: 20,
  maxListRows: 10,
  maxListRowTitleChars: 24,
  maxListRowDescChars: 72,
  maxListButtonChars: 20,
  maxKeywords: 25,
  maxKeywordChars: 60,
} as const;

export const PRESCRIPTION_COLLECTION_POLICY = {
  maxFiles: 5,
  maxSingleFileBytes: 4 * 1024 * 1024, // 4 MB aligned with /api/upload cap
  maxTotalBytes: 15 * 1024 * 1024,
  acceptedMimeTypes: ["image/jpeg", "image/png", "image/webp", "application/pdf"] as const,
  maxInvalidInputRetries: 1,
  ttlMinutes: 30,
} as const;

export const ALLOWLISTED_NODE_TYPES = [
  "send_message",
  "interactive_buttons",
  "interactive_list",
  "cta_url",
  "collect_input",
  "action",
  "condition",
  "ai_agent",
  "request_location",
  "whatsapp_flow",
  "send_template",
  "wait",
  "http_request",
  "ab_split",
  "call_flow",
  "handoff",
] as const;

export type BotNodeType = (typeof ALLOWLISTED_NODE_TYPES)[number];

export type TriggerType = "KEYWORD" | "GREETING" | "BUTTON" | "MEDIA_DIRECT" | "DEFAULT_MENU" | "CTWA_AD";
export type MatchMode = "exact" | "contains";
export type FlowStatus = "DRAFT" | "PUBLISHED" | "PAUSED";
export type LocaleCode = "AUTO" | "EN" | "TA" | "TANGLISH";

export type CollectInputKind = "text" | "media" | "document" | "image" | "any";
export type BotActionKind = "tag" | "builtin_catalogue" | "builtin_reorder" | "opt_out_offers" | "opt_out_all" | "push_sheet";
export type ConditionCheck = "shop_open" | "has_tag" | "has_open_order" | "language_ta";

export type BotNodeBase = {
  id: string;
  type: BotNodeType;
  label: string;
};

export type SendMessageNode = BotNodeBase & {
  type: "send_message";
  text: string;
  mediaAssetId?: string | null;
  mediaKind?: "image" | "document" | null;
  mediaFilename?: string | null;
};

export type InteractiveButtonsNode = BotNodeBase & {
  type: "interactive_buttons";
  header?: string | null;
  body: string;
  footer?: string | null;
  buttons: { id: string; title: string }[];
};

export type InteractiveListNode = BotNodeBase & {
  type: "interactive_list";
  header?: string | null;
  body: string;
  footer?: string | null;
  buttonLabel: string;
  rows: { id: string; title: string; description?: string | null }[];
};

export type CollectInputNode = BotNodeBase & {
  type: "collect_input";
  promptText: string;
  inputKind: CollectInputKind;
  inputType?: CapturableFieldType | null;
  overwritePolicy?: OverwritePolicy | null;
  allowMultiple?: boolean;
  maxFiles?: number;
  maxInvalidRetries?: number;
  invalidRetryText?: string | null;
  ttlMinutes?: number;
  doneButtonTitle?: string | null;
  cancelButtonTitle?: string | null;
  saveField?: string | null;
  applyTag?: string | null;
};

export type CtaUrlNode = BotNodeBase & {
  type: "cta_url";
  body: string;
  footer?: string | null;
  buttonText: string;
  url: string;
};

export type ActionNode = BotNodeBase & {
  type: "action";
  actionKind: BotActionKind;
  value?: string | null;
  replyText?: string | null;
  sheetMappings?: { column: string; sourceField: string }[] | null;
  requireConsent?: boolean;
};

export type ConditionNode = BotNodeBase & {
  type: "condition";
  check: ConditionCheck;
  checkValue?: string | null;
};

export type AiAgentExitHandle = {
  id: string;
  label: string;
};

export type AiAgentNode = BotNodeBase & {
  type: "ai_agent";
  systemGoal: string;
  welcomePrompt?: string | null;
  maxAiTurns: number;
  exits: AiAgentExitHandle[];
};

export type RequestLocationNode = BotNodeBase & {
  type: "request_location";
  promptText: string;
  saveField?: string | null;
  invalidRetryText?: string | null;
  applyTag?: string | null;
};

export type WhatsappFlowNode = BotNodeBase & {
  type: "whatsapp_flow";
  body: string;
  footer?: string | null;
  metaFlowId: string;
  ctaText: string;
  initialScreen?: string | null;
  saveField?: string | null;
};

export type SendTemplateNode = BotNodeBase & {
  type: "send_template";
  templateName: string;
  language?: string | null;
  bodyParams?: string[] | null;
};

export type WaitNode = BotNodeBase & {
  type: "wait";
  delayMinutes: number;
};

export type HttpRequestNode = BotNodeBase & {
  type: "http_request";
  connectionId: string;
  method: "GET" | "POST";
  url: string;
  bodyTemplate?: string | null;
  extractField?: string | null;
  saveField?: string | null;
};

export type AbSplitVariant = {
  id: string;
  label: string;
  weight: number;
};

export type AbSplitNode = BotNodeBase & {
  type: "ab_split";
  experimentId: string;
  variants: AbSplitVariant[];
};

export type CallFlowNode = BotNodeBase & {
  type: "call_flow";
  targetFlowId: string;
};

export type HandoffNode = BotNodeBase & {
  type: "handoff";
  replyText: string;
  pauseMinutes?: number | null;
  applyTag?: string | null;
};

export type BotNode =
  | SendMessageNode
  | InteractiveButtonsNode
  | InteractiveListNode
  | CtaUrlNode
  | CollectInputNode
  | ActionNode
  | ConditionNode
  | AiAgentNode
  | RequestLocationNode
  | WhatsappFlowNode
  | SendTemplateNode
  | WaitNode
  | HttpRequestNode
  | AbSplitNode
  | CallFlowNode
  | HandoffNode;

export type BotEdge = {
  id: string;
  sourceNodeId: string;
  /** Handle examples: "next", "btn:<id>", "row:<id>", "success", "cancel", "true", "false" */
  sourceHandle: string;
  targetNodeId: string;
};

export type BotGraphV1 = {
  schemaVersion: 1;
  startNodeId: string;
  nodes: BotNode[];
  edges: BotEdge[];
  translations?: FlowTranslationsMap;
};

export type CollectedAttachmentRef = {
  providerMessageId: string;
  mediaId: string;
  mimeType: string;
  kind: "image" | "document" | "media";
  receivedAt: string;
};

export type FlowSessionState = {
  schemaVersion: 1;
  sessionId: string;
  flowId: string;
  publishedVersion: number;
  graphSnapshot: BotGraphV1;
  currentNodeId: string;
  nodeRetryCount: number;
  lastProcessedInbound: {
    providerMessageId: string;
    providerTimestamp: number;
    receivedAt: string;
  } | null;
  collectedText: Record<string, string>;
  sessionLocale?: string | null;
  aiTurns?: number;
  lastClassification?: "PUBLIC_BUSINESS" | "GENERAL" | "SENSITIVE";
  pendingWaitUntil?: string | null;
  pendingHttpNodeId?: string | null;
  pendingPrompt?: PendingPromptState | null;
  experimentAssignments?: Record<string, string>;
  callStack?: {
    flowId: string;
    version: number;
    flowName: string;
    graphSnapshot: BotGraphV1;
    returnNodeId: string;
    returnHandle: string;
  }[];
  collectedLocation?: { latitude: number; longitude: number; name?: string | null; address?: string | null } | null;
  collection: {
    collectionId: string;
    nodeId: string;
    expectedTypes: CollectInputKind;
    attachmentRefs: CollectedAttachmentRef[];
    maxFiles: number;
    completed: boolean;
  } | null;
};

export type GraphValidationResult = {
  ok: boolean;
  errors: string[];
  warnings: string[];
};

const ASSET_ID_RE = /^[a-f0-9]{16,32}\.(jpg|jpeg|png|webp|pdf)$/i;
const SAFE_TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u;
const SAFE_FIELD_RE = /^[a-z0-9_]{1,40}$/;

function allowedHandlesForNode(node: BotNode): Set<string> {
  switch (node.type) {
    case "send_message":
    case "cta_url":
    case "action":
      return new Set(["next"]);
    case "interactive_buttons":
      return new Set(node.buttons.map((b) => `btn:${b.id}`));
    case "interactive_list":
      return new Set(node.rows.map((r) => `row:${r.id}`));
    case "collect_input":
      return new Set(["success", "cancel"]);
    case "condition":
      return new Set(["true", "false"]);
    case "ai_agent":
      return new Set(["handoff", "fallback", ...(node.exits ?? []).map((e) => e.id).filter(Boolean)]);
    case "request_location":
      return new Set(["success", "cancel"]);
    case "whatsapp_flow":
      return new Set(["submitted", "cancel"]);
    case "send_template":
      return new Set(["next"]);
    case "wait":
      return new Set(["resumed"]);
    case "http_request":
      return new Set(["success", "failed"]);
    case "ab_split":
      return new Set((node.variants ?? []).map((v) => `var:${v.id}`));
    case "call_flow":
      return new Set(["returned", "handoff"]);
    case "handoff":
      return new Set();
  }
}

function isWaitOrTerminalNode(type: BotNodeType): boolean {
  return (
    type === "interactive_buttons" ||
    type === "interactive_list" ||
    type === "collect_input" ||
    type === "ai_agent" ||
    type === "request_location" ||
    type === "whatsapp_flow" ||
    type === "wait" ||
    type === "handoff"
  );
}

export type FlowRegistryEntry = {
  id: string;
  name: string;
  status: string;
  version: number;
  graph: BotGraphV1;
};

/** Validates canonical BotGraphV1 against structural, safety, provider, cycle, and handoff rules. */
export function validateBotGraph(
  raw: unknown,
  opts: {
    selfFlowId?: string;
    requirePublished?: boolean;
    ownedMediaIds?: ReadonlySet<string>;
    allowedCtaDomains?: readonly string[];
    allowedSaveFields?: ReadonlySet<string>;
    enabledLocales?: readonly string[];
    allowedConnectionIds?: ReadonlySet<string>;
    provider?: "META" | "LOCAL";
    flowRegistry?: ReadonlyMap<string, FlowRegistryEntry>;
  } = {},
): GraphValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Flow graph must be a valid object."], warnings };
  }
  const graph = raw as Partial<BotGraphV1>;
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph.edges) ? graph.edges : [];

  if (nodes.length === 0) errors.push("Flow must have at least 1 step.");
  if (nodes.length > FLOW_LIMITS.maxNodes) errors.push(`Flow exceeds maximum ${FLOW_LIMITS.maxNodes} steps.`);
  if (edges.length > FLOW_LIMITS.maxEdges) errors.push(`Flow exceeds maximum ${FLOW_LIMITS.maxEdges} connections.`);

  const nodeMap = new Map<string, BotNode>();
  for (const n of nodes) {
    if (!n || typeof n !== "object") {
      errors.push("Invalid step entry in flow.");
      continue;
    }
    const id = typeof n.id === "string" ? n.id.trim() : "";
    if (!id) {
      errors.push("Every step must have a non-empty id.");
      continue;
    }
    if (nodeMap.has(id)) {
      errors.push(`Duplicate step id "${id}".`);
      continue;
    }
    if (!(ALLOWLISTED_NODE_TYPES as readonly string[]).includes(n.type)) {
      errors.push(`Unsupported step type "${String((n as { type?: unknown }).type)}" on "${id}".`);
      continue;
    }
    nodeMap.set(id, n);
  }

  if (!graph.startNodeId || !nodeMap.has(graph.startNodeId)) {
    errors.push("Start step is missing or does not match an existing step.");
  }

  // Per-node checks
  for (const node of nodeMap.values()) {
    switch (node.type) {
      case "send_message": {
        if (!node.text?.trim() && !node.mediaAssetId) {
          errors.push(`Step "${node.label || node.id}" must include message text or an uploaded file.`);
        }
        if ((node.text ?? "").length > FLOW_LIMITS.maxBodyChars) {
          errors.push(`Step "${node.label || node.id}" text exceeds ${FLOW_LIMITS.maxBodyChars} characters.`);
        }
        if (node.mediaAssetId) {
          if (!ASSET_ID_RE.test(node.mediaAssetId)) {
            errors.push(`Step "${node.label || node.id}" references an invalid media asset id.`);
          } else if (opts.ownedMediaIds && !opts.ownedMediaIds.has(node.mediaAssetId)) {
            errors.push(`Step "${node.label || node.id}" references a media asset not owned by this workspace.`);
          }
        }
        break;
      }
      case "interactive_buttons": {
        if (!node.body?.trim()) errors.push(`Menu "${node.label || node.id}" requires body text.`);
        if ((node.body ?? "").length > FLOW_LIMITS.maxBodyChars) {
          errors.push(`Menu "${node.label || node.id}" exceeds ${FLOW_LIMITS.maxBodyChars} characters.`);
        }
        if ((node.header ?? "").length > FLOW_LIMITS.maxHeaderChars) {
          errors.push(`Menu "${node.label || node.id}" header exceeds ${FLOW_LIMITS.maxHeaderChars} characters.`);
        }
        if ((node.footer ?? "").length > FLOW_LIMITS.maxFooterChars) {
          errors.push(`Menu "${node.label || node.id}" footer exceeds ${FLOW_LIMITS.maxFooterChars} characters.`);
        }
        const btns = Array.isArray(node.buttons) ? node.buttons : [];
        if (btns.length < 1 || btns.length > FLOW_LIMITS.maxButtons) {
          errors.push(`Menu "${node.label || node.id}" must have 1 to ${FLOW_LIMITS.maxButtons} buttons.`);
        }
        const seenBtns = new Set<string>();
        for (const b of btns) {
          if (!b.id?.trim() || !b.title?.trim()) {
            errors.push(`Every button in "${node.label || node.id}" requires an id and title.`);
          } else if (seenBtns.has(b.id)) {
            errors.push(`Duplicate button id "${b.id}" in "${node.label || node.id}".`);
          }
          seenBtns.add(b.id);
          if ((b.title ?? "").trim().length > FLOW_LIMITS.maxButtonTitleChars) {
            errors.push(`Button "${b.title}" exceeds WhatsApp's ${FLOW_LIMITS.maxButtonTitleChars}-character limit.`);
          }
        }
        break;
      }
      case "interactive_list": {
        if (!node.body?.trim() || !node.buttonLabel?.trim()) {
          errors.push(`List "${node.label || node.id}" requires body text and a button label.`);
        }
        if ((node.body ?? "").length > FLOW_LIMITS.maxBodyChars) {
          errors.push(`List "${node.label || node.id}" body exceeds ${FLOW_LIMITS.maxBodyChars} characters.`);
        }
        if ((node.header ?? "").length > FLOW_LIMITS.maxHeaderChars) {
          errors.push(`List "${node.label || node.id}" header exceeds ${FLOW_LIMITS.maxHeaderChars} characters.`);
        }
        if ((node.footer ?? "").length > FLOW_LIMITS.maxFooterChars) {
          errors.push(`List "${node.label || node.id}" footer exceeds ${FLOW_LIMITS.maxFooterChars} characters.`);
        }
        if ((node.buttonLabel ?? "").length > FLOW_LIMITS.maxListButtonChars) {
          errors.push(`List button "${node.buttonLabel}" exceeds ${FLOW_LIMITS.maxListButtonChars} characters.`);
        }
        const rows = Array.isArray(node.rows) ? node.rows : [];
        if (rows.length < 1 || rows.length > FLOW_LIMITS.maxListRows) {
          errors.push(`List "${node.label || node.id}" must have 1 to ${FLOW_LIMITS.maxListRows} options.`);
        }
        const seenRows = new Set<string>();
        for (const r of rows) {
          if (!r.id?.trim() || !r.title?.trim()) {
            errors.push(`Every list option in "${node.label || node.id}" requires an id and title.`);
          } else if (seenRows.has(r.id)) {
            errors.push(`Duplicate list option id "${r.id}".`);
          }
          seenRows.add(r.id);
          if ((r.title ?? "").length > FLOW_LIMITS.maxListRowTitleChars) {
            errors.push(`List option "${r.title}" exceeds ${FLOW_LIMITS.maxListRowTitleChars} characters.`);
          }
          if ((r.description ?? "").length > FLOW_LIMITS.maxListRowDescChars) {
            errors.push(`List option description on "${r.title}" exceeds ${FLOW_LIMITS.maxListRowDescChars} characters.`);
          }
        }
        break;
      }
      case "collect_input": {
        if (!node.promptText?.trim()) {
          errors.push(`Input step "${node.label || node.id}" requires prompt text.`);
        }
        const maxFiles = node.maxFiles ?? PRESCRIPTION_COLLECTION_POLICY.maxFiles;
        if (maxFiles < 1 || maxFiles > PRESCRIPTION_COLLECTION_POLICY.maxFiles) {
          errors.push(`Input step "${node.label || node.id}" maxFiles must be between 1 and ${PRESCRIPTION_COLLECTION_POLICY.maxFiles}.`);
        }
        const retries = node.maxInvalidRetries ?? PRESCRIPTION_COLLECTION_POLICY.maxInvalidInputRetries;
        if (retries < 0 || retries > 2) {
          errors.push(`Input step "${node.label || node.id}" maxInvalidRetries must be 0..2.`);
        }
        if (node.saveField) {
          if (!SAFE_FIELD_RE.test(node.saveField)) {
            errors.push(`Input step "${node.label || node.id}" saveField must match [a-z0-9_].`);
          } else if (opts.allowedSaveFields && !opts.allowedSaveFields.has(node.saveField)) {
            errors.push(`Input step "${node.label || node.id}" field "${node.saveField}" is not in this workspace's allowlist.`);
          }
        }
        if (node.applyTag && !SAFE_TAG_RE.test(node.applyTag)) {
          errors.push(`Input step "${node.label || node.id}" applyTag has invalid characters.`);
        }
        break;
      }
      case "cta_url": {
        if (!node.body?.trim()) errors.push(`Link step "${node.label || node.id}" requires body text.`);
        if ((node.body ?? "").length > FLOW_LIMITS.maxBodyChars) {
          errors.push(`Link step "${node.label || node.id}" exceeds ${FLOW_LIMITS.maxBodyChars} characters.`);
        }
        if (!node.buttonText?.trim()) {
          errors.push(`Link step "${node.label || node.id}" requires a button label.`);
        } else if (node.buttonText.trim().length > FLOW_LIMITS.maxButtonTitleChars) {
          errors.push(`Link button "${node.buttonText}" exceeds ${FLOW_LIMITS.maxButtonTitleChars} characters.`);
        }
        const urlCheck = validateAutomationCtaUrl(node.url ?? "", opts.allowedCtaDomains);
        if (!urlCheck.ok) {
          errors.push(`Link step "${node.label || node.id}": ${urlCheck.error}`);
        }
        break;
      }
      case "action": {
        if (node.actionKind === "tag" && (!node.value || !SAFE_TAG_RE.test(node.value))) {
          errors.push(`Action step "${node.label || node.id}" requires a valid tag.`);
        }
        if (node.actionKind === "push_sheet" && (!Array.isArray(node.sheetMappings) || node.sheetMappings.length === 0)) {
          errors.push(`Google Sheet step "${node.label || node.id}" requires at least 1 mapped field.`);
        }
        break;
      }
      case "handoff": {
        if (!node.replyText?.trim()) {
          errors.push(`Human handoff step "${node.label || node.id}" requires a confirmation reply.`);
        }
        if (node.applyTag && !SAFE_TAG_RE.test(node.applyTag)) {
          errors.push(`Handoff step "${node.label || node.id}" applyTag has invalid characters.`);
        }
        break;
      }
      case "ai_agent": {
        const goal = (node.systemGoal ?? "").trim();
        if (goal.length < 5) {
          errors.push(`AI Agent step "${node.label || node.id}" requires a clear system goal (at least 5 characters).`);
        } else if (goal.length > 600) {
          errors.push(`AI Agent step "${node.label || node.id}" system goal exceeds 600 characters.`);
        }
        const maxTurns = Number(node.maxAiTurns);
        if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 4) {
          errors.push(`AI Agent step "${node.label || node.id}" maxAiTurns must be an integer between 1 and 4.`);
        }
        const exits = Array.isArray(node.exits) ? node.exits : [];
        if (exits.length > 6) {
          errors.push(`AI Agent step "${node.label || node.id}" supports at most 6 intent exit handles.`);
        }
        for (const ex of exits) {
          if (!ex.id?.trim() || !SAFE_FIELD_RE.test(ex.id.trim()) || !ex.label?.trim()) {
            errors.push(`Every AI Agent exit handle in "${node.label || node.id}" requires an alphanumeric_id and label.`);
          }
        }
        break;
      }
      case "request_location": {
        if (!node.promptText?.trim()) {
          errors.push(`Location step "${node.label || node.id}" requires a prompt message.`);
        }
        if (node.saveField) {
          if (!SAFE_FIELD_RE.test(node.saveField)) {
            errors.push(`Location step "${node.label || node.id}" saveField must match [a-z0-9_].`);
          } else if (opts.allowedSaveFields && !opts.allowedSaveFields.has(node.saveField)) {
            errors.push(`Location step "${node.label || node.id}" field "${node.saveField}" is not in this workspace's allowlist.`);
          }
        }
        if (node.applyTag && !SAFE_TAG_RE.test(node.applyTag)) {
          errors.push(`Location step "${node.label || node.id}" applyTag has invalid characters.`);
        }
        break;
      }
      case "whatsapp_flow": {
        if (opts.provider === "LOCAL") {
          errors.push(`WhatsApp Flow "${node.label || node.id}" requires Meta Cloud API (not supported on WAHA).`);
        }
        if (!node.body?.trim()) errors.push(`WhatsApp Flow "${node.label || node.id}" requires body text.`);
        if (!node.metaFlowId?.trim() || !/^[a-zA-Z0-9_-]{3,64}$/.test(node.metaFlowId.trim())) {
          errors.push(`WhatsApp Flow "${node.label || node.id}" requires a valid Meta Flow ID.`);
        }
        if (!node.ctaText?.trim() || node.ctaText.trim().length > 30) {
          errors.push(`WhatsApp Flow "${node.label || node.id}" button text must be 1..30 characters.`);
        }
        if (node.saveField) {
          if (!SAFE_FIELD_RE.test(node.saveField)) {
            errors.push(`WhatsApp Flow "${node.label || node.id}" saveField must match [a-z0-9_].`);
          } else if (opts.allowedSaveFields && !opts.allowedSaveFields.has(node.saveField)) {
            errors.push(`WhatsApp Flow "${node.label || node.id}" field "${node.saveField}" is not in this workspace's allowlist.`);
          }
        }
        break;
      }
      case "send_template": {
        if (opts.provider === "LOCAL") {
          errors.push(`Template step "${node.label || node.id}" requires Meta Cloud API.`);
        }
        if (!node.templateName?.trim() || !/^[a-z0-9_]{1,120}$/.test(node.templateName.trim())) {
          errors.push(`Template step "${node.label || node.id}" requires a valid Meta template name.`);
        }
        if (Array.isArray(node.bodyParams) && node.bodyParams.length > 10) {
          errors.push(`Template step "${node.label || node.id}" supports at most 10 body parameters.`);
        }
        break;
      }
      case "wait": {
        const mins = Number(node.delayMinutes);
        if (!Number.isInteger(mins) || mins < 1 || mins > 10080) {
          errors.push(`Wait step "${node.label || node.id}" delay must be between 1 and 10080 minutes (7 days).`);
        }
        break;
      }
      case "http_request": {
        if (!node.connectionId?.trim()) {
          errors.push(`HTTP step "${node.label || node.id}" must select an allowed HTTP connector.`);
        } else if (opts.allowedConnectionIds && !opts.allowedConnectionIds.has(node.connectionId.trim())) {
          errors.push(`HTTP step "${node.label || node.id}" references an unknown or inactive HTTP connector.`);
        }
        if (node.method !== "GET" && node.method !== "POST") {
          errors.push(`HTTP step "${node.label || node.id}" method must be GET or POST.`);
        }
        try {
          const parsed = new URL((node.url ?? "").trim());
          if (parsed.protocol !== "https:") throw new Error("HTTPS required");
        } catch {
          errors.push(`HTTP step "${node.label || node.id}" requires a valid HTTPS URL.`);
        }
        if (node.saveField) {
          if (!SAFE_FIELD_RE.test(node.saveField)) {
            errors.push(`HTTP step "${node.label || node.id}" saveField must match [a-z0-9_].`);
          } else if (opts.allowedSaveFields && !opts.allowedSaveFields.has(node.saveField)) {
            errors.push(`HTTP step "${node.label || node.id}" field "${node.saveField}" is not in this workspace's allowlist.`);
          }
        }
        break;
      }
      case "condition": {
        if (node.check === "has_tag") {
          if (!node.checkValue?.trim() || !SAFE_TAG_RE.test(node.checkValue.trim())) {
            errors.push(`Condition step "${node.label || node.id}" requires a valid customer tag name.`);
          }
        }
        break;
      }
      case "ab_split": {
        const expId = (node.experimentId ?? "").trim();
        if (!/^[a-z0-9_-]{2,40}$/i.test(expId)) {
          errors.push(`A/B Split "${node.label || node.id}" requires an alphanumeric experiment ID (2–40 chars).`);
        }
        const variants = Array.isArray(node.variants) ? node.variants : [];
        if (variants.length < 2 || variants.length > 4) {
          errors.push(`A/B Split "${node.label || node.id}" must have 2 to 4 variants.`);
        }
        const seenVars = new Set<string>();
        let totalWeight = 0;
        for (const v of variants) {
          if (!v.id?.trim() || !SAFE_FIELD_RE.test(v.id.trim()) || !v.label?.trim()) {
            errors.push(`Every variant in A/B Split "${node.label || node.id}" needs an id and label.`);
          } else if (seenVars.has(v.id)) {
            errors.push(`Duplicate variant id "${v.id}" in A/B Split "${node.label || node.id}".`);
          }
          seenVars.add(v.id);
          const w = Number(v.weight);
          if (!Number.isInteger(w) || w < 1 || w > 100) {
            errors.push(`Variant "${v.label || v.id}" weight must be an integer between 1 and 100.`);
          } else {
            totalWeight += w;
          }
        }
        if (variants.length >= 2 && totalWeight <= 0) {
          errors.push(`A/B Split "${node.label || node.id}" total weight must be greater than 0.`);
        }
        break;
      }
      case "call_flow": {
        const targetId = (node.targetFlowId ?? "").trim();
        if (!targetId) {
          errors.push(`Subflow step "${node.label || node.id}" must select a target flow in this workspace.`);
        } else if (opts.selfFlowId && targetId === opts.selfFlowId) {
          errors.push(`Subflow step "${node.label || node.id}" cannot call itself directly.`);
        } else if (opts.flowRegistry) {
          const targetEntry = opts.flowRegistry.get(targetId);
          if (!targetEntry) {
            errors.push(`Subflow step "${node.label || node.id}" references a flow outside this workspace or missing.`);
          } else if (opts.requirePublished && targetEntry.status !== "PUBLISHED") {
            errors.push(`Subflow "${targetEntry.name}" must be PUBLISHED before referencing it live.`);
          } else {
            const checkCycleOrDepth = (curFlowId: string, curGraph: BotGraphV1, path: Set<string>, depth: number) => {
              if (depth > FLOW_LIMITS.maxSubflowDepth) {
                errors.push(`Subflow chain from "${node.label || node.id}" exceeds maximum depth of ${FLOW_LIMITS.maxSubflowDepth}.`);
                return;
              }
              for (const n of curGraph.nodes) {
                if (n.type !== "call_flow") continue;
                const childId = (n.targetFlowId ?? "").trim();
                if (!childId) continue;
                if (path.has(childId)) {
                  errors.push(`Circular subflow reference detected involving flow "${childId}" (cycle prohibited).`);
                  return;
                }
                const child = opts.flowRegistry?.get(childId);
                if (child) {
                  const nextPath = new Set(path);
                  nextPath.add(childId);
                  checkCycleOrDepth(childId, child.graph, nextPath, depth + 1);
                }
              }
            };
            const initialPath = new Set<string>(opts.selfFlowId ? [opts.selfFlowId, targetId] : [targetId]);
            checkCycleOrDepth(targetId, targetEntry.graph, initialPath, 1);
          }
        }
        break;
      }
    }
  }

  // Edge validity + outgoing lookup
  const outEdges = new Map<string, BotEdge[]>();
  const edgeKeys = new Set<string>();
  for (const e of edges) {
    if (!e || !nodeMap.has(e.sourceNodeId) || !nodeMap.has(e.targetNodeId)) {
      errors.push(`Connection "${e?.id ?? "unknown"}" references a missing step.`);
      continue;
    }
    const src = nodeMap.get(e.sourceNodeId)!;
    const validHandles = allowedHandlesForNode(src);
    if (!validHandles.has(e.sourceHandle)) {
      errors.push(`Connection "${e.id}" uses invalid handle "${e.sourceHandle}" on "${src.label || src.id}".`);
      continue;
    }
    const dedupe = `${e.sourceNodeId}::${e.sourceHandle}`;
    if (edgeKeys.has(dedupe)) {
      errors.push(`Step "${src.label || src.id}" has multiple outgoing links from "${e.sourceHandle}".`);
      continue;
    }
    edgeKeys.add(dedupe);
    const list = outEdges.get(e.sourceNodeId) ?? [];
    list.push(e);
    outEdges.set(e.sourceNodeId, list);
  }

  // Every interactive button/row and collect_input should have a target route on publish
  for (const node of nodeMap.values()) {
    const outgoing = outEdges.get(node.id) ?? [];
    const byHandle = new Set(outgoing.map((e) => e.sourceHandle));
    if (node.type === "interactive_buttons") {
      for (const b of node.buttons ?? []) {
        if (!byHandle.has(`btn:${b.id}`)) {
          const msg = `Button "${b.title}" in "${node.label || node.id}" has no next step connected.`;
          if (opts.requirePublished) errors.push(msg);
          else warnings.push(msg);
        }
      }
    } else if (node.type === "interactive_list") {
      for (const r of node.rows ?? []) {
        if (!byHandle.has(`row:${r.id}`)) {
          const msg = `List option "${r.title}" in "${node.label || node.id}" has no next step connected.`;
          if (opts.requirePublished) errors.push(msg);
          else warnings.push(msg);
        }
      }
    } else if (node.type === "collect_input" && !byHandle.has("success")) {
      const msg = `Input step "${node.label || node.id}" must connect its "success" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "ai_agent" && !byHandle.has("handoff")) {
      const msg = `AI Agent step "${node.label || node.id}" must connect its mandatory "handoff" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "request_location" && !byHandle.has("success")) {
      const msg = `Location step "${node.label || node.id}" must connect its "success" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "whatsapp_flow" && !byHandle.has("submitted")) {
      const msg = `WhatsApp Flow "${node.label || node.id}" must connect its "submitted" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "wait" && !byHandle.has("resumed")) {
      const msg = `Wait step "${node.label || node.id}" must connect its "resumed" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "http_request" && !byHandle.has("success")) {
      const msg = `HTTP step "${node.label || node.id}" must connect its "success" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    } else if (node.type === "ab_split") {
      for (const v of node.variants ?? []) {
        const edge = outgoing.find((e) => e.sourceHandle === `var:${v.id}`);
        if (!edge) {
          const msg = `A/B Split variant "${v.label}" in "${node.label || node.id}" has no next step connected.`;
          if (opts.requirePublished) errors.push(msg);
          else warnings.push(msg);
        } else {
          const tgt = nodeMap.get(edge.targetNodeId);
          if (tgt?.type === "action" && (tgt.actionKind === "opt_out_all" || tgt.actionKind === "opt_out_offers")) {
            errors.push(`A/B Split "${node.label || node.id}" cannot directly randomize opt-out or consent compliance actions.`);
          }
        }
      }
    } else if (node.type === "call_flow" && !byHandle.has("returned")) {
      const msg = `Subflow step "${node.label || node.id}" should connect its "returned" path.`;
      if (opts.requirePublished) errors.push(msg);
      else warnings.push(msg);
    }
  }

  // Reachability + cycle check on automatic transitions
  if (graph.startNodeId && nodeMap.has(graph.startNodeId)) {
    const reachable = new Set<string>();
    const queue = [graph.startNodeId];
    let hasReachableHandoff = false;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      const node = nodeMap.get(cur);
      if (node?.type === "handoff") hasReachableHandoff = true;
      for (const e of outEdges.get(cur) ?? []) {
        if (!reachable.has(e.targetNodeId)) queue.push(e.targetNodeId);
      }
    }

    for (const node of nodeMap.values()) {
      if (!reachable.has(node.id)) {
        const msg = `Step "${node.label || node.id}" is unreachable from the start step.`;
        if (opts.requirePublished) errors.push(msg);
        else warnings.push(msg);
      }
    }

    if (opts.requirePublished && !hasReachableHandoff) {
      errors.push("Human handoff is required on every published flow.");
    }

    // Detect unbounded cycles composed purely of automatic non-waiting steps
    const state = new Map<string, 1 | 2>(); // 1=visiting, 2=done
    const dfsAutoCycle = (id: string): boolean => {
      const n = nodeMap.get(id);
      if (!n || isWaitOrTerminalNode(n.type)) return false;
      state.set(id, 1);
      for (const e of outEdges.get(id) ?? []) {
        const tgtState = state.get(e.targetNodeId);
        if (tgtState === 1) return true;
        if (!tgtState && dfsAutoCycle(e.targetNodeId)) return true;
      }
      state.set(id, 2);
      return false;
    };
    for (const id of reachable) {
      if (!state.get(id) && dfsAutoCycle(id)) {
        errors.push("Flow contains an infinite automatic loop without waiting for a customer reply.");
        break;
      }
    }
  }

  const trCheck = validateTranslationsForLocales(graph, opts.enabledLocales ?? []);
  errors.push(...trCheck.errors);
  warnings.push(...trCheck.warnings);

  return { ok: errors.length === 0, errors, warnings };
}
