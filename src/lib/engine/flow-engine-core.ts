/**
 * Pure, deterministic multi-step chatbot flow execution engine shared by BOTH
 * the server webhook runtime (flow-runner.ts) and the browser/action simulator.
 * Zero DB or network dependencies.
 */

const newId = () => globalThis.crypto.randomUUID();
import {
  FLOW_LIMITS,
  PRESCRIPTION_COLLECTION_POLICY,
  type BotEdge,
  type BotGraphV1,
  type BotNode,
  type CollectInputNode,
  type ConditionNode,
  type FlowSessionState,
  type HttpRequestNode,
} from "./flow-schema";
import {
  type BotHandoffContext,
  type CapturableFieldType,
  type OverwritePolicy,
  validateCapturedFieldValue,
} from "./field-registry";
import { applyNodeTranslation, formatTenantTimestamp } from "./i18n-flow";
import { containsTamilScript, normalizeChatText } from "./text-guard";
import { matchPendingPromptReply, type BotProviderType } from "./waha-adapter";

export const FLOW_BTN_PREFIX = "fb:";
export const COLLECT_DONE_PREFIX = "fbdone:";
export const COLLECT_CANCEL_PREFIX = "fbcancel:";

export type FlowButtonPayload =
  | { kind: "node_choice"; flowId: string; nodeId: string; choiceId: string }
  | { kind: "collect_done"; sessionId: string }
  | { kind: "collect_cancel"; sessionId: string };

export function makeFlowChoiceId(flowId: string, nodeId: string, choiceId: string): string {
  return `${FLOW_BTN_PREFIX}${flowId}:${nodeId}:${choiceId}`.slice(0, 200);
}

export function parseFlowPayload(raw: string | null | undefined): FlowButtonPayload | null {
  if (!raw) return null;
  if (raw.startsWith(COLLECT_DONE_PREFIX)) {
    const sessionId = raw.slice(COLLECT_DONE_PREFIX.length).trim();
    return sessionId ? { kind: "collect_done", sessionId } : null;
  }
  if (raw.startsWith(COLLECT_CANCEL_PREFIX)) {
    const sessionId = raw.slice(COLLECT_CANCEL_PREFIX.length).trim();
    return sessionId ? { kind: "collect_cancel", sessionId } : null;
  }
  if (raw.startsWith(FLOW_BTN_PREFIX)) {
    const parts = raw.slice(FLOW_BTN_PREFIX.length).split(":");
    if (parts.length >= 3 && parts[0] && parts[1]) {
      return { kind: "node_choice", flowId: parts[0], nodeId: parts[1], choiceId: parts.slice(2).join(":") };
    }
  }
  return null;
}

export type OutboundAction =
  | { kind: "text"; text: string; label: string }
  | {
      kind: "media";
      mediaAssetId: string;
      mediaKind: "image" | "document";
      filename?: string | null;
      caption?: string;
      label: string;
    }
  | {
      kind: "interactive_buttons";
      header?: string | null;
      body: string;
      footer?: string | null;
      buttons: { id: string; title: string }[];
      label: string;
    }
  | {
      kind: "interactive_list";
      header?: string | null;
      body: string;
      footer?: string | null;
      buttonLabel: string;
      rows: { id: string; title: string; description?: string | null }[];
      label: string;
    }
  | {
      kind: "cta_url";
      body: string;
      footer?: string | null;
      buttonText: string;
      url: string;
      label: string;
    }
  | {
      kind: "request_location";
      body: string;
      label: string;
    }
  | {
      kind: "whatsapp_flow";
      body: string;
      footer?: string | null;
      metaFlowId: string;
      ctaText: string;
      initialScreen?: string | null;
      flowToken: string;
      nodeId: string;
      label: string;
    }
  | {
      kind: "send_template";
      templateName: string;
      language?: string | null;
      bodyParams: string[];
      label: string;
    }
  | {
      kind: "schedule_wait";
      nodeId: string;
      delayMinutes: number;
      targetNodeId: string | null;
    }
  | {
      kind: "push_sheet";
      nodeId: string;
      mappings: { column: string; sourceField: string }[];
      requireConsent: boolean;
    }
  | { kind: "tag"; tag: string }
  | { kind: "builtin_catalogue" }
  | { kind: "builtin_reorder" }
  | { kind: "opt_out"; scope: "offers" | "all" }
  | {
      kind: "handoff";
      pauseMinutes: number | null;
      reason: string;
      applyTag?: string | null;
      handoffContext?: BotHandoffContext;
    };

export type PersistFieldCapture = {
  key: string;
  value: string;
  nodeId: string;
  inputType?: CapturableFieldType;
  overwritePolicy?: OverwritePolicy;
};

export type FlowInboundEvent = {
  providerMessageId: string;
  providerTimestamp: number;
  kind: "text" | "button" | "media" | "order";
  text: string;
  buttonPayload?: string | null;
  media?: { id: string; type: string; mimeType?: string | null } | null;
  location?: { latitude: number; longitude: number; name?: string | null; address?: string | null } | null;
  flowReply?: {
    flowToken?: string | null;
    responseJson: string;
    verifiedClientId?: string | null;
    verifiedSessionId?: string | null;
    verifiedNodeId?: string | null;
  } | null;
  timerResumed?: boolean;
};

export type FlowContextVars = {
  name: string;
  shop: string;
  shopOpen: boolean;
  hasOpenOrder: boolean;
  customerTags: string[];
  locale?: string;
  defaultLocale?: string;
  countryCode?: string;
  currencyCode?: string;
  timezone?: string;
  provider?: BotProviderType;
  experimentSeed?: string;
  subflowLookup?: (flowId: string) => { id: string; version: number; name: string; graph: BotGraphV1 } | null;
  httpOutcomes?: Record<string, { ok: boolean; saveValue?: string }>;
  pauseOnHttpRequest?: boolean;
  flowTokenIssuer?: (nodeId: string, session: FlowSessionState) => string;
};

export type FlowTelemetryEvent = {
  nodeId: string;
  event: "NODE_ENTERED" | "NODE_COMPLETED" | "BUTTON_SELECTED" | "VALIDATION_FAILED" | "NODE_FAILED" | "FLOW_COMPLETED" | "HANDOFF";
  metadata?: Record<string, unknown>;
};

export type AiResolutionInput = {
  answerText?: string | null;
  selectedExitHandle?: string | null;
  grounded?: boolean;
  handoffReason?: string;
};

export type StepResult = {
  status: "handled" | "duplicate" | "stale_ignored" | "not_matched";
  nextSession: FlowSessionState | null;
  nextExpiresAt: Date | null;
  outbound: OutboundAction[];
  lastNodeId: string | null;
  summary: string;
  persistFields?: PersistFieldCapture[];
  handoffContext?: BotHandoffContext;
  telemetryEvents?: FlowTelemetryEvent[];
  pendingHttpNode?: HttpRequestNode | null;
};

function renderVars(
  raw: string,
  vars: FlowContextVars,
  extra: { fileCount?: number; collectedText?: Record<string, string>; now?: Date } = {},
): string {
  const first = vars.name && !/^\+?\d[\d\s-]{6,}$/.test(vars.name.trim()) ? vars.name.trim().split(/\s+/)[0] : "there";
  let out = raw
    .replace(/\{name\}/gi, first || "there")
    .replace(/\{shop\}/gi, vars.shop || "our shop")
    .replace(/\{fileCount\}/gi, String(extra.fileCount ?? 0));
  if (/\{(?:now|today)\}/i.test(out)) {
    const stamp = formatTenantTimestamp(extra.now ?? new Date(), vars.timezone || "Asia/Kolkata");
    out = out.replace(/\{(?:now|today)\}/gi, stamp);
  }
  if (extra.collectedText) {
    out = out.replace(/\{([a-z0-9_]{1,40})\}/g, (match, k) => extra.collectedText?.[k] ?? match);
  }
  return out.trim();
}

function edgeTarget(graph: BotGraphV1, sourceNodeId: string, sourceHandle: string): string | null {
  const hit = graph.edges.find((e) => e.sourceNodeId === sourceNodeId && e.sourceHandle === sourceHandle);
  return hit?.targetNodeId ?? null;
}

function evalCondition(node: ConditionNode, vars: FlowContextVars, inboundText: string): boolean {
  switch (node.check) {
    case "shop_open":
      return vars.shopOpen;
    case "has_open_order":
      return vars.hasOpenOrder;
    case "language_ta":
      return containsTamilScript(inboundText);
    case "has_tag": {
      const target = normalizeChatText(node.checkValue ?? "");
      return Boolean(target && vars.customerTags.some((t) => normalizeChatText(t) === target));
    }
  }
}

function isAcceptedMedia(node: CollectInputNode, inbound: FlowInboundEvent): boolean {
  if (inbound.kind !== "media" || !inbound.media?.id) return false;
  const mediaType = (inbound.media.type || "").toLowerCase();
  const mime = (inbound.media.mimeType || "").toLowerCase();
  if (node.inputKind === "document") return mediaType === "document" || mime.includes("pdf");
  if (node.inputKind === "image") return mediaType === "image" || mime.startsWith("image/");
  return mediaType === "image" || mediaType === "document" || mime.startsWith("image/") || mime.includes("pdf");
}

function collectActionButtons(session: FlowSessionState, node: CollectInputNode, includeDone: boolean) {
  const btns: { id: string; title: string }[] = [];
  if (includeDone) {
    btns.push({
      id: `${COLLECT_DONE_PREFIX}${session.sessionId}`,
      title: (node.doneButtonTitle?.trim() || "Done, Submit").slice(0, FLOW_LIMITS.maxButtonTitleChars),
    });
  }
  btns.push({
    id: `${COLLECT_CANCEL_PREFIX}${session.sessionId}`,
    title: (node.cancelButtonTitle?.trim() || "Talk to Staff").slice(0, FLOW_LIMITS.maxButtonTitleChars),
  });
  return btns;
}

function buildHandoffContext(
  session: FlowSessionState,
  lastNodeId: string,
  reason: BotHandoffContext["reason"],
  summaryText: string,
  flowName: string,
  now: Date,
): BotHandoffContext {
  const collectedFields: BotHandoffContext["collectedFields"] = {};
  for (const [key, value] of Object.entries(session.collectedText)) {
    const srcNode = session.graphSnapshot.nodes.find((n) => n.type === "collect_input" && (n.saveField === key || n.id === key));
    collectedFields[key] = {
      label: srcNode?.label || key,
      value,
      type: srcNode?.type === "collect_input" && srcNode.inputType ? srcNode.inputType : "TEXT",
    };
  }
  return {
    flowId: session.flowId,
    flowVersion: session.publishedVersion,
    flowName,
    lastNodeId,
    reason,
    summaryText: summaryText.slice(0, 240),
    collectedFields,
    attachmentCount: session.collection?.attachmentRefs.length ?? 0,
    handedOffAt: now.toISOString(),
    handedOffBy: "BOT",
    resumable: true,
  };
}

/** Escapes flow variables safely before interpolating inside a JSON webhook payload template (V3-C). */
export function renderFlowBodyJson(
  template: string | null | undefined,
  vars: FlowContextVars,
  collectedText: Record<string, string>,
  now = new Date(),
): string {
  const safeTemplate = (template ?? "{}").trim() || "{}";
  const esc = (v: string) => JSON.stringify(v).slice(1, -1);
  return safeTemplate
    .replace(/\{name\}/gi, esc(vars.name || ""))
    .replace(/\{shop\}/gi, esc(vars.shop || ""))
    .replace(/\{locale\}/gi, esc(vars.locale || vars.defaultLocale || "en-IN"))
    .replace(/\{today\}/gi, esc(now.toISOString().slice(0, 10)))
    .replace(/\{field:([a-z0-9_]{1,40})\}/gi, (_m, k: string) => esc(collectedText[k] ?? ""));
}

function nextOrPopParent(
  candidateId: string | null,
  session: FlowSessionState,
): { curId: string | null; nextSession: FlowSessionState; activeFlowName?: string } {
  let nextId = candidateId;
  let cur = session;
  let poppedName: string | undefined;
  while (!nextId && (cur.callStack?.length ?? 0) > 0) {
    const stack = [...(cur.callStack ?? [])];
    const frame = stack.pop()!;
    poppedName = frame.flowName;
    cur = {
      ...cur,
      flowId: frame.flowId,
      publishedVersion: frame.version,
      graphSnapshot: frame.graphSnapshot,
      callStack: stack,
    };
    nextId = edgeTarget(frame.graphSnapshot, frame.returnNodeId, frame.returnHandle);
  }
  return { curId: nextId, nextSession: cur, activeFlowName: poppedName };
}

function pickStickyAbVariant(
  experimentId: string,
  variants: { id: string; label: string; weight: number }[],
  seed: string,
): { id: string; label: string } | null {
  const valid = variants.filter((v) => v.id && v.weight > 0);
  if (!valid.length) return null;
  const total = valid.reduce((acc, v) => acc + v.weight, 0);
  let h = 2166136261;
  const key = `${experimentId}:${seed}`;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let slot = h % total;
  for (const v of valid) {
    if (slot < v.weight) return v;
    slot -= v.weight;
  }
  return valid[0];
}

/**
 * Advances automatic nodes (send_message, cta_url, action, condition, send_template, http_request, ab_split, call_flow)
 * until reaching either a waiting step, pending HTTP barrier, terminal handoff, or flow end.
 */
function advanceFromNode(
  startAtNodeId: string | null,
  session: FlowSessionState,
  vars: FlowContextVars,
  inboundText: string,
  now: Date,
  flowName = "Chatbot Flow",
): {
  nextSession: FlowSessionState | null;
  nextExpiresAt: Date | null;
  outbound: OutboundAction[];
  lastNodeId: string | null;
  handoffContext?: BotHandoffContext;
  persistFields: PersistFieldCapture[];
  telemetryEvents: FlowTelemetryEvent[];
  pendingHttpNode?: HttpRequestNode | null;
} {
  const outbound: OutboundAction[] = [];
  const persistFields: PersistFieldCapture[] = [];
  const telemetryEvents: FlowTelemetryEvent[] = [];
  let curSession = session;
  let curFlowName = flowName;
  const activeLocale = vars.locale || curSession.sessionLocale || "en-IN";
  const defaultLocale = vars.defaultLocale || "en-IN";
  const initialStep = nextOrPopParent(startAtNodeId, curSession);
  curSession = initialStep.nextSession;
  if (initialStep.activeFlowName) curFlowName = initialStep.activeFlowName;
  let curId: string | null = initialStep.curId;
  let lastNodeId: string | null = curId;
  let autoSteps = 0;

  while (curId && autoSteps < FLOW_LIMITS.maxSubflowTransitions) {
    const graph = curSession.graphSnapshot;
    if ((curSession.callStack?.length ?? 0) === 0 && autoSteps >= FLOW_LIMITS.maxAutoTransitions) break;
    const rawNode = graph.nodes.find((n) => n.id === curId);
    if (!rawNode) {
      const popStep = nextOrPopParent(null, curSession);
      curSession = popStep.nextSession;
      if (popStep.activeFlowName) curFlowName = popStep.activeFlowName;
      curId = popStep.curId;
      continue;
    }
    const node = applyNodeTranslation(rawNode, activeLocale, defaultLocale, graph.translations);
    lastNodeId = node.id;
    autoSteps++;
    telemetryEvents.push({ nodeId: node.id, event: "NODE_ENTERED" });
    const fileCount = curSession.collection?.attachmentRefs.length ?? 0;

    if (node.type === "send_message") {
      if (node.mediaAssetId) {
        outbound.push({
          kind: "media",
          mediaAssetId: node.mediaAssetId,
          mediaKind: node.mediaKind ?? (node.mediaAssetId.toLowerCase().endsWith(".pdf") ? "document" : "image"),
          filename: node.mediaFilename ?? null,
          caption: node.text ? renderVars(node.text, vars, { fileCount, collectedText: curSession.collectedText, now }) : undefined,
          label: `Bot: ${node.label}`.slice(0, 60),
        });
      } else if (node.text?.trim()) {
        outbound.push({
          kind: "text",
          text: renderVars(node.text, vars, { fileCount, collectedText: curSession.collectedText, now }),
          label: `Bot: ${node.label}`.slice(0, 60),
        });
      }
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED" });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, "next"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "send_template") {
      outbound.push({
        kind: "send_template",
        templateName: node.templateName.trim(),
        language: node.language ?? null,
        bodyParams: (node.bodyParams ?? []).map((p) =>
          renderVars(p, vars, { fileCount, collectedText: curSession.collectedText, now }),
        ),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED" });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, "next"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "http_request") {
      const outcome = vars.httpOutcomes?.[node.id];
      if (!outcome && vars.pauseOnHttpRequest) {
        return {
          nextSession: { ...curSession, pendingHttpNodeId: node.id },
          nextExpiresAt: new Date(now.getTime() + 60 * 60_000),
          outbound,
          lastNodeId: node.id,
          persistFields,
          telemetryEvents,
          pendingHttpNode: node,
        };
      }
      const ok = outcome ? outcome.ok : true;
      if (ok && outcome?.saveValue && node.saveField) {
        curSession = {
          ...curSession,
          collectedText: { ...curSession.collectedText, [node.saveField]: outcome.saveValue },
        };
        persistFields.push({
          key: node.saveField,
          value: outcome.saveValue,
          nodeId: node.id,
          inputType: "TEXT",
          overwritePolicy: "ALWAYS_REPLACE",
        });
      }
      telemetryEvents.push({ nodeId: node.id, event: ok ? "NODE_COMPLETED" : "NODE_FAILED" });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, ok ? "success" : "failed"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "cta_url") {
      outbound.push({
        kind: "cta_url",
        body: renderVars(node.body, vars, { fileCount, collectedText: curSession.collectedText, now }),
        footer: node.footer ? renderVars(node.footer, vars, { now }) : null,
        buttonText: node.buttonText.trim().slice(0, FLOW_LIMITS.maxButtonTitleChars),
        url: node.url.trim(),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED" });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, "next"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "action") {
      if (node.actionKind === "tag" && node.value) {
        outbound.push({ kind: "tag", tag: node.value.trim().toLowerCase() });
        if (node.replyText?.trim()) {
          outbound.push({ kind: "text", text: renderVars(node.replyText, vars, { fileCount, collectedText: curSession.collectedText, now }), label: "Bot: Tagged" });
        }
      } else if (node.actionKind === "builtin_catalogue") {
        outbound.push({ kind: "builtin_catalogue" });
      } else if (node.actionKind === "builtin_reorder") {
        outbound.push({ kind: "builtin_reorder" });
      } else if (node.actionKind === "opt_out_offers") {
        outbound.push({ kind: "opt_out", scope: "offers" });
      } else if (node.actionKind === "opt_out_all") {
        outbound.push({ kind: "opt_out", scope: "all" });
      } else if (node.actionKind === "push_sheet" && node.sheetMappings?.length) {
        outbound.push({
          kind: "push_sheet",
          nodeId: node.id,
          mappings: node.sheetMappings,
          requireConsent: Boolean(node.requireConsent),
        });
      }
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED" });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, "next"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "condition") {
      const pass = evalCondition(node, vars, inboundText);
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED", metadata: { branch: pass ? "true" : "false" } });
      const nxt = nextOrPopParent(edgeTarget(graph, node.id, pass ? "true" : "false"), curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "ab_split") {
      const existingChoice = curSession.experimentAssignments?.[node.experimentId];
      const existingVariant = existingChoice ? (node.variants ?? []).find((v) => v.id === existingChoice) : null;
      const chosen =
        existingVariant ??
        pickStickyAbVariant(node.experimentId, node.variants ?? [], vars.experimentSeed || curSession.sessionId);
      if (chosen) {
        curSession = {
          ...curSession,
          experimentAssignments: {
            ...(curSession.experimentAssignments ?? {}),
            [node.experimentId]: chosen.id,
          },
        };
        telemetryEvents.push({
          nodeId: node.id,
          event: "NODE_COMPLETED",
          metadata: { experimentId: node.experimentId, variantId: chosen.id },
        });
        const nxt = nextOrPopParent(edgeTarget(graph, node.id, `var:${chosen.id}`), curSession);
        curSession = nxt.nextSession;
        if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
        curId = nxt.curId;
        continue;
      }
      const fallbackEdge = edgeTarget(graph, node.id, node.variants?.[0] ? `var:${node.variants[0].id}` : "next");
      const nxt = nextOrPopParent(fallbackEdge, curSession);
      curSession = nxt.nextSession;
      if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
      curId = nxt.curId;
      continue;
    }

    if (node.type === "call_flow") {
      const stack = curSession.callStack ?? [];
      const inCycle = stack.some((f) => f.flowId === node.targetFlowId) || curSession.flowId === node.targetFlowId;
      const child = !inCycle && stack.length < FLOW_LIMITS.maxSubflowDepth ? vars.subflowLookup?.(node.targetFlowId) : null;
      if (!child) {
        telemetryEvents.push({ nodeId: node.id, event: "NODE_FAILED", metadata: { reason: inCycle ? "cycle_blocked" : "subflow_unavailable" } });
        const nxt = nextOrPopParent(edgeTarget(graph, node.id, "handoff"), curSession);
        curSession = nxt.nextSession;
        if (nxt.activeFlowName) curFlowName = nxt.activeFlowName;
        curId = nxt.curId;
        continue;
      }
      const clonedChild = structuredClone(child.graph);
      curSession = {
        ...curSession,
        flowId: child.id,
        publishedVersion: child.version,
        graphSnapshot: clonedChild,
        callStack: [
          ...stack,
          {
            flowId: curSession.flowId,
            version: curSession.publishedVersion,
            flowName: curFlowName,
            graphSnapshot: graph,
            returnNodeId: node.id,
            returnHandle: "returned",
          },
        ],
      };
      curFlowName = child.name;
      telemetryEvents.push({ nodeId: node.id, event: "NODE_COMPLETED", metadata: { targetFlowId: child.id, targetVersion: child.version } });
      curId = clonedChild.startNodeId;
      continue;
    }

    if (node.type === "interactive_buttons") {
      const slicedButtons = node.buttons.slice(0, FLOW_LIMITS.maxButtons);
      outbound.push({
        kind: "interactive_buttons",
        header: node.header ? renderVars(node.header, vars, { now }) : null,
        body: renderVars(node.body, vars, { fileCount, now }),
        footer: node.footer ? renderVars(node.footer, vars, { now }) : null,
        buttons: slicedButtons.map((b) => ({
          id: makeFlowChoiceId(curSession.flowId, node.id, b.id),
          title: b.title.slice(0, FLOW_LIMITS.maxButtonTitleChars),
        })),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      const nextSession: FlowSessionState = {
        ...curSession,
        currentNodeId: node.id,
        nodeRetryCount: 0,
        collection: null,
        pendingWaitUntil: null,
        sessionLocale: activeLocale,
        pendingPrompt: {
          promptId: newId(),
          flowSessionId: curSession.sessionId,
          flowVersionId: curSession.publishedVersion,
          nodeId: node.id,
          options: slicedButtons.map((b, i) => ({
            num: String(i + 1),
            id: b.id,
            title: b.title.slice(0, FLOW_LIMITS.maxButtonTitleChars),
            handle: `btn:${b.id}`,
          })),
          expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
          provider: vars.provider ?? "META",
        },
      };
      return { nextSession, nextExpiresAt: new Date(now.getTime() + 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "interactive_list") {
      const slicedRows = node.rows.slice(0, FLOW_LIMITS.maxListRows);
      outbound.push({
        kind: "interactive_list",
        header: node.header ? renderVars(node.header, vars, { now }) : null,
        body: renderVars(node.body, vars, { fileCount, now }),
        footer: node.footer ? renderVars(node.footer, vars, { now }) : null,
        buttonLabel: node.buttonLabel.slice(0, FLOW_LIMITS.maxListButtonChars),
        rows: slicedRows.map((r) => ({
          id: makeFlowChoiceId(curSession.flowId, node.id, r.id),
          title: r.title.slice(0, FLOW_LIMITS.maxListRowTitleChars),
          description: r.description ?? null,
        })),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      const nextSession: FlowSessionState = {
        ...curSession,
        currentNodeId: node.id,
        nodeRetryCount: 0,
        collection: null,
        pendingWaitUntil: null,
        sessionLocale: activeLocale,
        pendingPrompt: {
          promptId: newId(),
          flowSessionId: curSession.sessionId,
          flowVersionId: curSession.publishedVersion,
          nodeId: node.id,
          options: slicedRows.map((r, i) => ({
            num: String(i + 1),
            id: r.id,
            title: r.title.slice(0, FLOW_LIMITS.maxListRowTitleChars),
            handle: `row:${r.id}`,
          })),
          expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
          provider: vars.provider ?? "META",
        },
      };
      return { nextSession, nextExpiresAt: new Date(now.getTime() + 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "collect_input") {
      const ttl = Math.min(Math.max(node.ttlMinutes ?? PRESCRIPTION_COLLECTION_POLICY.ttlMinutes, 5), 120);
      const maxFiles = Math.min(node.maxFiles ?? PRESCRIPTION_COLLECTION_POLICY.maxFiles, PRESCRIPTION_COLLECTION_POLICY.maxFiles);
      const nextSession: FlowSessionState = {
        ...curSession,
        currentNodeId: node.id,
        nodeRetryCount: 0,
        pendingWaitUntil: null,
        sessionLocale: activeLocale,
        collection: {
          collectionId: newId(),
          nodeId: node.id,
          expectedTypes: node.inputKind,
          attachmentRefs: [],
          maxFiles,
          completed: false,
        },
      };
      outbound.push({
        kind: "interactive_buttons",
        body: renderVars(node.promptText, vars, { now }),
        footer: vars.shop.slice(0, FLOW_LIMITS.maxFooterChars),
        buttons: collectActionButtons(nextSession, node, false),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      return { nextSession, nextExpiresAt: new Date(now.getTime() + ttl * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "request_location") {
      outbound.push({
        kind: "request_location",
        body: renderVars(node.promptText, vars, { fileCount, collectedText: curSession.collectedText, now }),
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      const nextSession: FlowSessionState = { ...curSession, currentNodeId: node.id, nodeRetryCount: 0, collection: null, pendingWaitUntil: null, sessionLocale: activeLocale };
      return { nextSession, nextExpiresAt: new Date(now.getTime() + 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "whatsapp_flow") {
      const flowToken = vars.flowTokenIssuer
        ? vars.flowTokenIssuer(node.id, curSession)
        : `sim_${curSession.sessionId}_${node.id}`;
      outbound.push({
        kind: "whatsapp_flow",
        body: renderVars(node.body, vars, { fileCount, collectedText: curSession.collectedText, now }),
        footer: node.footer ? renderVars(node.footer, vars, { now }) : null,
        metaFlowId: node.metaFlowId.trim(),
        ctaText: node.ctaText.trim().slice(0, 30),
        initialScreen: node.initialScreen ?? "START",
        flowToken,
        nodeId: node.id,
        label: `Bot: ${node.label}`.slice(0, 60),
      });
      const nextSession: FlowSessionState = { ...curSession, currentNodeId: node.id, nodeRetryCount: 0, collection: null, pendingWaitUntil: null, sessionLocale: activeLocale };
      return { nextSession, nextExpiresAt: new Date(now.getTime() + 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "wait") {
      const delayMinutes = Math.min(10080, Math.max(1, Math.round(node.delayMinutes || 60)));
      const waitUntil = new Date(now.getTime() + delayMinutes * 60_000);
      outbound.push({
        kind: "schedule_wait",
        nodeId: node.id,
        delayMinutes,
        targetNodeId: edgeTarget(graph, node.id, "resumed"),
      });
      const nextSession: FlowSessionState = {
        ...curSession,
        currentNodeId: node.id,
        nodeRetryCount: 0,
        collection: null,
        pendingWaitUntil: waitUntil.toISOString(),
        sessionLocale: activeLocale,
      };
      return { nextSession, nextExpiresAt: new Date(waitUntil.getTime() + 24 * 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "ai_agent") {
      if (node.welcomePrompt?.trim()) {
        outbound.push({
          kind: "text",
          text: renderVars(node.welcomePrompt, vars, { fileCount, collectedText: curSession.collectedText, now }),
          label: `Bot: ${node.label}`.slice(0, 60),
        });
      }
      const nextSession: FlowSessionState = {
        ...curSession,
        currentNodeId: node.id,
        nodeRetryCount: 0,
        aiTurns: 0,
        collection: null,
        pendingWaitUntil: null,
        sessionLocale: activeLocale,
      };
      return { nextSession, nextExpiresAt: new Date(now.getTime() + 60 * 60_000), outbound, lastNodeId: node.id, persistFields, telemetryEvents };
    }

    if (node.type === "handoff") {
      if (node.applyTag) {
        outbound.push({ kind: "tag", tag: node.applyTag.trim().toLowerCase() });
      }
      const renderedReply = renderVars(node.replyText, vars, { fileCount, collectedText: curSession.collectedText, now });
      outbound.push({
        kind: "text",
        text: renderedReply,
        label: "Handed to staff",
      });
      const reasonCode: BotHandoffContext["reason"] =
        fileCount > 0 ? "DOCUMENT_COLLECTION_COMPLETE" : "CUSTOMER_REQUESTED_AGENT";
      const handoffContext = buildHandoffContext(
        curSession,
        node.id,
        reasonCode,
        `Flow "${curFlowName}" handed off (${node.label}).`,
        curFlowName,
        now,
      );
      outbound.push({
        kind: "handoff",
        pauseMinutes: node.pauseMinutes === undefined ? 1440 : node.pauseMinutes,
        reason: `Flow: ${node.label}`,
        applyTag: node.applyTag ?? null,
        handoffContext,
      });
      telemetryEvents.push({ nodeId: node.id, event: "HANDOFF" });
      return { nextSession: null, nextExpiresAt: null, outbound, lastNodeId: node.id, handoffContext, persistFields, telemetryEvents };
    }
  }

  telemetryEvents.push({ nodeId: lastNodeId || startAtNodeId || "end", event: "FLOW_COMPLETED" });
  return { nextSession: null, nextExpiresAt: null, outbound, lastNodeId, persistFields, telemetryEvents };
}

function handleWaitingNodeReply(
  rawNode: BotNode,
  session: FlowSessionState,
  inbound: FlowInboundEvent,
  vars: FlowContextVars,
  now: Date,
  aiResolution?: AiResolutionInput | null,
  flowName = "Chatbot Flow",
): StepResult {
  const activeLocale = vars.locale || session.sessionLocale || "en-IN";
  const defaultLocale = vars.defaultLocale || "en-IN";
  const node = applyNodeTranslation(rawNode, activeLocale, defaultLocale, session.graphSnapshot.translations);
  const payload = parseFlowPayload(inbound.buttonPayload);

  if (node.type === "interactive_buttons" || node.type === "interactive_list") {
    let matchedHandle: string | null = null;
    if (payload?.kind === "node_choice" && payload.flowId === session.flowId && payload.nodeId === node.id) {
      matchedHandle = node.type === "interactive_buttons" ? `btn:${payload.choiceId}` : `row:${payload.choiceId}`;
    } else if (inbound.kind === "text") {
      if (session.pendingPrompt) {
        const promptCheck = matchPendingPromptReply(
          inbound.text,
          session.pendingPrompt,
          { sessionId: session.sessionId, publishedVersion: session.publishedVersion, nodeId: node.id },
          now,
        );
        if (promptCheck.status === "expired") {
          return {
            status: "handled",
            nextSession: null,
            nextExpiresAt: null,
            outbound: [
              {
                kind: "text",
                text: "That menu timed out. Reply Hi or your keyword anytime to open a fresh menu.",
                label: "Menu expired",
              },
            ],
            lastNodeId: node.id,
            summary: "Expired interactive prompt prevented stale numeric selection",
          };
        }
        if (promptCheck.status === "matched") {
          matchedHandle = promptCheck.handle;
        }
      }
      if (!matchedHandle) {
        const norm = normalizeChatText(inbound.text);
        if (node.type === "interactive_buttons") {
          const origButtons = rawNode.type === "interactive_buttons" ? rawNode.buttons : node.buttons;
          const hit = node.buttons.find(
            (b, i) =>
              normalizeChatText(b.title) === norm ||
              normalizeChatText(origButtons[i]?.title ?? "") === norm ||
              (!session.pendingPrompt && norm === String(i + 1)),
          );
          if (hit) matchedHandle = `btn:${hit.id}`;
        } else {
          const origRows = rawNode.type === "interactive_list" ? rawNode.rows : node.rows;
          const hit = node.rows.find(
            (r, i) =>
              normalizeChatText(r.title) === norm ||
              normalizeChatText(origRows[i]?.title ?? "") === norm ||
              (!session.pendingPrompt && norm === String(i + 1)),
          );
          if (hit) matchedHandle = `row:${hit.id}`;
        }
      }
    }
    if (!matchedHandle) {
      return { status: "not_matched", nextSession: null, nextExpiresAt: null, outbound: [], lastNodeId: node.id, summary: "Unrelated message cleared menu" };
    }
    const targetId = edgeTarget(session.graphSnapshot, node.id, matchedHandle);
    const adv = advanceFromNode(targetId, { ...session, pendingPrompt: null }, vars, inbound.text, now, flowName);
    return {
      status: "handled",
      nextSession: adv.nextSession,
      nextExpiresAt: adv.nextExpiresAt,
      outbound: adv.outbound,
      lastNodeId: adv.lastNodeId ?? node.id,
      summary: `Selected ${matchedHandle} on ${node.id}`,
      persistFields: adv.persistFields,
      handoffContext: adv.handoffContext,
      pendingHttpNode: adv.pendingHttpNode,
      telemetryEvents: [
        { nodeId: node.id, event: "BUTTON_SELECTED", metadata: { handle: matchedHandle } },
        { nodeId: node.id, event: "NODE_COMPLETED" },
        ...adv.telemetryEvents,
      ],
    };
  }

  if (node.type === "collect_input") {
    const ttl = Math.min(Math.max(node.ttlMinutes ?? PRESCRIPTION_COLLECTION_POLICY.ttlMinutes, 5), 120);
    const collection = session.collection ?? {
      collectionId: newId(),
      nodeId: node.id,
      expectedTypes: node.inputKind,
      attachmentRefs: [],
      maxFiles: Math.min(node.maxFiles ?? PRESCRIPTION_COLLECTION_POLICY.maxFiles, PRESCRIPTION_COLLECTION_POLICY.maxFiles),
      completed: false,
    };

    if (payload?.kind === "collect_cancel") {
      const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
      const adv = advanceFromNode(cancelTarget, { ...session, collection }, vars, inbound.text, now, flowName);
      return { status: "handled", nextSession: adv.nextSession, nextExpiresAt: adv.nextExpiresAt, outbound: adv.outbound, lastNodeId: adv.lastNodeId ?? node.id, summary: "Input collection cancelled to staff" };
    }

    if (payload?.kind === "collect_done") {
      if (collection.attachmentRefs.length > 0) {
        const completedSession: FlowSessionState = { ...session, collection: { ...collection, completed: true } };
        const outbound: OutboundAction[] = node.applyTag ? [{ kind: "tag", tag: node.applyTag.trim().toLowerCase() }] : [];
        const adv = advanceFromNode(edgeTarget(session.graphSnapshot, node.id, "success"), completedSession, vars, inbound.text, now, flowName);
        return {
          status: "handled",
          nextSession: adv.nextSession,
          nextExpiresAt: adv.nextExpiresAt,
          outbound: [...outbound, ...adv.outbound],
          lastNodeId: adv.lastNodeId ?? node.id,
          summary: `Completed multi-file upload (${collection.attachmentRefs.length})`,
          persistFields: adv.persistFields,
          handoffContext: adv.handoffContext,
          pendingHttpNode: adv.pendingHttpNode,
          telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
        };
      }
      const nextRetry = session.nodeRetryCount + 1;
      const updated: FlowSessionState = { ...session, nodeRetryCount: nextRetry, collection };
      return {
        status: "handled",
        nextSession: updated,
        nextExpiresAt: new Date(now.getTime() + ttl * 60_000),
        outbound: [
          {
            kind: "interactive_buttons",
            body: renderVars(node.invalidRetryText || "Please attach at least one file before tapping Done.", vars),
            buttons: collectActionButtons(updated, node, false),
            label: "Bot: File required",
          },
        ],
        lastNodeId: node.id,
        summary: "Tapped Done before attaching any file",
      };
    }

    // Text input mode (with optional deterministic global type validation + allowlisted field capture)
    if (node.inputKind === "text" || node.inputKind === "any") {
      const cleaned = inbound.text.trim().slice(0, 500);
      if (cleaned && (node.inputKind === "any" || inbound.kind === "text")) {
        const expectedType = node.inputType ?? "TEXT";
        const checked = validateCapturedFieldValue(expectedType, cleaned, { countryCode: vars.countryCode });
        if (!checked.ok) {
          const maxRetries = node.maxInvalidRetries ?? PRESCRIPTION_COLLECTION_POLICY.maxInvalidInputRetries;
          const nextRetry = session.nodeRetryCount + 1;
          if (nextRetry <= maxRetries) {
            const updated: FlowSessionState = { ...session, nodeRetryCount: nextRetry, collection };
            return {
              status: "handled",
              nextSession: updated,
              nextExpiresAt: new Date(now.getTime() + ttl * 60_000),
              outbound: [
                {
                  kind: "interactive_buttons",
                  body: renderVars(node.invalidRetryText || checked.hint, vars, { now }),
                  buttons: collectActionButtons(updated, node, false),
                  label: "Bot: Invalid input retry",
                },
              ],
              lastNodeId: node.id,
              summary: `Invalid ${expectedType} format retry ${nextRetry}/${maxRetries}`,
              telemetryEvents: [{ nodeId: node.id, event: "VALIDATION_FAILED", metadata: { expectedType } }],
            };
          }
          const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
          if (cancelTarget) {
            const adv = advanceFromNode(cancelTarget, { ...session, collection }, vars, inbound.text, now, flowName);
            return {
              status: "handled",
              nextSession: adv.nextSession,
              nextExpiresAt: adv.nextExpiresAt,
              outbound: adv.outbound,
              lastNodeId: adv.lastNodeId ?? node.id,
              summary: "Text validation retries exhausted -> handoff",
              handoffContext: adv.handoffContext,
              telemetryEvents: [{ nodeId: node.id, event: "VALIDATION_FAILED" }, ...adv.telemetryEvents],
            };
          }
        } else {
          const storageKey = node.saveField || node.id;
          const collectedText = { ...session.collectedText, [storageKey]: checked.normalized };
          const persistFields: PersistFieldCapture[] = node.saveField
            ? [{
                key: node.saveField,
                value: checked.normalized,
                nodeId: node.id,
                inputType: expectedType,
                overwritePolicy: node.overwritePolicy ?? undefined,
              }]
            : [];
          const outbound: OutboundAction[] = node.applyTag ? [{ kind: "tag", tag: node.applyTag.trim().toLowerCase() }] : [];
          const adv = advanceFromNode(edgeTarget(session.graphSnapshot, node.id, "success"), { ...session, collectedText }, vars, inbound.text, now, flowName);
          return {
            status: "handled",
            nextSession: adv.nextSession,
            nextExpiresAt: adv.nextExpiresAt,
            outbound: [...outbound, ...adv.outbound],
            lastNodeId: adv.lastNodeId ?? node.id,
            summary: node.saveField ? `Captured ${node.saveField}` : "Collected text input",
            persistFields: [...persistFields, ...adv.persistFields],
            handoffContext: adv.handoffContext,
            pendingHttpNode: adv.pendingHttpNode,
            telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
          };
        }
      }
    }

    // Media / Document / Image collection mode (supports multi-page prescriptions)
    if (node.inputKind === "media" || node.inputKind === "document" || node.inputKind === "image") {
      if (isAcceptedMedia(node, inbound) && inbound.media) {
        if (collection.attachmentRefs.some((a) => a.providerMessageId === inbound.providerMessageId)) {
          return { status: "duplicate", nextSession: session, nextExpiresAt: new Date(now.getTime() + ttl * 60_000), outbound: [], lastNodeId: node.id, summary: "Duplicate media event skipped" };
        }
        const refKind: "image" | "document" | "media" =
          inbound.media.type === "document" ? "document" : inbound.media.type === "image" ? "image" : "media";
        const nextRefs = [
          ...collection.attachmentRefs,
          {
            providerMessageId: inbound.providerMessageId,
            mediaId: inbound.media.id,
            mimeType: inbound.media.mimeType || (refKind === "document" ? "application/pdf" : "image/jpeg"),
            kind: refKind,
            receivedAt: now.toISOString(),
          },
        ];
        const allowMulti = node.allowMultiple !== false && collection.maxFiles > 1;
        const nextCollection = { ...collection, attachmentRefs: nextRefs };

        if (!allowMulti || nextRefs.length >= collection.maxFiles) {
          const outbound: OutboundAction[] = node.applyTag ? [{ kind: "tag", tag: node.applyTag.trim().toLowerCase() }] : [];
          const adv = advanceFromNode(
            edgeTarget(session.graphSnapshot, node.id, "success"),
            { ...session, collection: { ...nextCollection, completed: true } },
            vars,
            inbound.text,
            now,
          );
          return {
            status: "handled",
            nextSession: adv.nextSession,
            nextExpiresAt: adv.nextExpiresAt,
            outbound: [...outbound, ...adv.outbound],
            lastNodeId: adv.lastNodeId ?? node.id,
            summary: `Collected ${nextRefs.length} file(s) and completed upload`,
            handoffContext: adv.handoffContext,
            telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
          };
        }

        const updated: FlowSessionState = { ...session, collection: nextCollection };
        return {
          status: "handled",
          nextSession: updated,
          nextExpiresAt: new Date(now.getTime() + ttl * 60_000),
          outbound: [
            {
              kind: "interactive_buttons",
              body: `Received file ${nextRefs.length} of up to ${collection.maxFiles}. Send another page if needed, or tap *${node.doneButtonTitle?.trim() || "Done, Submit"}*.`,
              footer: vars.shop.slice(0, FLOW_LIMITS.maxFooterChars),
              buttons: collectActionButtons(updated, node, true),
              label: "Bot: File page added",
            },
          ],
          lastNodeId: node.id,
          summary: `Collected attachment ${nextRefs.length}/${collection.maxFiles}`,
        };
      }

      // Invalid input retry (must NOT wipe previously uploaded pages)
      const maxRetries = node.maxInvalidRetries ?? PRESCRIPTION_COLLECTION_POLICY.maxInvalidInputRetries;
      const nextRetry = session.nodeRetryCount + 1;
      if (nextRetry <= maxRetries) {
        const updated: FlowSessionState = { ...session, nodeRetryCount: nextRetry, collection };
        const fallbackRetry =
          "Please send a photo or PDF document right here, or tap *Talk to Staff* if you need assistance.";
        return {
          status: "handled",
          nextSession: updated,
          nextExpiresAt: new Date(now.getTime() + ttl * 60_000),
          outbound: [
            {
              kind: "interactive_buttons",
              body: renderVars(node.invalidRetryText || fallbackRetry, vars, { fileCount: collection.attachmentRefs.length }),
              buttons: collectActionButtons(updated, node, collection.attachmentRefs.length > 0),
              label: "Bot: Input retry",
            },
          ],
          lastNodeId: node.id,
          summary: `Invalid input retry ${nextRetry}/${maxRetries}`,
        };
      }

      // Max retries exceeded -> cleanly hand off via cancel edge or staff pause
      const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
      if (cancelTarget) {
        const adv = advanceFromNode(cancelTarget, { ...session, collection }, vars, inbound.text, now, flowName);
        return {
          status: "handled",
          nextSession: adv.nextSession,
          nextExpiresAt: adv.nextExpiresAt,
          outbound: adv.outbound,
          lastNodeId: adv.lastNodeId ?? node.id,
          summary: "Input retries exhausted -> handoff",
        };
      }
      return {
        status: "handled",
        nextSession: null,
        nextExpiresAt: null,
        outbound: [
          {
            kind: "text",
            text: `Thanks ${vars.name ? vars.name.split(/\s+/)[0] : ""}! Our ${vars.shop} team will review your message and help you here shortly.`,
            label: "Handed to staff",
          },
          {
            kind: "handoff",
            pauseMinutes: 1440,
            reason: "Flow input retries exhausted",
            applyTag: "needs-staff",
            handoffContext: buildHandoffContext(
              session,
              node.id,
              "RETRY_LIMIT_REACHED",
              `Flow input retries reached on step "${node.label}".`,
              flowName,
              now,
            ),
          },
        ],
        lastNodeId: node.id,
        summary: "Input retries exhausted -> default staff handoff",
      };
    }
  }

  if (node.type === "ai_agent") {
    const curTurns = session.aiTurns ?? 0;
    const nextTurnCount = curTurns + 1;
    const maxTurns = Math.min(4, Math.max(1, node.maxAiTurns || 3));
    const humanRequested =
      inbound.kind === "text" &&
      /\b(human|agent|staff|representative|support\s*team|real\s*person|talk\s+to\s+(?:a\s+)?(?:human|staff|person))\b|மனிதர்|ஸ்டாஃப்/i.test(
        inbound.text,
      );

    let exitHandle: string | null = humanRequested ? "handoff" : (aiResolution?.selectedExitHandle ?? null);
    if (!exitHandle && (curTurns >= maxTurns || !aiResolution?.answerText?.trim() || aiResolution.grounded === false)) {
      exitHandle = edgeTarget(session.graphSnapshot, node.id, "handoff") ? "handoff" : "fallback";
    }

    if (exitHandle) {
      const targetId =
        edgeTarget(session.graphSnapshot, node.id, exitHandle) ??
        edgeTarget(session.graphSnapshot, node.id, "handoff") ??
        edgeTarget(session.graphSnapshot, node.id, "fallback");
      if (targetId) {
        const adv = advanceFromNode(targetId, { ...session, aiTurns: nextTurnCount }, vars, inbound.text, now, flowName);
        return {
          status: "handled",
          nextSession: adv.nextSession,
          nextExpiresAt: adv.nextExpiresAt,
          outbound: adv.outbound,
          lastNodeId: adv.lastNodeId ?? node.id,
          summary: aiResolution?.handoffReason || `AI agent routed to ${exitHandle}`,
          persistFields: adv.persistFields,
          handoffContext: adv.handoffContext,
          pendingHttpNode: adv.pendingHttpNode,
          telemetryEvents: [
            { nodeId: node.id, event: "NODE_COMPLETED", metadata: { exitHandle } },
            ...adv.telemetryEvents,
          ],
        };
      }
      return {
        status: "handled",
        nextSession: null,
        nextExpiresAt: null,
        outbound: [
          {
            kind: "text",
            text: `Thanks ${vars.name ? vars.name.split(/\s+/)[0] : "there"}! Our ${vars.shop} team will follow up with you shortly.`,
            label: "Handed to staff",
          },
          {
            kind: "handoff",
            pauseMinutes: 1440,
            reason: aiResolution?.handoffReason || "AI agent escalated to staff",
            applyTag: "needs-staff",
            handoffContext: buildHandoffContext(
              { ...session, aiTurns: nextTurnCount },
              node.id,
              "CUSTOMER_REQUESTED_AGENT",
              aiResolution?.handoffReason || `AI step "${node.label}" escalated to staff.`,
              flowName,
              now,
            ),
          },
        ],
        lastNodeId: node.id,
        summary: aiResolution?.handoffReason || "AI agent escalated to staff",
        telemetryEvents: [{ nodeId: node.id, event: "HANDOFF" }],
      };
    }

    const answer = aiResolution!.answerText!.trim().slice(0, 900);
    return {
      status: "handled",
      nextSession: {
        ...session,
        currentNodeId: node.id,
        aiTurns: nextTurnCount,
        nodeRetryCount: 0,
        sessionLocale: activeLocale,
      },
      nextExpiresAt: new Date(now.getTime() + 60 * 60_000),
      outbound: [{ kind: "text", text: answer, label: `Bot: ${node.label}`.slice(0, 60) }],
      lastNodeId: node.id,
      summary: `AI turn ${nextTurnCount}/${maxTurns} answered cleanly`,
      telemetryEvents: [{ nodeId: node.id, event: "NODE_ENTERED", metadata: { aiTurn: nextTurnCount } }],
    };
  }

  if (node.type === "request_location") {
    const loc = inbound.location;
    const validLatLng =
      loc != null &&
      Number.isFinite(loc.latitude) &&
      loc.latitude >= -90 &&
      loc.latitude <= 90 &&
      Number.isFinite(loc.longitude) &&
      loc.longitude >= -180 &&
      loc.longitude <= 180;

    if (validLatLng && loc) {
      const formatted = [loc.name, loc.address].filter(Boolean).join(", ");
      const coordText = formatted
        ? `${formatted} (${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)})`
        : `${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}`;
      const fieldKey = node.saveField?.trim() || "location_coords";
      const nextSession: FlowSessionState = {
        ...session,
        collectedLocation: { latitude: loc.latitude, longitude: loc.longitude, name: loc.name ?? null, address: loc.address ?? null },
        collectedText: { ...session.collectedText, [fieldKey]: coordText },
      };
      const targetId = edgeTarget(session.graphSnapshot, node.id, "success");
      const adv = advanceFromNode(targetId, nextSession, vars, coordText, now, flowName);
      return {
        status: "handled",
        nextSession: adv.nextSession,
        nextExpiresAt: adv.nextExpiresAt,
        outbound: [...(node.applyTag ? [{ kind: "tag" as const, tag: node.applyTag.trim().toLowerCase() }] : []), ...adv.outbound],
        lastNodeId: adv.lastNodeId ?? node.id,
        summary: `Location received (${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)})`,
        persistFields: [
          ...(node.saveField ? [{ key: node.saveField, value: coordText, nodeId: node.id, inputType: "TEXT" as const }] : []),
          ...adv.persistFields,
        ],
        handoffContext: adv.handoffContext,
        pendingHttpNode: adv.pendingHttpNode,
        telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
      };
    }

    const norm = normalizeChatText(inbound.text);
    if (norm === "cancel" || norm === "staff" || /\b(talk\s+to\s+staff|cancel|stop)\b/i.test(inbound.text)) {
      const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
      const adv = advanceFromNode(cancelTarget, session, vars, inbound.text, now, flowName);
      return {
        status: "handled",
        nextSession: adv.nextSession,
        nextExpiresAt: adv.nextExpiresAt,
        outbound: adv.outbound,
        lastNodeId: adv.lastNodeId ?? node.id,
        summary: "Customer cancelled location share",
        handoffContext: adv.handoffContext,
        pendingHttpNode: adv.pendingHttpNode,
        telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
      };
    }

    const retry = session.nodeRetryCount + 1;
    if (retry <= 2) {
      return {
        status: "handled",
        nextSession: { ...session, nodeRetryCount: retry },
        nextExpiresAt: new Date(now.getTime() + 60 * 60_000),
        outbound: [
          {
            kind: "request_location",
            body: node.invalidRetryText?.trim() || "Please tap the 'Send location' button so we receive your map pin.",
            label: `Bot: ${node.label}`.slice(0, 60),
          },
        ],
        lastNodeId: node.id,
        summary: `Re-prompted location share (${retry}/2)`,
        telemetryEvents: [{ nodeId: node.id, event: "VALIDATION_FAILED" }],
      };
    }
    const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
    const adv = advanceFromNode(cancelTarget, session, vars, inbound.text, now, flowName);
    return {
      status: "handled",
      nextSession: adv.nextSession,
      nextExpiresAt: adv.nextExpiresAt,
      outbound: adv.outbound,
      lastNodeId: adv.lastNodeId ?? node.id,
      summary: "Location retries exhausted",
      handoffContext: adv.handoffContext,
      pendingHttpNode: adv.pendingHttpNode,
      telemetryEvents: [{ nodeId: node.id, event: "NODE_FAILED" }, ...adv.telemetryEvents],
    };
  }

  if (node.type === "whatsapp_flow") {
    const fr = inbound.flowReply;
    const validSessionMatch =
      fr &&
      fr.responseJson &&
      (!fr.verifiedSessionId || fr.verifiedSessionId === session.sessionId) &&
      (!fr.verifiedNodeId || fr.verifiedNodeId === node.id);

    if (validSessionMatch && fr) {
      const fieldKey = node.saveField?.trim() || node.id;
      let summaryVal = fr.responseJson.slice(0, 400);
      try {
        const obj = JSON.parse(fr.responseJson) as Record<string, unknown>;
        const entries = Object.entries(obj)
          .filter(([k]) => k !== "flow_token")
          .slice(0, 8)
          .map(([k, v]) => `${k}: ${String(v)}`);
        if (entries.length) summaryVal = entries.join(" · ").slice(0, 400);
      } catch {}

      const nextSession: FlowSessionState = {
        ...session,
        collectedText: { ...session.collectedText, [fieldKey]: summaryVal },
      };
      const targetId = edgeTarget(session.graphSnapshot, node.id, "submitted");
      const adv = advanceFromNode(targetId, nextSession, vars, summaryVal, now, flowName);
      return {
        status: "handled",
        nextSession: adv.nextSession,
        nextExpiresAt: adv.nextExpiresAt,
        outbound: adv.outbound,
        lastNodeId: adv.lastNodeId ?? node.id,
        summary: `WhatsApp Flow "${node.label}" submitted`,
        persistFields: [
          ...(node.saveField ? [{ key: node.saveField, value: summaryVal, nodeId: node.id, inputType: "TEXT" as const }] : []),
          ...adv.persistFields,
        ],
        handoffContext: adv.handoffContext,
        pendingHttpNode: adv.pendingHttpNode,
        telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
      };
    }

    const norm = normalizeChatText(inbound.text);
    if (norm === "cancel" || norm === "staff") {
      const cancelTarget = edgeTarget(session.graphSnapshot, node.id, "cancel");
      const adv = advanceFromNode(cancelTarget, session, vars, inbound.text, now, flowName);
      return {
        status: "handled",
        nextSession: adv.nextSession,
        nextExpiresAt: adv.nextExpiresAt,
        outbound: adv.outbound,
        lastNodeId: adv.lastNodeId ?? node.id,
        summary: "WhatsApp Flow cancelled by customer",
        handoffContext: adv.handoffContext,
        pendingHttpNode: adv.pendingHttpNode,
        telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
      };
    }
    return { status: "not_matched", nextSession: null, nextExpiresAt: null, outbound: [], lastNodeId: node.id, summary: "Unrelated reply exited WhatsApp Flow wait" };
  }

  if (node.type === "wait") {
    if (inbound.timerResumed) {
      const targetId = edgeTarget(session.graphSnapshot, node.id, "resumed");
      const adv = advanceFromNode(targetId, { ...session, pendingWaitUntil: null }, vars, inbound.text, now, flowName);
      return {
        status: "handled",
        nextSession: adv.nextSession,
        nextExpiresAt: adv.nextExpiresAt,
        outbound: adv.outbound,
        lastNodeId: adv.lastNodeId ?? node.id,
        summary: "Wait delay resumed",
        persistFields: adv.persistFields,
        handoffContext: adv.handoffContext,
        pendingHttpNode: adv.pendingHttpNode,
        telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
      };
    }
    return {
      status: "not_matched",
      nextSession: null,
      nextExpiresAt: null,
      outbound: [],
      lastNodeId: node.id,
      summary: "Customer replied during delay; wait timer cancelled",
    };
  }

  return { status: "not_matched", nextSession: null, nextExpiresAt: null, outbound: [], lastNodeId: node.id, summary: "Unsupported wait node" };
}

/** Resumes a paused async `wait` node once its durable BotScheduledJob fires (V3-C). */
export function resumeWaitStep(opts: {
  flowName: string;
  activeSession: FlowSessionState;
  vars: FlowContextVars;
  now?: Date;
}): StepResult {
  const now = opts.now ?? new Date();
  const node = opts.activeSession.graphSnapshot.nodes.find((n) => n.id === opts.activeSession.currentNodeId);
  if (!node || node.type !== "wait") {
    return { status: "not_matched", nextSession: null, nextExpiresAt: null, outbound: [], lastNodeId: null, summary: "Session is not parked on a wait step" };
  }
  const targetId = edgeTarget(opts.activeSession.graphSnapshot, node.id, "resumed");
  const adv = advanceFromNode(targetId, { ...opts.activeSession, pendingWaitUntil: null }, opts.vars, "", now, opts.flowName);
  return {
    status: "handled",
    nextSession: adv.nextSession,
    nextExpiresAt: adv.nextExpiresAt,
    outbound: adv.outbound,
    lastNodeId: adv.lastNodeId ?? node.id,
    summary: `Wait step "${node.label}" resumed cleanly`,
    persistFields: adv.persistFields,
    handoffContext: adv.handoffContext,
    pendingHttpNode: adv.pendingHttpNode,
    telemetryEvents: [{ nodeId: node.id, event: "NODE_COMPLETED" }, ...adv.telemetryEvents],
  };
}

/**
 * Pure execution step for either a brand-new triggered flow OR continuation of a locked active session.
 */
export function stepFlowGraph(opts: {
  flow: { id: string; version: number; name: string; graph: BotGraphV1 };
  activeSession: FlowSessionState | null;
  inbound: FlowInboundEvent;
  vars: FlowContextVars;
  aiResolution?: AiResolutionInput | null;
  now?: Date;
}): StepResult {
  const now = opts.now ?? new Date();
  const { inbound, vars } = opts;

  if (opts.activeSession) {
    const prev = opts.activeSession;
    if (prev.lastProcessedInbound) {
      if (prev.lastProcessedInbound.providerMessageId === inbound.providerMessageId) {
        return { status: "duplicate", nextSession: prev, nextExpiresAt: null, outbound: [], lastNodeId: prev.currentNodeId, summary: "Duplicate inbound message id" };
      }
      if (inbound.providerTimestamp > 0 && inbound.providerTimestamp < prev.lastProcessedInbound.providerTimestamp) {
        return { status: "stale_ignored", nextSession: prev, nextExpiresAt: null, outbound: [], lastNodeId: prev.currentNodeId, summary: "Stale out-of-order inbound timestamp ignored" };
      }
    }
    const stamp = {
      providerMessageId: inbound.providerMessageId,
      providerTimestamp: inbound.providerTimestamp || Math.floor(now.getTime() / 1000),
      receivedAt: now.toISOString(),
    };
    const waitingNode = prev.graphSnapshot.nodes.find((n) => n.id === prev.currentNodeId);
    if (!waitingNode) {
      return { status: "not_matched", nextSession: null, nextExpiresAt: null, outbound: [], lastNodeId: null, summary: "Missing node in snapshot" };
    }
    const res = handleWaitingNodeReply(waitingNode, { ...prev, lastProcessedInbound: stamp }, inbound, vars, now, opts.aiResolution, opts.flow.name);
    if (res.nextSession) {
      res.nextSession = { ...res.nextSession, lastProcessedInbound: stamp };
    }
    const hAct = res.outbound.find((a): a is Extract<OutboundAction, { kind: "handoff" }> => a.kind === "handoff");
    if (hAct?.handoffContext) {
      res.handoffContext = { ...hAct.handoffContext, flowName: opts.flow.name };
    }
    return res;
  }

  // Starting a fresh session with an immutable deep-cloned snapshot of publishedGraph
  const cloned = structuredClone(opts.flow.graph);
  const freshSession: FlowSessionState = {
    schemaVersion: 1,
    sessionId: newId(),
    flowId: opts.flow.id,
    publishedVersion: opts.flow.version,
    graphSnapshot: cloned,
    currentNodeId: cloned.startNodeId,
    nodeRetryCount: 0,
    lastProcessedInbound: {
      providerMessageId: inbound.providerMessageId,
      providerTimestamp: inbound.providerTimestamp || Math.floor(now.getTime() / 1000),
      receivedAt: now.toISOString(),
    },
    collectedText: {},
    collection: null,
  };

  // Support deep-link button click on a published flow's interactive node directly (e.g. customer tapped an older menu button!)
  const payload = parseFlowPayload(inbound.buttonPayload);
  if (payload?.kind === "node_choice" && payload.flowId === opts.flow.id) {
    const srcNode = cloned.nodes.find((n) => n.id === payload.nodeId);
    if (srcNode && (srcNode.type === "interactive_buttons" || srcNode.type === "interactive_list")) {
      const handle = srcNode.type === "interactive_buttons" ? `btn:${payload.choiceId}` : `row:${payload.choiceId}`;
      const target = edgeTarget(cloned, srcNode.id, handle);
      if (target) {
        const adv = advanceFromNode(target, freshSession, vars, inbound.text, now, opts.flow.name);
        return {
          status: "handled",
          nextSession: adv.nextSession,
          nextExpiresAt: adv.nextExpiresAt,
          outbound: adv.outbound,
          lastNodeId: adv.lastNodeId ?? srcNode.id,
          summary: `Started flow via menu button ${payload.choiceId}`,
          persistFields: adv.persistFields,
          handoffContext: adv.handoffContext,
          pendingHttpNode: adv.pendingHttpNode,
          telemetryEvents: [{ nodeId: srcNode.id, event: "BUTTON_SELECTED" }, ...adv.telemetryEvents],
        };
      }
    }
  }

  const adv = advanceFromNode(cloned.startNodeId, freshSession, vars, inbound.text, now, opts.flow.name);
  return {
    status: "handled",
    nextSession: adv.nextSession,
    nextExpiresAt: adv.nextExpiresAt,
    outbound: adv.outbound,
    lastNodeId: adv.lastNodeId ?? cloned.startNodeId,
    summary: `Started flow "${opts.flow.name}"`,
    persistFields: adv.persistFields,
    handoffContext: adv.handoffContext,
    pendingHttpNode: adv.pendingHttpNode,
    telemetryEvents: adv.telemetryEvents,
  };
}

export type SimulateSequenceInput = {
  kind: "text" | "button" | "media";
  text: string;
  buttonPayload?: string | null;
  media?: { id: string; type: string; mimeType?: string } | null;
  location?: { latitude: number; longitude: number; name?: string | null; address?: string | null } | null;
  flowReply?: { flowToken?: string | null; responseJson: string; verifiedClientId?: string | null; verifiedSessionId?: string | null; verifiedNodeId?: string | null } | null;
  timerResumed?: boolean;
};

/**
 * Pure simulation helper for Dashboard Flow Builder Preview & unit testing.
 * Runs sequential simulated customer inputs through stepFlowGraph without touching DB or Meta.
 */
export function simulateFlowSequence(opts: {
  flowId?: string;
  flowName?: string;
  graph: BotGraphV1;
  vars: FlowContextVars;
  inputs: SimulateSequenceInput[];
}): {
  turn: number;
  input: string;
  status: StepResult["status"];
  outbound: OutboundAction[];
  waitingAtNodeId: string | null;
  lastNodeId: string | null;
  summary: string;
  trace: { nodeId: string; event: string }[];
}[] {
  const flowId = opts.flowId ?? "sim-flow";
  const flowName = opts.flowName ?? "Simulator";
  let session: FlowSessionState | null = null;
  const results: {
    turn: number;
    input: string;
    status: StepResult["status"];
    outbound: OutboundAction[];
    waitingAtNodeId: string | null;
    lastNodeId: string | null;
    summary: string;
    trace: { nodeId: string; event: string }[];
  }[] = [];

  for (let i = 0; i < opts.inputs.length; i++) {
    const inp = opts.inputs[i];
    const waitingNode = session?.graphSnapshot.nodes.find((n) => n.id === session?.currentNodeId);
    const simAi =
      waitingNode?.type === "ai_agent"
        ? { answerText: "Here is the verified detail from your workspace knowledge base.", grounded: true }
        : null;
    const res = stepFlowGraph({
      flow: { id: flowId, version: 1, name: flowName, graph: opts.graph },
      activeSession: session,
      inbound: {
        providerMessageId: `sim-msg-${i + 1}`,
        providerTimestamp: 1700000000 + i * 10,
        kind: inp.kind,
        text: inp.text,
        buttonPayload: inp.buttonPayload ?? null,
        media: inp.media ?? null,
        location: inp.location ?? null,
        flowReply: inp.flowReply ?? null,
        timerResumed: inp.timerResumed ?? false,
      },
      vars: opts.vars,
      aiResolution: simAi,
      now: new Date(1700000000_000 + i * 10_000),
    });
    session = res.nextSession;
    results.push({
      turn: i + 1,
      input: inp.text,
      status: res.status,
      outbound: res.outbound,
      waitingAtNodeId: res.nextSession?.currentNodeId ?? null,
      lastNodeId: res.lastNodeId ?? null,
      summary: res.summary,
      trace: (res.telemetryEvents ?? []).map((t) => ({ nodeId: t.nodeId, event: t.event })),
    });
  }
  return results;
}
