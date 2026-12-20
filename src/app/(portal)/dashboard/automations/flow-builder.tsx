"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/intent-link";
import { confirmAction } from "@/components/confirm";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Globe,
  ImageIcon,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Zap,
} from "@/components/icons";
import { safeAction, toastResult } from "@/components/toast";
import { BUSINESS_TYPES } from "@/lib/business-types";
import type { CustomField } from "@/lib/custom-fields";
import {
  AUTOMATION_BUILTIN_FIELDS,
  extractClientAllowedDomains,
  type CapturableFieldType,
  type OverwritePolicy,
} from "@/lib/engine/field-registry";
import {
  FLOW_LIMITS,
  PRESCRIPTION_COLLECTION_POLICY,
  validateBotGraph,
  type BotActionKind,
  type BotEdge,
  type BotGraphV1,
  type BotNode,
  type BotNodeType,
  type CollectInputKind,
  type LocaleCode,
  type MatchMode,
  type TriggerType,
} from "@/lib/engine/flow-schema";
import { GLOBAL_COUNTRY_PRESETS, SUPPORTED_GLOBAL_LOCALES } from "@/lib/engine/i18n-flow";
import { STARTER_BLUEPRINTS, starterBlueprintsOf } from "@/lib/engine/starter-blueprints";
import { shrinkImage } from "@/lib/shrink-image";
import {
  cloneBotFlowToTenantAction,
  createBlankBotFlowAction,
  createBotFlowFromBlueprintAction,
  deleteBotFlowAction,
  deleteKnowledgeDocAction,
  deleteKnowledgeItemAction,
  ingestKnowledgeDocumentAction,
  loadStarterKnowledgeAction,
  publishBotFlowAction,
  rollbackBotFlowVersionAction,
  saveBotFlowDraftAction,
  saveKnowledgeItemAction,
  toggleBotFlowStatusAction,
  updateWorkspaceBotSettingsAction,
} from "../actions/automation";
import { T, Tabs, useLang } from "../portal-ui";
import { FlowMap, type VersionNodeFunnelStat } from "./flow-map";
import { FlowTranslationsEditor } from "./flow-translations-editor";
import { DraftSandboxBox, HowItWorksBanner } from "./how-it-works-banner";
import { IntegrationsPanel, type WhatsAppNumberKeyView } from "./integrations-panel";
import { renderModularNodeEditor, type ApprovedTemplateOption, type HttpConnectionOption } from "./node-editors";
import { QuickSetupWizard } from "./quick-setup-wizard";
import { SimulatorPanel } from "./simulator-panel";

export type FlowRecordView = {
  id: string;
  name: string;
  triggerType: string;
  keywords: string[];
  matchMode: string;
  status: string;
  priority: number;
  version: number;
  draftGraph: unknown;
  hasPublishedGraph: boolean;
  publishedAt: string | null;
};

export type KnowledgeItemView = {
  id: string;
  question: string;
  keywords: string[];
  answer: string;
  mediaAssetId: string | null;
  locale: string;
  enabled: boolean;
};

export type AssetView = {
  id: string;
  mimeType: string;
};

export type DecisionView = {
  id: string;
  createdAt: string;
  action: string;
  mode: string;
  executed: boolean;
  detail: string | null;
  customerName: string;
};

type ClientSettingsView = {
  id: string;
  name: string;
  businessType: string;
  automationMode: string;
  automationLocale: string;
  countryCode: string;
  defaultLocale: string;
  defaultCurrency: string;
  timezone: string;
  enabledLocales: string[];
  staffPauseMinutes: number;
  tenantLlmEnabled: boolean;
  voiceTranscriptionEnabled?: boolean;
  voiceDailyMinutesLimit?: number;
  voicePolicyVersion?: string;
  aiDailyTokenLimit?: number;
  aiRpmLimit?: number;
  website: string | null;
  enabledBlueprints: string[];
};

export type KnowledgeDocView = {
  title: string;
  languageTag: string;
  classification: string;
  chunks: number;
  updatedAt: string;
};

export type VersionMetricView = {
  flowId: string;
  flowVersion: number;
  nodeId: string;
  uniqueSessions: number;
  visits: number;
};

export type FlowVersionView = {
  id: string;
  flowId: string;
  version: number;
  graphHash: string;
  createdAt: string;
};

const NODE_TYPE_LABELS: Record<BotNodeType, { en: string; ta: string }> = {
  send_message: { en: "Message / Brochure", ta: "செய்தி / கையேடு" },
  interactive_buttons: { en: "Reply Buttons (Max 3)", ta: "பதில் பொத்தான்கள்" },
  interactive_list: { en: "List Menu", ta: "பட்டியல் மெனு" },
  cta_url: { en: "Website / Order Link", ta: "இணையதள இணைப்பு" },
  collect_input: { en: "Collect File / Reply", ta: "கோப்பு / பதில் பெறுக" },
  action: { en: "Shop Action", ta: "கடை செயல்பாடு" },
  condition: { en: "If / Condition", ta: "நிபந்தனை" },
  ai_agent: { en: "Bounded AI Agent", ta: "கட்டுப்படுத்தப்பட்ட AI உதவியாளர்" },
  request_location: { en: "Request GPS Pin", ta: "இருப்பிடத்தைக் கேள்" },
  whatsapp_flow: { en: "WhatsApp Form (Flow)", ta: "வாட்ஸ்அப் படிவம்" },
  send_template: { en: "Approved Template", ta: "அங்கீகரிக்கப்பட்ட டெம்ப்ளேட்" },
  wait: { en: "Wait / Delay", ta: "காத்திருப்பு நேரம்" },
  http_request: { en: "HTTP Connector", ta: "வெளிப்புற API இணைப்பு" },
  ab_split: { en: "A/B Experiment Split", ta: "A/B சோதனைப் பிரிவு" },
  call_flow: { en: "Call Subflow", ta: "துணை பாய்வு அழை" },
  handoff: { en: "Hand Over to Staff", ta: "ஊழியரிடம் ஒப்படை" },
};

const MAX_UPLOAD_BYTES = PRESCRIPTION_COLLECTION_POLICY.maxSingleFileBytes;

async function uploadPortalAsset(
  file: File,
): Promise<{ ok: true; assetId: string; kind: "image" | "document"; filename: string } | { ok: false; message: string }> {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  const prepared = isPdf ? file : await shrinkImage(file, { forceMetaCompatible: true });
  if (prepared.size > MAX_UPLOAD_BYTES) {
    return { ok: false, message: "File exceeds 4 MB cap after optimization. Please choose a smaller file." };
  }
  const timeout = AbortSignal.timeout(60_000);
  const res = await fetch(`/api/upload?filename=${encodeURIComponent(prepared.name)}`, {
    method: "POST",
    headers: { "Content-Type": prepared.type || (isPdf ? "application/pdf" : "image/jpeg") },
    body: prepared,
    signal: timeout,
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !data.url) {
    return { ok: false, message: data.error || `Upload failed (${res.status}).` };
  }
  const pathname = data.url.startsWith("http") ? new URL(data.url).pathname : data.url;
  const assetId = decodeURIComponent(pathname.replace(/^\/api\/upload\//, "")).split("/")[0];
  return { ok: true, assetId, kind: isPdf ? "document" : "image", filename: file.name };
}

function upsertEdge(edges: BotEdge[], sourceNodeId: string, sourceHandle: string, targetNodeId: string): BotEdge[] {
  const filtered = edges.filter((e) => !(e.sourceNodeId === sourceNodeId && e.sourceHandle === sourceHandle));
  if (!targetNodeId) return filtered;
  return [
    ...filtered,
    {
      id: `e_${sourceNodeId}_${sourceHandle}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48),
      sourceNodeId,
      sourceHandle,
      targetNodeId,
    },
  ];
}

function edgeTarget(edges: BotEdge[], sourceNodeId: string, sourceHandle: string): string {
  return edges.find((e) => e.sourceNodeId === sourceNodeId && e.sourceHandle === sourceHandle)?.targetNodeId ?? "";
}

function createNodeTemplate(type: BotNodeType, indexHint: number, isIndiaOrTamil = true): BotNode {
  const id = `step_${type.slice(0, 4)}_${indexHint}_${Math.random().toString(36).slice(2, 5)}`;
  switch (type) {
    case "send_message":
      return {
        id,
        type: "send_message",
        label: `Message ${indexHint}`,
        text: isIndiaOrTamil
          ? "Vanakkam {name}! Thank you for messaging *{shop}*."
          : "Hello {name}! Thank you for messaging *{shop}*.",
      };
    case "interactive_buttons":
      return {
        id,
        type: "interactive_buttons",
        label: `Menu ${indexHint}`,
        body: "How would you like to proceed, {name}?",
        footer: "{shop}",
        buttons: [
          { id: "opt1", title: "View Catalogue" },
          { id: "opt2", title: "Talk to Staff" },
        ],
      };
    case "interactive_list":
      return {
        id,
        type: "interactive_list",
        label: `List ${indexHint}`,
        body: "Choose an option below:",
        buttonLabel: "Options",
        rows: [
          { id: "row1", title: "Pricing & Packs", description: "See full item prices" },
          { id: "row2", title: "Talk to Team", description: "Connect with staff" },
        ],
      };
    case "collect_input":
      return {
        id,
        type: "collect_input",
        label: `Collect File ${indexHint}`,
        promptText: "Please send your photo or PDF document here, {name}. You can send multiple pages, then tap Done.",
        inputKind: "media",
        allowMultiple: true,
        maxFiles: PRESCRIPTION_COLLECTION_POLICY.maxFiles,
        maxInvalidRetries: PRESCRIPTION_COLLECTION_POLICY.maxInvalidInputRetries,
        invalidRetryText: "Please send a clear photo or PDF file here, or tap Talk to Staff.",
        ttlMinutes: PRESCRIPTION_COLLECTION_POLICY.ttlMinutes,
        doneButtonTitle: "Done, Submit",
        cancelButtonTitle: "Talk to Staff",
        applyTag: "doc-received",
      };
    case "cta_url":
      return {
        id,
        type: "cta_url",
        label: `Link ${indexHint}`,
        body: "Tap below to check details on *{shop}*:",
        footer: "{shop}",
        buttonText: "Open Website",
        url: "https://thabaal.in",
      };
    case "action":
      return { id, type: "action", label: `Action ${indexHint}`, actionKind: "builtin_catalogue", value: null };
    case "condition":
      return { id, type: "condition", label: `Check Hours`, check: "shop_open" };
    case "ai_agent":
      return {
        id,
        type: "ai_agent",
        label: `AI Assistant ${indexHint}`,
        systemGoal: "Answer customer questions using only verified shop FAQs and hours.",
        welcomePrompt: "Ask me your question and I will check our verified store guide.",
        maxAiTurns: 3,
        exits: [{ id: "handoff", label: "Speak with a human staff member" }],
      };
    case "request_location":
      return {
        id,
        type: "request_location",
        label: `Location ${indexHint}`,
        promptText: "Please tap *Send location* so our delivery team can verify your pin, {name}.",
        saveField: "delivery_location",
      };
    case "whatsapp_flow":
      return {
        id,
        type: "whatsapp_flow",
        label: `WA Form ${indexHint}`,
        body: "Tap below to fill our quick order form:",
        metaFlowId: "1234567890",
        ctaText: "Open Form",
        initialScreen: "START",
      };
    case "send_template":
      return {
        id,
        type: "send_template",
        label: `Template ${indexHint}`,
        templateName: "order_followup",
        bodyParams: ["{name}"],
      };
    case "wait":
      return {
        id,
        type: "wait",
        label: `Wait ${indexHint}`,
        delayMinutes: 60,
      };
    case "http_request":
      return {
        id,
        type: "http_request",
        label: `Webhook ${indexHint}`,
        connectionId: "",
        method: "POST",
        url: "https://api.example.com/webhook",
        bodyTemplate: '{"customer":"{name}"}',
      };
    case "ab_split":
      return {
        id,
        type: "ab_split",
        label: `A/B Split ${indexHint}`,
        experimentId: `exp_${indexHint}`,
        variants: [
          { id: "a", label: "Variant A", weight: 50 },
          { id: "b", label: "Variant B", weight: 50 },
        ],
      };
    case "call_flow":
      return {
        id,
        type: "call_flow",
        label: `Subflow ${indexHint}`,
        targetFlowId: "",
      };
    case "handoff":
      return {
        id,
        type: "handoff",
        label: "Hand over to Staff",
        replyText: "Thanks {name}! Someone from *{shop}* will reply to you here shortly.",
        pauseMinutes: 1440,
        applyTag: "needs-staff",
      };
  }
}

function normalizeDraftSignature(opts: {
  name: string;
  triggerType: string;
  keywords: string[];
  matchMode: string;
  priority: number;
  graph: BotGraphV1;
}): string {
  return JSON.stringify({
    name: opts.name.trim(),
    triggerType: opts.triggerType,
    keywords: opts.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
    matchMode: opts.matchMode,
    priority: Math.max(1, Math.min(999, Math.round(Number(opts.priority) || 100))),
    graph: opts.graph,
  });
}

function asGraph(raw: unknown): BotGraphV1 {
  const g = raw as Partial<BotGraphV1> | null | undefined;
  if (g && Array.isArray(g.nodes) && Array.isArray(g.edges) && typeof g.startNodeId === "string") {
    return {
      schemaVersion: 1,
      startNodeId: g.startNodeId,
      nodes: g.nodes,
      edges: g.edges,
      ...(g.translations ? { translations: g.translations } : {}),
    };
  }
  const h = createNodeTemplate("handoff", 1);
  return {
    schemaVersion: 1,
    startNodeId: h.id,
    nodes: [h],
    edges: [],
  };
}

export function FlowBuilder({
  client,
  customFields = [],
  canManage,
  isAdmin,
  targetClients = [],
  missedQuestions = [],
  nodeStats = [],
  versionMetricStats = [],
  flowVersions = [],
  initialFlows,
  initialKnowledge,
  knowledgeDocs = [],
  assets,
  decisions,
  buttonActionsCount,
  approvedTemplates = [],
  httpConnections = [],
  whatsAppNumbers = [],
  provider = "META",
}: {
  client: ClientSettingsView;
  customFields?: CustomField[];
  canManage: boolean;
  isAdmin: boolean;
  targetClients?: { id: string; name: string }[];
  missedQuestions?: { question: string; count: number }[];
  nodeStats?: { flowId: string; nodeId: string; hits: number }[];
  versionMetricStats?: VersionMetricView[];
  flowVersions?: FlowVersionView[];
  initialFlows: FlowRecordView[];
  initialKnowledge: KnowledgeItemView[];
  knowledgeDocs?: KnowledgeDocView[];
  assets: AssetView[];
  decisions: DecisionView[];
  buttonActionsCount: number;
  approvedTemplates?: ApprovedTemplateOption[];
  httpConnections?: HttpConnectionOption[];
  whatsAppNumbers?: WhatsAppNumberKeyView[];
  provider?: "META" | "LOCAL";
}) {
  const router = useRouter();
  const isTa = useLang() === "ta";
  const [busy, start] = useTransition();
  const [builderView, setBuilderView] = useState<"wizard" | "studio">(initialFlows.length === 0 ? "wizard" : "studio");
  const [cloneTargetId, setCloneTargetId] = useState<string>(targetClients[0]?.id ?? "");
  const [focusedNodeId, setFocusedNodeId] = useState<string>("");
  const stepRefs = useRef<Record<string, HTMLElement | null>>({});

  // Workspace rollout, vertical & independent global identity controls
  const [businessType, setBusinessType] = useState(client.businessType || "other");
  const [locale, setLocale] = useState<LocaleCode>((client.automationLocale as LocaleCode) || "AUTO");
  const [countryCode, setCountryCode] = useState(client.countryCode || "IN");
  const [defaultLocale, setDefaultLocale] = useState(client.defaultLocale || "en-IN");
  const [defaultCurrency, setDefaultCurrency] = useState(client.defaultCurrency || "INR");
  const [timezone, setTimezone] = useState(client.timezone || "Asia/Kolkata");
  const [enabledLocales, setEnabledLocales] = useState<string[]>(client.enabledLocales?.length ? client.enabledLocales : ["en-IN", "ta-IN"]);
  const [mode, setMode] = useState<string>(client.automationMode || "legacy");
  const [staffPauseMinutes, setStaffPauseMinutes] = useState<number>(client.staffPauseMinutes || 120);
  const [tenantLlmEnabled, setTenantLlmEnabled] = useState<boolean>(client.tenantLlmEnabled);

  // Flows & selected flow editor state
  const [selectedFlowId, setSelectedFlowId] = useState<string>(initialFlows[0]?.id ?? "");
  const activeFlow = useMemo(
    () => initialFlows.find((f) => f.id === selectedFlowId) ?? initialFlows[0] ?? null,
    [initialFlows, selectedFlowId],
  );
  const [flowName, setFlowName] = useState(activeFlow?.name ?? "");
  const [triggerType, setTriggerType] = useState<TriggerType>((activeFlow?.triggerType as TriggerType) ?? "GREETING");
  const [keywordsText, setKeywordsText] = useState((activeFlow?.keywords ?? []).join(", "));
  const [matchMode, setMatchMode] = useState<MatchMode>((activeFlow?.matchMode as MatchMode) ?? "contains");
  const [priority, setPriority] = useState<number>(activeFlow?.priority ?? 100);
  const [graph, setGraph] = useState<BotGraphV1>(() => asGraph(activeFlow?.draftGraph));
  const [showAllBlueprints, setShowAllBlueprints] = useState(false);
  const [uploadingNodeId, setUploadingNodeId] = useState<string | null>(null);
  const [pendingSwitchFlow, setPendingSwitchFlow] = useState<FlowRecordView | null>(null);
  const [savedSignature, setSavedSignature] = useState<string>(() =>
    activeFlow
      ? normalizeDraftSignature({
          name: activeFlow.name,
          triggerType: activeFlow.triggerType,
          keywords: activeFlow.keywords,
          matchMode: activeFlow.matchMode,
          priority: activeFlow.priority,
          graph: asGraph(activeFlow.draftGraph),
        })
      : "",
  );

  // Knowledge FAQ state
  const [faqId, setFaqId] = useState<string>("");
  const [faqQ, setFaqQ] = useState("");
  const [faqKeywords, setFaqKeywords] = useState("");
  const [faqAnswer, setFaqAnswer] = useState("");
  const [faqMediaId, setFaqMediaId] = useState("");
  const [faqLocale, setFaqLocale] = useState<LocaleCode>("EN");
  const [faqEnabled, setFaqEnabled] = useState(true);
  const [faqUploading, setFaqUploading] = useState(false);

  // RAG Knowledge Document state (V3-B1)
  const [docTitle, setDocTitle] = useState("");
  const [docText, setDocText] = useState("");
  const [docLang, setDocLang] = useState(client.defaultLocale || "en-IN");
  const [docClass, setDocClass] = useState<"PUBLIC" | "INTERNAL" | "SENSITIVE">("PUBLIC");

  const allowedCtaDomains = useMemo(() => extractClientAllowedDomains(client), [client]);
  const capturableFields = useMemo(() => {
    const out = Object.values(AUTOMATION_BUILTIN_FIELDS).map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      overwritePolicy: f.overwritePolicy,
    }));
    for (const cf of customFields) {
      if (cf.on === "customer" && !AUTOMATION_BUILTIN_FIELDS[cf.key]) {
        out.push({
          key: cf.key,
          label: cf.label,
          type: cf.type === "number" ? "NUMBER" : cf.type === "date" ? "DATE" : "TEXT",
          overwritePolicy: "REQUIRE_CONFIRMATION",
        });
      }
    }
    return out;
  }, [customFields]);
  const allowedSaveFields = useMemo(() => new Set(capturableFields.map((f) => f.key)), [capturableFields]);
  const allowedConnectionIds = useMemo(
    () => new Set(httpConnections.filter((c) => c.active).map((c) => c.id)),
    [httpConnections],
  );
  const flowRegistry = useMemo(
    () =>
      new Map(
        initialFlows.map((f) => [
          f.id,
          {
            id: f.id,
            name: f.name,
            status: f.status,
            version: f.version,
            graph: asGraph(f.draftGraph),
          },
        ]),
      ),
    [initialFlows],
  );
  const subflowOptions = useMemo(
    () => initialFlows.map((f) => ({ id: f.id, name: f.name, status: f.status, version: f.version })),
    [initialFlows],
  );
  const currentSignature = useMemo(
    () =>
      activeFlow
        ? normalizeDraftSignature({
            name: flowName,
            triggerType,
            keywords: keywordsText.split(","),
            matchMode,
            priority,
            graph,
          })
        : "",
    [activeFlow, flowName, triggerType, keywordsText, matchMode, priority, graph],
  );
  const isDirty = Boolean(activeFlow && savedSignature && currentSignature !== savedSignature);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  const nodeCounts = useMemo(() => {
    const out: Record<string, number> = {};
    if (!activeFlow) return out;
    for (const s of nodeStats) {
      if (s.flowId === activeFlow.id) out[s.nodeId] = (out[s.nodeId] ?? 0) + s.hits;
    }
    return out;
  }, [nodeStats, activeFlow]);

  const versionNodeStats = useMemo(() => {
    const out: Record<string, VersionNodeFunnelStat> = {};
    if (!activeFlow) return out;
    const byNode = new Map<string, { uniqueSessions: number; visits: number }>();
    for (const m of versionMetricStats) {
      if (m.flowId === activeFlow.id && m.flowVersion === activeFlow.version) {
        byNode.set(m.nodeId, { uniqueSessions: m.uniqueSessions, visits: m.visits });
      }
    }
    for (const [nodeId, val] of byNode) {
      const children = graph.edges.filter((e) => e.sourceNodeId === nodeId).map((e) => e.targetNodeId);
      let dropOffPct: number | null = null;
      if (children.length > 0 && val.uniqueSessions > 0) {
        const progressed = children.reduce((sum, cid) => sum + (byNode.get(cid)?.uniqueSessions ?? 0), 0);
        dropOffPct = Math.max(0, Math.min(100, Math.round(((val.uniqueSessions - progressed) / val.uniqueSessions) * 100)));
      }
      out[nodeId] = { ...val, dropOffPct };
    }
    return out;
  }, [versionMetricStats, activeFlow, graph.edges]);

  const ownedAssetIds = useMemo(() => new Set(assets.map((a) => a.id)), [assets]);
  const liveValidation = useMemo(() => {
    const knownAssets = new Set(ownedAssetIds);
    for (const n of graph.nodes) {
      if (n.type === "send_message" && n.mediaAssetId) knownAssets.add(n.mediaAssetId);
    }
    return validateBotGraph(graph, {
      selfFlowId: activeFlow?.id,
      requirePublished: true,
      ownedMediaIds: knownAssets,
      allowedCtaDomains,
      allowedSaveFields,
      enabledLocales,
      allowedConnectionIds,
      provider,
      flowRegistry,
    });
  }, [activeFlow?.id, graph, ownedAssetIds, allowedCtaDomains, allowedSaveFields, enabledLocales, allowedConnectionIds, provider, flowRegistry]);

  function loadFlowIntoEditor(f: FlowRecordView) {
    const nextGraph = asGraph(f.draftGraph);
    setSelectedFlowId(f.id);
    setFlowName(f.name);
    setTriggerType((f.triggerType as TriggerType) || "KEYWORD");
    setKeywordsText(f.keywords.join(", "));
    setMatchMode((f.matchMode as MatchMode) || "contains");
    setPriority(f.priority);
    setGraph(nextGraph);
    setSavedSignature(
      normalizeDraftSignature({
        name: f.name,
        triggerType: f.triggerType || "KEYWORD",
        keywords: f.keywords,
        matchMode: f.matchMode || "contains",
        priority: f.priority,
        graph: nextGraph,
      }),
    );
  }

  function requestSelectFlow(f: FlowRecordView) {
    if (activeFlow && f.id === activeFlow.id) return;
    if (isDirty) {
      setPendingSwitchFlow(f);
      return;
    }
    loadFlowIntoEditor(f);
  }

  // Keep editor synced when first flow is created or a new flow/version arrives via router.refresh().
  const loadedFlowKeyRef = useRef<string>(activeFlow ? `${activeFlow.id}:${activeFlow.version}` : "");
  useEffect(() => {
    const nextKey = activeFlow ? `${activeFlow.id}:${activeFlow.version}` : "";
    if (nextKey && nextKey !== loadedFlowKeyRef.current) {
      loadedFlowKeyRef.current = nextKey;
      loadFlowIntoEditor(activeFlow!);
    } else if (!nextKey && loadedFlowKeyRef.current) {
      loadedFlowKeyRef.current = "";
    }
  }, [activeFlow]);

  function mutateNode(nodeId: string, updater: (prev: BotNode) => BotNode) {
    setGraph((prev) => ({
      ...prev,
      nodes: prev.nodes.map((n) => (n.id === nodeId ? updater(n) : n)),
    }));
  }

  function addNode(type: BotNodeType) {
    if (graph.nodes.length >= FLOW_LIMITS.maxNodes) {
      toastResult({ ok: false, message: `Flows are capped at ${FLOW_LIMITS.maxNodes} steps.` });
      return;
    }
    const isIndiaOrTamil = countryCode === "IN" || defaultLocale.startsWith("ta");
    const created = createNodeTemplate(type, graph.nodes.length + 1, isIndiaOrTamil);
    setGraph((prev) => ({ ...prev, nodes: [...prev.nodes, created] }));
  }

  function removeNode(nodeId: string) {
    if (nodeId === graph.startNodeId) {
      toastResult({ ok: false, message: "Cannot delete the start step. Switch start step first." });
      return;
    }
    setGraph((prev) => ({
      ...prev,
      nodes: prev.nodes.filter((n) => n.id !== nodeId),
      edges: prev.edges.filter((e) => e.sourceNodeId !== nodeId && e.targetNodeId !== nodeId),
    }));
  }

  function setNodeEdge(sourceNodeId: string, sourceHandle: string, targetNodeId: string) {
    setGraph((prev) => ({
      ...prev,
      edges: upsertEdge(prev.edges, sourceNodeId, sourceHandle, targetNodeId),
    }));
  }

  const verticalBlueprints = starterBlueprintsOf(businessType);
  const blueprintList = showAllBlueprints
    ? Object.entries(STARTER_BLUEPRINTS).flatMap(([biz, list]) => list.map((b) => ({ ...b, biz })))
    : verticalBlueprints.map((b) => ({ ...b, biz: businessType }));

  const starterBlueprintsCard = (
      <section className="card">
        <div className="hd">
          <div>
            <h2><T ta="தயார் நிலை மாதிரிகள்">Starter Blueprints</T></h2>
            <p className="muted small">
              <T ta="ஒரு கிளிக்கில் வரைவாக சேர்த்து, உங்கள் கடையின் பெயர்/கையேடுகளுடன் திருத்தி வெளியிடலாம்.">
                Add a tested business blueprint as a Draft. Customize messages & PDFs before going live.
              </T>
            </p>
          </div>
          <div className="tools">
            <button type="button" className="btn sm ghost" onClick={() => setShowAllBlueprints((v) => !v)}>
              {showAllBlueprints ? (isTa ? "என் துறை மட்டும்" : "Only My Business Type") : isTa ? "அனைத்தையும் காட்டு" : "All Industries"}
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={!canManage || busy}
              onClick={async () => {
                if (isDirty && !(await confirmAction("You have unsaved edits on this flow. Discard them and create a new Blank Flow?"))) {
                  return;
                }
                start(async () => {
                  const res = await safeAction(() => createBlankBotFlowAction({ triggerType: "KEYWORD" }));
                  toastResult(res);
                  if (res.ok && res.flowId) {
                    setSelectedFlowId(res.flowId);
                    setBuilderView("studio");
                  }
                  router.refresh();
                });
              }}
            >
              + <T ta="புதிய வெற்று பாய்வு">Blank Flow</T>
            </button>
          </div>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {blueprintList.map((bp) => (
            <div key={`${bp.biz}:${bp.key}`} className="rounded-control border border-line bg-sunken/35 p-3 flex flex-col justify-between gap-2.5">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-sm">{bp.name}</strong>
                  <span className="pill info">{bp.triggerType}</span>
                </div>
                <p className="muted small" style={{ marginTop: 4 }}>{bp.description}</p>
              </div>
              <button
                type="button"
                className="btn sm primary"
                disabled={!canManage || busy}
                onClick={async () => {
                  if (isDirty && !(await confirmAction("You have unsaved edits on this flow. Discard them and add this starter blueprint?"))) {
                    return;
                  }
                  start(async () => {
                    const res = await safeAction(() => createBotFlowFromBlueprintAction(bp.key));
                    toastResult(res);
                    if (res.ok && res.flowId) {
                      setSelectedFlowId(res.flowId);
                      setBuilderView("studio");
                    }
                    router.refresh();
                  });
                }}
              >
                <Zap aria-hidden style={{ width: 14, height: 14 }} />
                <T ta="வரைவாகச் சேர்">Add as Draft</T>
              </button>
            </div>
          ))}
        </div>
      </section>
  );

  const flowsPanel = (
    <div style={{ display: "grid", gap: 16, gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
      {/* Quick Setup vs Visual Studio Switcher */}
      <section className="card" style={{ padding: 12 }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="chips" role="tablist" aria-label="Builder setup mode">
            <button
              type="button"
              className="chip"
              aria-pressed={builderView === "wizard"}
              onClick={() => setBuilderView("wizard")}
            >
              <Sparkles aria-hidden style={{ width: 14, height: 14 }} />
              <span><T ta="விரைவு அமைப்பு">Quick Setup (1-Min Quiz)</T></span>
            </button>
            <button
              type="button"
              className="chip"
              aria-pressed={builderView === "studio"}
              onClick={() => setBuilderView("studio")}
            >
              <Globe aria-hidden style={{ width: 14, height: 14 }} />
              <span><T ta="காட்சி வரைபட ஸ்டுடியோ">Visual Studio ({initialFlows.length})</T></span>
            </button>
          </div>
          <span className="muted small">
            {builderView === "wizard"
              ? "Guided toggles compile safely into a testable Draft flow."
              : "Edit interactive visual steps, CRM capture, CTAs, and Sheets."}
          </span>
        </div>
      </section>

      {builderView === "wizard" ? (
        <>
          <QuickSetupWizard
            shopName={client.name}
            businessType={businessType}
            countryCode={countryCode}
            defaultLocale={defaultLocale}
            website={client.website}
            enabledBlueprints={client.enabledBlueprints}
            canManage={canManage}
            onFlowCreated={(id) => {
              setSelectedFlowId(id);
              setBuilderView("studio");
            }}
          />
          {starterBlueprintsCard}
        </>
      ) : (
        <>
          {starterBlueprintsCard}
          {/* Builder + Sticky Simulator */}
          {initialFlows.length === 0 ? (
        <section className="card">
          <div className="hd">
            <div>
              <h2><T ta="பாய்வுகள் இன்னும் இல்லை">No chatbot flows yet</T></h2>
              <p className="muted small">
                <T ta="மேலே உள்ள மாதிரிகளில் ஒன்றைத் தேர்ந்தெடுத்து தொடங்கவும். இதுவரை எந்த தானியங்கி செய்தியும் மாறாது.">
                  Pick any starter blueprint above to create your first Draft flow. Today&apos;s built-in assistant keeps running safely until you publish.
                </T>
              </p>
            </div>
          </div>
        </section>
      ) : activeFlow && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px] items-start">
          {/* Left Column: Selector + Card Builder */}
          <div style={{ display: "grid", gap: 14, gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
            {/* Saved Flows Chips */}
            <section className="card" style={{ padding: 14 }}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
                <strong className="text-sm"><T ta="உங்கள் பாய்வுகள்">Your Chatbot Flows</T> ({initialFlows.length})</strong>
                <span className="muted small">Draft edits never disrupt live chats until published.</span>
              </div>
              <div className="chips" role="tablist" aria-label="Chatbot flows">
                {initialFlows.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className="chip"
                    aria-pressed={activeFlow.id === f.id}
                    onClick={() => requestSelectFlow(f)}
                  >
                    <span>{f.name}</span>
                    <small>{f.status === "PUBLISHED" ? `v${f.version} LIVE` : f.status}</small>
                  </button>
                ))}
              </div>
              {pendingSwitchFlow && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Unsaved flow edits confirmation"
                  className="mt-3 rounded-control border border-amber-500/40 bg-amber-500/10 p-3 text-xs flex flex-wrap items-center justify-between gap-2"
                >
                  <div>
                    <strong>Unsaved edits on &ldquo;{flowName || activeFlow.name}&rdquo;</strong>
                    <p className="muted mt-0.5">Save your draft before switching to &ldquo;{pendingSwitchFlow.name}&rdquo;, or discard your unsaved edits?</p>
                  </div>
                  <div className="tools">
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={!canManage || busy}
                      onClick={() => {
                        const target = pendingSwitchFlow;
                        start(async () => {
                          const res = await safeAction(() =>
                            saveBotFlowDraftAction({
                              flowId: activeFlow.id,
                              name: flowName,
                              triggerType,
                              keywords: keywordsText,
                              matchMode,
                              priority,
                              draftGraph: graph,
                            }),
                          );
                          toastResult(res);
                          if (res.ok) {
                            setPendingSwitchFlow(null);
                            loadFlowIntoEditor(target);
                            router.refresh();
                          }
                        });
                      }}
                    >
                      Save Draft &amp; Switch
                    </button>
                    <button
                      type="button"
                      className="btn sm danger"
                      onClick={() => {
                        const target = pendingSwitchFlow;
                        setPendingSwitchFlow(null);
                        loadFlowIntoEditor(target);
                      }}
                    >
                      Discard &amp; Switch
                    </button>
                    <button type="button" className="btn sm ghost" onClick={() => setPendingSwitchFlow(null)}>
                      Stay Here
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* Flow Metadata & Lifecycle Actions */}
            <section className="card">
              <div className="hd">
                <div className="flex flex-wrap items-center gap-2">
                  <h2>{flowName || activeFlow.name}</h2>
                  <span className={`pill ${activeFlow.status === "PUBLISHED" ? "ok" : activeFlow.status === "PAUSED" ? "warn" : "mute"}`}>
                    {activeFlow.status} · v{activeFlow.version}
                  </span>
                  {isDirty && <span className="pill warn">Unsaved edits</span>}
                </div>
                <div className="tools">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!canManage || busy}
                    onClick={() =>
                      start(async () => {
                        const res = await safeAction(() =>
                          saveBotFlowDraftAction({
                            flowId: activeFlow.id,
                            name: flowName,
                            triggerType,
                            keywords: keywordsText,
                            matchMode,
                            priority,
                            draftGraph: graph,
                          }),
                        );
                        toastResult(res);
                        if (res.ok) setSavedSignature(currentSignature);
                        router.refresh();
                      })
                    }
                  >
                    <T ta="வரைவு சேமி">Save Draft</T>
                  </button>
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={!canManage || busy || !liveValidation.ok}
                    title={!liveValidation.ok ? liveValidation.errors[0] : "Freeze snapshot and publish"}
                    onClick={() =>
                      start(async () => {
                        const saved = await safeAction(() =>
                          saveBotFlowDraftAction({
                            flowId: activeFlow.id,
                            name: flowName,
                            triggerType,
                            keywords: keywordsText,
                            matchMode,
                            priority,
                            draftGraph: graph,
                          }),
                        );
                        if (!saved.ok) {
                          toastResult(saved);
                          return;
                        }
                        const pub = await safeAction(() =>
                          publishBotFlowAction({ flowId: activeFlow.id, expectedVersion: activeFlow.version }),
                        );
                        toastResult(pub);
                        if (pub.ok) setSavedSignature(currentSignature);
                        router.refresh();
                      })
                    }
                  >
                    <Check aria-hidden style={{ width: 14, height: 14 }} />
                    <T ta="வெளியிடு">Publish Snapshot</T>
                  </button>
                  {activeFlow.hasPublishedGraph && (
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={!canManage || busy}
                      onClick={() =>
                        start(async () => {
                          const nextStatus = activeFlow.status === "PUBLISHED" ? "PAUSED" : "PUBLISHED";
                          const res = await safeAction(() => toggleBotFlowStatusAction({ flowId: activeFlow.id, status: nextStatus }));
                          toastResult(res);
                          router.refresh();
                        })
                      }
                    >
                      {activeFlow.status === "PUBLISHED" ? (isTa ? "இடைநிறுத்து" : "Pause") : isTa ? "மீண்டும் இயக்கு" : "Resume"}
                    </button>
                  )}
                  {isAdmin && targetClients.length > 0 && (
                    <div className="flex items-center gap-1">
                      <select
                        aria-label="Clone flow target workspace"
                        value={cloneTargetId}
                        onChange={(e) => setCloneTargetId(e.target.value)}
                        style={{ maxWidth: 150, fontSize: 12 }}
                        disabled={busy}
                      >
                        {targetClients.map((tc) => (
                          <option key={tc.id} value={tc.id}>
                            {tc.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn sm ghost"
                        disabled={busy || !cloneTargetId}
                        title="Clone sanitized Draft template to another business (strips media, URLs, and sheets)"
                        onClick={() =>
                          start(async () => {
                            const res = await safeAction(() =>
                              cloneBotFlowToTenantAction({ sourceFlowId: activeFlow.id, targetClientId: cloneTargetId }),
                            );
                            toastResult(res);
                          })
                        }
                      >
                        <Copy aria-hidden style={{ width: 13, height: 13 }} />
                        Clone
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage || busy}
                    aria-label="Delete flow"
                    onClick={async () => {
                      if (!(await confirmAction(`Delete flow "${activeFlow.name}"? Active conversations using it will safely return to staff.`))) {
                        return;
                      }
                      start(async () => {
                        const res = await safeAction(() => deleteBotFlowAction(activeFlow.id));
                        toastResult(res);
                        setSelectedFlowId("");
                        router.refresh();
                      });
                    }}
                  >
                    <Trash2 aria-hidden style={{ width: 14, height: 14 }} />
                  </button>
                </div>
              </div>

              <div className="formgrid">
                <div className="field">
                  <label htmlFor="fb-name"><T ta="பாய்வு பெயர்">Flow Name</T></label>
                  <input id="fb-name" type="text" value={flowName} onChange={(e) => setFlowName(e.target.value)} disabled={!canManage} />
                </div>
                <div className="field">
                  <label htmlFor="fb-trig"><T ta="எப்போது தொடங்க வேண்டும்">Trigger</T></label>
                  <select id="fb-trig" value={triggerType} onChange={(e) => setTriggerType(e.target.value as TriggerType)} disabled={!canManage}>
                    <option value="GREETING">Greeting (Hi / வணக்கம்)</option>
                    <option value="KEYWORD">Keyword Match</option>
                    <option value="DEFAULT_MENU">Default Fallback Menu</option>
                    <option value="MEDIA_DIRECT">Unprompted Photo / PDF</option>
                    <option value="BUTTON">Template Button Tap</option>
                    <option value="CTWA_AD">Click-to-WhatsApp Ad (Meta Referral)</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="fb-kw"><T ta="முக்கிய வார்த்தைகள்">Keywords (comma-separated)</T></label>
                  <input
                    id="fb-kw"
                    type="text"
                    value={keywordsText}
                    onChange={(e) => setKeywordsText(e.target.value)}
                    placeholder="rx, prescription, price, விலை"
                    disabled={!canManage}
                  />
                </div>
                <div className="field">
                  <label htmlFor="fb-mm"><T ta="பொருத்த முறை & முன்னுரிமை">Match & Priority</T></label>
                  <div className="flex gap-2">
                    <select id="fb-mm" value={matchMode} onChange={(e) => setMatchMode(e.target.value as MatchMode)} disabled={!canManage}>
                      <option value="contains">Contains word</option>
                      <option value="exact">Exact message</option>
                    </select>
                    <input
                      type="number"
                      min={1}
                      max={999}
                      aria-label="Priority"
                      value={priority}
                      onChange={(e) => setPriority(Number(e.target.value) || 100)}
                      style={{ width: 84 }}
                      disabled={!canManage}
                    />
                  </div>
                </div>
              </div>

              {/* Validation Guard Summary */}
              {!liveValidation.ok && (
                <div className="mt-3 rounded-control border border-red-500/30 bg-red-500/10 p-2.5 text-xs">
                  <strong className="flex items-center gap-1.5 text-red-700 dark:text-red-300">
                    <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
                    Publish Blocked Until Fixed:
                  </strong>
                  <ul className="mt-1 list-disc pl-5 space-y-0.5">
                    {liveValidation.errors.map((err, i) => (
                      <li key={i}>{err}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Interactive SVG Flow Map */}
              <div className="mt-3 pt-3 border-t border-line">
                <FlowMap
                  graph={graph}
                  isPublishedView={activeFlow.hasPublishedGraph && activeFlow.status === "PUBLISHED"}
                  nodeCounts={nodeCounts}
                  versionNodeStats={versionNodeStats}
                  onSelectNode={(nodeId) => {
                    setFocusedNodeId(nodeId);
                    stepRefs.current[nodeId]?.scrollIntoView({ behavior: "smooth", block: "center" });
                  }}
                />
              </div>

              {/* Real-Phone Isolated Draft Sandbox & Immutable Version History */}
              <DraftSandboxBox flowId={activeFlow.id} flowName={flowName || activeFlow.name} canManage={canManage} />
              {flowVersions.filter((v) => v.flowId === activeFlow.id).length > 0 && (
                <div className="mt-3 pt-3 border-t border-line space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <strong>Version History:</strong>{" "}
                      <span className="muted">Active chats stay pinned to starting version</span>
                    </span>
                    <span className="muted">Current: v{activeFlow.version}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {flowVersions
                      .filter((v) => v.flowId === activeFlow.id)
                      .slice(0, 6)
                      .map((v) => (
                        <span key={v.id} className="inline-flex items-center gap-1.5 rounded border border-line bg-sunken/35 px-2 py-1">
                          <span className={`pill ${v.version === activeFlow.version ? "ok" : "mute"}`}>
                            v{v.version}
                          </span>
                          <span className="muted" title={v.graphHash}>
                            {new Date(v.createdAt).toLocaleDateString()} · #{v.graphHash.slice(0, 6)}
                          </span>
                          {v.version !== activeFlow.version && canManage && (
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={busy}
                              onClick={async () => {
                                if (!(await confirmAction(`Restore v${v.version} cleanly as a new live version? Active chats stay safely pinned.`))) return;
                                start(async () => {
                                  const res = await safeAction(() =>
                                    rollbackBotFlowVersionAction({ flowId: activeFlow.id, targetVersion: v.version }),
                                  );
                                  toastResult(res);
                                  router.refresh();
                                });
                              }}
                            >
                              Restore as New Version
                            </button>
                          )}
                        </span>
                      ))}
                  </div>
                </div>
              )}
            </section>

            {/* Multi-Language Translation Overlays */}
            <FlowTranslationsEditor
              graph={graph}
              enabledLocales={enabledLocales}
              defaultLocale={defaultLocale}
              canManage={canManage}
              onChangeTranslations={(translations) => setGraph((prev) => ({ ...prev, translations }))}
            />

            {/* Guided Step Cards */}
            {graph.nodes.map((node, idx) => {
              const targetOptions = graph.nodes.filter((other) => other.id !== node.id);
              const hits = nodeCounts[node.id] ?? 0;
              const isFocused = focusedNodeId === node.id;
              const stepTargets = (
                <>
                  <option value="">-- End / Wait --</option>
                  {targetOptions.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label} ({o.type})
                    </option>
                  ))}
                </>
              );

              return (
                <section
                  key={node.id}
                  ref={(el) => {
                    stepRefs.current[node.id] = el;
                  }}
                  className="card"
                  style={{
                    padding: 14,
                    scrollMarginTop: 72,
                    ...(isFocused
                      ? { borderColor: "var(--accent, #f59e0b)", boxShadow: "0 0 0 2px rgba(245, 158, 11, 0.2)" }
                      : undefined),
                  }}
                >
                  <div className="hd" style={{ marginBottom: 10 }}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="pill info">Step {idx + 1}</span>
                      <span className="pill mute">{isTa ? NODE_TYPE_LABELS[node.type].ta : NODE_TYPE_LABELS[node.type].en}</span>
                      {node.id === graph.startNodeId && <span className="pill ok">START</span>}
                      {hits > 0 && <span className="pill info">{hits} hits</span>}
                    </div>
                    <div className="tools">
                      {node.id !== graph.startNodeId && (
                        <>
                          <button
                            type="button"
                            className="btn sm ghost"
                            disabled={!canManage}
                            onClick={() => setGraph((prev) => ({ ...prev, startNodeId: node.id }))}
                          >
                            Set Start
                          </button>
                          <button
                            type="button"
                            className="btn sm ghost"
                            disabled={!canManage}
                            onClick={() => removeNode(node.id)}
                            aria-label={`Remove step ${node.label}`}
                          >
                            <Trash2 aria-hidden style={{ width: 14, height: 14 }} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="formgrid">
                    <div className="field">
                      <label>Step Label</label>
                      <input
                        type="text"
                        value={node.label}
                        disabled={!canManage}
                        onChange={(e) => mutateNode(node.id, (n) => ({ ...n, label: e.target.value }))}
                      />
                    </div>
                  </div>

                  {/* Node Type Specific Controls */}
                  {node.type === "send_message" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="field">
                        <label>Message Text (tokens: {"{name}"}, {"{shop}"}, {"{fileCount}"})</label>
                        <textarea
                          rows={3}
                          value={node.text}
                          maxLength={FLOW_LIMITS.maxBodyChars}
                          disabled={!canManage}
                          onChange={(e) => mutateNode(node.id, (n) => (n.type === "send_message" ? { ...n, text: e.target.value } : n))}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-sunken/35 p-2.5">
                        <div className="flex items-center gap-2 text-xs min-w-0">
                          {node.mediaKind === "document" ? (
                            <FileText aria-hidden className="shrink-0" style={{ width: 15, height: 15 }} />
                          ) : (
                            <ImageIcon aria-hidden className="shrink-0" style={{ width: 15, height: 15 }} />
                          )}
                          <span className="truncate">
                            {node.mediaAssetId
                              ? `Attached: ${node.mediaFilename || node.mediaAssetId} (${node.mediaKind || "image"})`
                              : "Optional brochure PDF or image attachment"}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <label className="btn sm" style={{ cursor: canManage ? "pointer" : "not-allowed" }}>
                            <Upload aria-hidden style={{ width: 13, height: 13 }} />
                            {uploadingNodeId === node.id ? "Uploading..." : "Upload PDF/Photo"}
                            <input
                              type="file"
                              accept="image/png,image/jpeg,image/webp,application/pdf"
                              className="sr-only"
                              disabled={!canManage || uploadingNodeId === node.id}
                              onChange={async (e) => {
                                const file = e.target.files?.[0];
                                e.target.value = "";
                                if (!file) return;
                                setUploadingNodeId(node.id);
                                try {
                                  const up = await uploadPortalAsset(file);
                                  if (!up.ok) {
                                    toastResult({ ok: false, message: up.message });
                                    return;
                                  }
                                  mutateNode(node.id, (n) =>
                                    n.type === "send_message"
                                      ? { ...n, mediaAssetId: up.assetId, mediaKind: up.kind, mediaFilename: up.filename }
                                      : n,
                                  );
                                  toastResult({ ok: true, message: `Attached ${up.filename}. Click Save Draft to keep it.` });
                                } finally {
                                  setUploadingNodeId(null);
                                }
                              }}
                            />
                          </label>
                          {node.mediaAssetId && (
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={!canManage}
                              onClick={() =>
                                mutateNode(node.id, (n) =>
                                  n.type === "send_message" ? { ...n, mediaAssetId: null, mediaKind: null, mediaFilename: null } : n,
                                )
                              }
                            >
                              Remove File
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="field">
                        <label>Then go to step</label>
                        <select
                          value={edgeTarget(graph.edges, node.id, "next")}
                          disabled={!canManage}
                          onChange={(e) => setNodeEdge(node.id, "next", e.target.value)}
                        >
                          {stepTargets}
                        </select>
                      </div>
                    </div>
                  )}

                  {node.type === "interactive_buttons" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="formgrid">
                        <div className="field">
                          <label>Body Text (max 1024 chars)</label>
                          <textarea
                            rows={3}
                            value={node.body}
                            maxLength={FLOW_LIMITS.maxBodyChars}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) => (n.type === "interactive_buttons" ? { ...n, body: e.target.value } : n))
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Footer (optional)</label>
                          <input
                            type="text"
                            value={node.footer ?? ""}
                            maxLength={FLOW_LIMITS.maxFooterChars}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) => (n.type === "interactive_buttons" ? { ...n, footer: e.target.value || null } : n))
                            }
                          />
                        </div>
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-medium">WhatsApp Reply Buttons ({node.buttons.length}/3)</label>
                          {node.buttons.length < FLOW_LIMITS.maxButtons && (
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={!canManage}
                              onClick={() =>
                                mutateNode(node.id, (n) =>
                                  n.type === "interactive_buttons"
                                    ? {
                                        ...n,
                                        buttons: [...n.buttons, { id: `opt${n.buttons.length + 1}_${Date.now().toString(36).slice(-2)}`, title: "New Option" }],
                                      }
                                    : n,
                                )
                              }
                            >
                              + Add Button
                            </button>
                          )}
                        </div>
                        {node.buttons.map((b, bi) => (
                          <div key={b.id} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] items-center">
                            <input
                              type="text"
                              value={b.title}
                              maxLength={FLOW_LIMITS.maxButtonTitleChars}
                              disabled={!canManage}
                              placeholder="Button title (max 20)"
                              onChange={(e) =>
                                mutateNode(node.id, (n) =>
                                  n.type === "interactive_buttons"
                                    ? { ...n, buttons: n.buttons.map((x, j) => (j === bi ? { ...x, title: e.target.value } : x)) }
                                    : n,
                                )
                              }
                            />
                            <select
                              value={edgeTarget(graph.edges, node.id, `btn:${b.id}`)}
                              disabled={!canManage}
                              onChange={(e) => setNodeEdge(node.id, `btn:${b.id}`, e.target.value)}
                            >
                              {stepTargets}
                            </select>
                            {node.buttons.length > 1 && (
                              <button
                                type="button"
                                className="btn sm ghost"
                                disabled={!canManage}
                                onClick={() => {
                                  setNodeEdge(node.id, `btn:${b.id}`, "");
                                  mutateNode(node.id, (n) =>
                                    n.type === "interactive_buttons"
                                      ? { ...n, buttons: n.buttons.filter((_, j) => j !== bi) }
                                      : n,
                                  );
                                }}
                              >
                                <Trash2 aria-hidden style={{ width: 13, height: 13 }} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {renderModularNodeEditor({
                    node,
                    edges: graph.edges,
                    canManage,
                    stepTargets,
                    capturableFields,
                    approvedTemplates,
                    httpConnections,
                    availableFlows: subflowOptions,
                    activeFlowId: activeFlow.id,
                    tenantLlmEnabled,
                    provider,
                    mutateNode,
                    setNodeEdge,
                  })}

                  {node.type === "collect_input" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="field">
                        <label>Prompt Asking Customer for Document / Photo / Reply</label>
                        <textarea
                          rows={2}
                          value={node.promptText}
                          maxLength={FLOW_LIMITS.maxBodyChars}
                          disabled={!canManage}
                          onChange={(e) =>
                            mutateNode(node.id, (n) => (n.type === "collect_input" ? { ...n, promptText: e.target.value } : n))
                          }
                        />
                      </div>
                      <div className="formgrid">
                        <div className="field">
                          <label>Accepted Input</label>
                          <select
                            value={node.inputKind}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "collect_input" ? { ...n, inputKind: e.target.value as CollectInputKind } : n,
                              )
                            }
                          >
                            <option value="media">Photo or PDF Document</option>
                            <option value="document">PDF Document only</option>
                            <option value="image">Image Photo only</option>
                            <option value="text">Text reply</option>
                            <option value="any">Any text or file</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>Multi-page Upload Policy (Max {PRESCRIPTION_COLLECTION_POLICY.maxFiles})</label>
                          <div className="flex items-center gap-2">
                            <label className="inline-flex items-center gap-1.5 text-xs">
                              <input
                                type="checkbox"
                                checked={Boolean(node.allowMultiple)}
                                disabled={!canManage}
                                onChange={(e) =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "collect_input" ? { ...n, allowMultiple: e.target.checked } : n,
                                  )
                                }
                              />
                              Allow multiple pages
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={PRESCRIPTION_COLLECTION_POLICY.maxFiles}
                              value={node.maxFiles ?? 5}
                              style={{ width: 68 }}
                              disabled={!canManage}
                              onChange={(e) =>
                                mutateNode(node.id, (n) =>
                                  n.type === "collect_input"
                                    ? { ...n, maxFiles: Math.max(1, Math.min(5, Number(e.target.value) || 5)) }
                                    : n,
                                )
                              }
                            />
                          </div>
                        </div>
                        <div className="field">
                          <label>Customer Tag Applied</label>
                          <input
                            type="text"
                            value={node.applyTag ?? ""}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "collect_input" ? { ...n, applyTag: e.target.value || null } : n,
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Save to CRM Profile Field (Allowlisted)</label>
                          <select
                            value={node.saveField ?? ""}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "collect_input" ? { ...n, saveField: e.target.value || null } : n,
                              )
                            }
                          >
                            <option value="">-- Only attach to handoff summary --</option>
                            {capturableFields.map((cf) => (
                              <option key={cf.key} value={cf.key}>
                                {cf.label} ({cf.key})
                              </option>
                            ))}
                          </select>
                        </div>
                        {(node.inputKind === "text" || node.inputKind === "any") && (
                          <>
                            <div className="field">
                              <label>Typed Input Validation</label>
                              <select
                                value={node.inputType ?? "TEXT"}
                                disabled={!canManage}
                                onChange={(e) =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "collect_input"
                                      ? { ...n, inputType: e.target.value as CapturableFieldType }
                                      : n,
                                  )
                                }
                              >
                                <option value="TEXT">Plain Text</option>
                                <option value="POSTAL_CODE">Global Postal / ZIP Code ({countryCode})</option>
                                <option value="PINCODE">Indian Pincode (6 digits)</option>
                                <option value="PHONE">International Phone (E.164)</option>
                                <option value="EMAIL">Email Address</option>
                                <option value="NUMBER">Number / Quantity</option>
                                <option value="DATE">Date</option>
                                <option value="DATETIME">Date &amp; Time</option>
                                <option value="BOOLEAN">Yes / No Confirmation</option>
                                <option value="SELECT">Choice Option</option>
                                <option value="MULTI_SELECT">Multiple Choices</option>
                              </select>
                            </div>
                            <div className="field">
                              <label>If Customer Field Already Exists</label>
                              <select
                                value={node.overwritePolicy ?? "REQUIRE_CONFIRMATION"}
                                disabled={!canManage}
                                onChange={(e) =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "collect_input"
                                      ? { ...n, overwritePolicy: e.target.value as OverwritePolicy }
                                      : n,
                                  )
                                }
                              >
                                <option value="FILL_IF_EMPTY">Only Fill If Empty (Safe Default)</option>
                                <option value="REQUIRE_CONFIRMATION">Flag Conflict for Staff Review</option>
                                <option value="ALWAYS_REPLACE">Replace Existing Note</option>
                              </select>
                            </div>
                          </>
                        )}
                        <div className="field">
                          <label>Retry Prompt (if wrong input type)</label>
                          <input
                            type="text"
                            value={node.invalidRetryText ?? ""}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "collect_input" ? { ...n, invalidRetryText: e.target.value || null } : n,
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label>When Submitted -&gt; Next Step</label>
                          <select
                            value={edgeTarget(graph.edges, node.id, "success")}
                            disabled={!canManage}
                            onChange={(e) => setNodeEdge(node.id, "success", e.target.value)}
                          >
                            {stepTargets}
                          </select>
                        </div>
                        <div className="field">
                          <label>If Customer Taps &quot;Talk to Staff&quot;</label>
                          <select
                            value={edgeTarget(graph.edges, node.id, "cancel")}
                            disabled={!canManage}
                            onChange={(e) => setNodeEdge(node.id, "cancel", e.target.value)}
                          >
                            {stepTargets}
                          </select>
                        </div>
                      </div>
                    </div>
                  )}

                  {node.type === "cta_url" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="field">
                        <label>Message Body Above Link Button</label>
                        <textarea
                          rows={2}
                          value={node.body}
                          maxLength={FLOW_LIMITS.maxBodyChars}
                          disabled={!canManage}
                          onChange={(e) =>
                            mutateNode(node.id, (n) => (n.type === "cta_url" ? { ...n, body: e.target.value } : n))
                          }
                        />
                      </div>
                      <div className="formgrid">
                        <div className="field">
                          <label>Button Label (max {FLOW_LIMITS.maxButtonTitleChars} chars)</label>
                          <input
                            type="text"
                            value={node.buttonText}
                            maxLength={FLOW_LIMITS.maxButtonTitleChars}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "cta_url" ? { ...n, buttonText: e.target.value } : n,
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label className="flex items-center gap-1">
                            <ExternalLink aria-hidden style={{ width: 13, height: 13 }} />
                            HTTPS Target URL
                          </label>
                          <input
                            type="url"
                            value={node.url}
                            placeholder="https://..."
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) => (n.type === "cta_url" ? { ...n, url: e.target.value } : n))
                            }
                          />
                          <span className="muted small">Approved domains: {allowedCtaDomains.join(", ")}</span>
                        </div>
                        <div className="field">
                          <label>Footer (optional)</label>
                          <input
                            type="text"
                            value={node.footer ?? ""}
                            maxLength={FLOW_LIMITS.maxFooterChars}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "cta_url" ? { ...n, footer: e.target.value || null } : n,
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Then go to step</label>
                          <select
                            value={edgeTarget(graph.edges, node.id, "next")}
                            disabled={!canManage}
                            onChange={(e) => setNodeEdge(node.id, "next", e.target.value)}
                          >
                            {stepTargets}
                          </select>
                        </div>
                      </div>
                    </div>
                  )}

                  {node.type === "action" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="formgrid">
                        <div className="field">
                          <label>Built-in Action</label>
                          <select
                            value={node.actionKind}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) => {
                                if (n.type !== "action") return n;
                                const nextKind = e.target.value as BotActionKind;
                                return {
                                  ...n,
                                  actionKind: nextKind,
                                  sheetMappings:
                                    nextKind === "push_sheet" && (!n.sheetMappings || n.sheetMappings.length === 0)
                                      ? [
                                          { column: "Customer Input", sourceField: "lastInput" },
                                          { column: "Customer Phone", sourceField: "phone" },
                                        ]
                                      : n.sheetMappings,
                                };
                              })
                            }
                          >
                            <option value="builtin_catalogue">Send Live WhatsApp Catalogue</option>
                            <option value="builtin_reorder">Offer Quick Reorder</option>
                            <option value="tag">Add Customer Tag</option>
                            <option value="push_sheet">Log Lead Row to Google Sheet</option>
                            <option value="opt_out_offers">Unsubscribe Offers</option>
                          </select>
                        </div>
                        {node.actionKind === "tag" && (
                          <div className="field">
                            <label>Tag Name</label>
                            <input
                              type="text"
                              value={node.value ?? ""}
                              disabled={!canManage}
                              onChange={(e) =>
                                mutateNode(node.id, (n) => (n.type === "action" ? { ...n, value: e.target.value || null } : n))
                              }
                            />
                          </div>
                        )}
                        <div className="field">
                          <label>Then go to step</label>
                          <select
                            value={edgeTarget(graph.edges, node.id, "next")}
                            disabled={!canManage}
                            onChange={(e) => setNodeEdge(node.id, "next", e.target.value)}
                          >
                            {stepTargets}
                          </select>
                        </div>
                      </div>
                      {node.actionKind === "push_sheet" && (
                        <div className="rounded-control border border-line bg-sunken/30 p-2.5 space-y-2">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <strong className="inline-flex items-center gap-1.5">
                              <FileSpreadsheet aria-hidden style={{ width: 14, height: 14 }} />
                              Google Sheet Column Mappings (Post-Commit, Formula-Safe)
                            </strong>
                            <button
                              type="button"
                              className="btn sm ghost"
                              disabled={!canManage || (node.sheetMappings?.length ?? 0) >= 8}
                              onClick={() =>
                                mutateNode(node.id, (n) =>
                                  n.type === "action"
                                    ? {
                                        ...n,
                                        sheetMappings: [...(n.sheetMappings ?? []), { column: "Field", sourceField: "name" }],
                                      }
                                    : n,
                                )
                              }
                            >
                              + Column
                            </button>
                          </div>
                          {(node.sheetMappings ?? []).map((m, mIdx) => (
                            <div key={mIdx} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] items-center">
                              <input
                                type="text"
                                placeholder="Sheet Column Header"
                                value={m.column}
                                disabled={!canManage}
                                onChange={(e) =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "action"
                                      ? {
                                          ...n,
                                          sheetMappings: (n.sheetMappings ?? []).map((row, j) =>
                                            j === mIdx ? { ...row, column: e.target.value } : row,
                                          ),
                                        }
                                      : n,
                                  )
                                }
                              />
                              <select
                                value={m.sourceField}
                                disabled={!canManage}
                                onChange={(e) =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "action"
                                      ? {
                                          ...n,
                                          sheetMappings: (n.sheetMappings ?? []).map((row, j) =>
                                            j === mIdx ? { ...row, sourceField: e.target.value } : row,
                                          ),
                                        }
                                      : n,
                                  )
                                }
                              >
                                <option value="lastInput">Last Customer Reply</option>
                                <option value="name">Customer Name</option>
                                <option value="phone">Customer WhatsApp Phone</option>
                                {capturableFields.map((cf) => (
                                  <option key={cf.key} value={cf.key}>
                                    {cf.label} ({cf.key})
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className="btn sm ghost"
                                aria-label="Remove sheet column"
                                disabled={!canManage || (node.sheetMappings?.length ?? 0) <= 1}
                                onClick={() =>
                                  mutateNode(node.id, (n) =>
                                    n.type === "action"
                                      ? {
                                          ...n,
                                          sheetMappings: (n.sheetMappings ?? []).filter((_, j) => j !== mIdx),
                                        }
                                      : n,
                                  )
                                }
                              >
                                ×
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {node.type === "handoff" && (
                    <div className="mt-2.5 space-y-2.5">
                      <div className="field">
                        <label>Final Handoff Reply Sent to Customer</label>
                        <textarea
                          rows={2}
                          value={node.replyText}
                          maxLength={FLOW_LIMITS.maxBodyChars}
                          disabled={!canManage}
                          onChange={(e) =>
                            mutateNode(node.id, (n) => (n.type === "handoff" ? { ...n, replyText: e.target.value } : n))
                          }
                        />
                      </div>
                      <div className="formgrid">
                        <div className="field">
                          <label>Auto-Pause Bot for Staff (minutes)</label>
                          <input
                            type="number"
                            min={15}
                            max={10080}
                            value={node.pauseMinutes ?? 1440}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "handoff" ? { ...n, pauseMinutes: Number(e.target.value) || 1440 } : n,
                              )
                            }
                          />
                        </div>
                        <div className="field">
                          <label>Tag Customer (optional)</label>
                          <input
                            type="text"
                            value={node.applyTag ?? ""}
                            disabled={!canManage}
                            onChange={(e) =>
                              mutateNode(node.id, (n) =>
                                n.type === "handoff" ? { ...n, applyTag: e.target.value || null } : n,
                              )
                            }
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </section>
              );
            })}

            {/* Add New Step Bar */}
            <section className="card" style={{ padding: 14 }}>
              <strong className="text-xs muted block mb-2">
                <T ta="புதிய படி சேர்க்க">+ Add Step to This Flow</T> ({graph.nodes.length}/{FLOW_LIMITS.maxNodes}):
              </strong>
              <div className="flex flex-wrap gap-2">
                {(Object.keys(NODE_TYPE_LABELS) as BotNodeType[]).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="btn sm"
                    disabled={!canManage || graph.nodes.length >= FLOW_LIMITS.maxNodes}
                    onClick={() => addNode(t)}
                  >
                    + {isTa ? NODE_TYPE_LABELS[t].ta : NODE_TYPE_LABELS[t].en}
                  </button>
                ))}
              </div>
            </section>
          </div>

          {/* Right Column: Live Simulator */}
          <div className="lg:sticky lg:top-4">
            <SimulatorPanel
              shopName={client.name}
              flowId={activeFlow.id}
              flowName={flowName || activeFlow.name}
              draftGraph={graph}
              locale={locale}
              enabledLocales={enabledLocales}
              defaultLocale={defaultLocale}
              provider={provider}
              validationErrors={liveValidation.errors}
              validationWarnings={liveValidation.warnings}
            />
          </div>
        </div>
          )}
        </>
      )}
    </div>
  );

  const knowledgePanel = (
    <div style={{ display: "grid", gap: 16, gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
      {missedQuestions.length > 0 && (
        <section className="card">
          <div className="hd">
            <div>
              <h2><T ta="பதில் கிடைக்காத வாடிக்கையாளர் கேள்விகள்">Unanswered Customer Questions (Missed FAQs)</T></h2>
              <p className="muted small">
                <T ta="வாடிக்கையாளர்கள் அடிக்கடி கேட்ட ஆனால் பதில் இல்லாத கேள்விகளை 1 கிளிக்கில் FAQ வரைவாக மாற்றலாம்.">
                  Real customer questions logged safely (scrubbed) with no matching FAQ — promote any to a verified FAQ in 1 click.
                </T>
              </p>
            </div>
            <span className="pill warn">{missedQuestions.length}</span>
          </div>
          <div style={{ display: "grid", gap: 0 }}>
            {missedQuestions.map((m, idx) => (
              <div key={idx} className="row">
                <div className="grow">
                  <div className="t">{m.question}</div>
                  <p className="muted small">Asked {m.count} time(s)</p>
                </div>
                <div className="tools">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={!canManage}
                    onClick={() => {
                      setFaqId("");
                      setFaqQ(m.question);
                      setFaqKeywords(
                        m.question
                          .toLowerCase()
                          .split(/\s+/)
                          .filter((w) => w.length >= 3)
                          .slice(0, 5)
                          .join(", "),
                      );
                      setFaqAnswer("");
                      setFaqEnabled(false);
                      document.getElementById("faq-q")?.focus();
                    }}
                  >
                    Draft FAQ
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
      <section className="card">
        <div className="hd">
          <div>
            <h2><T ta="FAQ & கையேடுகள்">Verified FAQs & Brochure Library</T></h2>
            <p className="muted small">
              <T ta="உங்கள் வணிகத்தின் கேள்விகளுக்கும் PDF கையேடுகளுக்கும் உடனடி பதில். மருத்துவ அளவு, கட்டண தகராறு, OTP ஆகியவை எப்போதும் மனித ஊழியரிடமே செல்லும்.">
                Exact keyword & question matches answer cleanly from your saved entries. Medical dosage, pricing disputes, UTR, and PAN/OTP never use AI.
              </T>
            </p>
          </div>
          <button
            type="button"
            className="btn sm"
            disabled={!canManage || busy}
            onClick={() =>
              start(async () => {
                const res = await safeAction(() => loadStarterKnowledgeAction(businessType));
                toastResult(res);
                router.refresh();
              })
            }
          >
            <BookOpen aria-hidden style={{ width: 14, height: 14 }} />
            <T ta="ஆரம்ப FAQ சேர்">Load Starter FAQs (Draft)</T>
          </button>
        </div>

        <div className="formgrid">
          <div className="field">
            <label htmlFor="faq-q"><T ta="கேள்வி">Customer Question</T></label>
            <input
              id="faq-q"
              type="text"
              value={faqQ}
              onChange={(e) => setFaqQ(e.target.value)}
              placeholder="Do you offer home delivery?"
              disabled={!canManage}
            />
          </div>
          <div className="field">
            <label htmlFor="faq-kw"><T ta="முக்கிய வார்த்தைகள்">Keywords (comma-separated)</T></label>
            <input
              id="faq-kw"
              type="text"
              value={faqKeywords}
              onChange={(e) => setFaqKeywords(e.target.value)}
              placeholder="delivery, home delivery, டெலிவரி"
              disabled={!canManage}
            />
          </div>
          <div className="field">
            <label htmlFor="faq-loc"><T ta="மொழி">Locale</T></label>
            <select id="faq-loc" value={faqLocale} onChange={(e) => setFaqLocale(e.target.value as LocaleCode)} disabled={!canManage}>
              <option value="EN">English</option>
              <option value="TA">தமிழ் (Tamil)</option>
              <option value="TANGLISH">Tanglish / Both</option>
            </select>
          </div>
          <div className="field">
            <label>Optional PDF / Photo Brochure</label>
            <div className="flex items-center gap-2">
              <label className="btn sm" style={{ cursor: canManage ? "pointer" : "not-allowed" }}>
                <Upload aria-hidden style={{ width: 13, height: 13 }} />
                {faqUploading ? "Uploading..." : faqMediaId ? `Attached (${faqMediaId.slice(0, 10)}...)` : "Attach File"}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,application/pdf"
                  className="sr-only"
                  disabled={!canManage || faqUploading}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    setFaqUploading(true);
                    try {
                      const up = await uploadPortalAsset(file);
                      if (!up.ok) return toastResult({ ok: false, message: up.message });
                      setFaqMediaId(up.assetId);
                      toastResult({ ok: true, message: `Attached ${up.filename}.` });
                    } finally {
                      setFaqUploading(false);
                    }
                  }}
                />
              </label>
              {faqMediaId && (
                <button type="button" className="btn sm ghost" onClick={() => setFaqMediaId("")}>
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="field mt-2.5">
          <label htmlFor="faq-ans"><T ta="சரிபார்க்கப்பட்ட பதில்">Verified Answer</T></label>
          <textarea
            id="faq-ans"
            rows={3}
            value={faqAnswer}
            onChange={(e) => setFaqAnswer(e.target.value)}
            placeholder="Write the exact answer your customers will receive..."
            disabled={!canManage}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
          <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={faqEnabled} onChange={(e) => setFaqEnabled(e.target.checked)} disabled={!canManage} />
            <T ta="உடனே இயக்கவும்">Active for live replies</T>
          </label>
          <div className="tools">
            {faqId && (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => {
                  setFaqId("");
                  setFaqQ("");
                  setFaqKeywords("");
                  setFaqAnswer("");
                  setFaqMediaId("");
                  setFaqEnabled(true);
                }}
              >
                Cancel Edit
              </button>
            )}
            <button
              type="button"
              className="btn sm primary"
              disabled={!canManage || busy}
              onClick={() =>
                start(async () => {
                  const res = await safeAction(() =>
                    saveKnowledgeItemAction({
                      id: faqId || undefined,
                      question: faqQ,
                      keywords: faqKeywords,
                      answer: faqAnswer,
                      mediaAssetId: faqMediaId || null,
                      locale: faqLocale,
                      enabled: faqEnabled,
                    }),
                  );
                  toastResult(res);
                  if (res.ok) {
                    setFaqId("");
                    setFaqQ("");
                    setFaqKeywords("");
                    setFaqAnswer("");
                    setFaqMediaId("");
                    router.refresh();
                  }
                })
              }
            >
              <T ta={faqId ? "புதுப்பி" : "FAQ சேமி"}>{faqId ? "Update FAQ" : "Save FAQ"}</T>
            </button>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="hd">
          <h2><T ta="சேமிக்கப்பட்ட FAQ-கள்">Saved FAQs</T> ({initialKnowledge.length})</h2>
        </div>
        {initialKnowledge.length === 0 ? (
          <p className="muted small">No FAQs added yet. Use Load Starter FAQs above or create your own.</p>
        ) : (
          <div style={{ display: "grid", gap: 0 }}>
            {initialKnowledge.map((k) => (
              <div key={k.id} className="row">
                <div className="grow">
                  <div className="t">
                    {k.question}{" "}
                    <span className={`pill ${k.enabled ? "ok" : "mute"}`}>{k.enabled ? "ACTIVE" : "DRAFT"}</span>
                    <span className="pill info">{k.locale}</span>
                    {k.mediaAssetId && <span className="pill mute">PDF / File</span>}
                  </div>
                  <p className="muted small">{k.answer}</p>
                  <p className="muted small">Keywords: {k.keywords.join(", ")}</p>
                </div>
                <div className="tools">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage}
                    onClick={() => {
                      setFaqId(k.id);
                      setFaqQ(k.question);
                      setFaqKeywords(k.keywords.join(", "));
                      setFaqAnswer(k.answer);
                      setFaqMediaId(k.mediaAssetId ?? "");
                      setFaqLocale((k.locale as LocaleCode) || "EN");
                      setFaqEnabled(k.enabled);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!canManage || busy}
                    onClick={() =>
                      start(async () => {
                        const res = await safeAction(() =>
                          saveKnowledgeItemAction({
                            id: k.id,
                            question: k.question,
                            keywords: k.keywords,
                            answer: k.answer,
                            mediaAssetId: k.mediaAssetId,
                            locale: (k.locale as LocaleCode) || "EN",
                            enabled: !k.enabled,
                          }),
                        );
                        toastResult(res);
                        router.refresh();
                      })
                    }
                  >
                    {k.enabled ? "Disable" : "Enable"}
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage || busy}
                    aria-label={`Delete FAQ ${k.question}`}
                    onClick={async () => {
                      if (!(await confirmAction(`Delete FAQ "${k.question}"?`))) return;
                      start(async () => {
                        toastResult(await safeAction(() => deleteKnowledgeItemAction(k.id)));
                        router.refresh();
                      });
                    }}
                  >
                    <Trash2 aria-hidden style={{ width: 14, height: 14 }} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="card">
        <div className="hd">
          <div>
            <h2><T ta="பயிற்சி ஆவணங்கள் (AI)">Knowledge Documents &amp; Policies (RAG Chunks)</T></h2>
            <p className="muted small">
              Index verified return policies, store guides, or brochures cleanly into your workspace&apos;s isolated AI search index. Retrieved document chunks are strictly treated as untrusted reference text scoped only to this business.
            </p>
          </div>
          <span className="pill info">{knowledgeDocs.length} doc(s)</span>
        </div>

        <div className="formgrid">
          <div className="field">
            <label htmlFor="doc-title">Document Title</label>
            <input
              id="doc-title"
              type="text"
              value={docTitle}
              disabled={!canManage}
              placeholder="Shipping & Return Policy 2026"
              onChange={(e) => setDocTitle(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="doc-lang">Language (BCP 47)</label>
            <select id="doc-lang" value={docLang} disabled={!canManage} onChange={(e) => setDocLang(e.target.value)}>
              {SUPPORTED_GLOBAL_LOCALES.map((l) => (
                <option key={l.languageTag} value={l.languageTag}>
                  {l.displayName} ({l.languageTag})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="doc-class">Classification</label>
            <select
              id="doc-class"
              value={docClass}
              disabled={!canManage}
              onChange={(e) => setDocClass(e.target.value as "PUBLIC" | "INTERNAL" | "SENSITIVE")}
            >
              <option value="PUBLIC">PUBLIC (Allowed in AI Agent replies)</option>
              <option value="INTERNAL">INTERNAL (Excluded from public AI)</option>
              <option value="SENSITIVE">SENSITIVE (Excluded from public AI)</option>
            </select>
          </div>
        </div>

        <div className="field mt-2.5">
          <label htmlFor="doc-body">Policy / Brochure Text</label>
          <textarea
            id="doc-body"
            rows={3}
            value={docText}
            disabled={!canManage}
            placeholder="Paste verified return policy, delivery zones, or product manual details..."
            onChange={(e) => setDocText(e.target.value)}
          />
        </div>

        <div className="tools mt-3">
          <button
            type="button"
            className="btn sm primary"
            disabled={!canManage || busy}
            onClick={() =>
              start(async () => {
                const res = await safeAction(() =>
                  ingestKnowledgeDocumentAction({
                    title: docTitle,
                    rawText: docText,
                    languageTag: docLang,
                    classification: docClass,
                  }),
                );
                toastResult(res);
                if (res.ok) {
                  setDocTitle("");
                  setDocText("");
                  router.refresh();
                }
              })
            }
          >
            <BookOpen aria-hidden style={{ width: 14, height: 14 }} />
            Index Knowledge Document
          </button>
        </div>

        {knowledgeDocs.length > 0 && (
          <div className="mt-4 border-t border-line pt-2" style={{ display: "grid", gap: 0 }}>
            {knowledgeDocs.map((doc) => (
              <div key={doc.title} className="row">
                <div className="grow">
                  <div className="t">
                    {doc.title} <span className="pill info">{doc.chunks} chunk(s)</span>{" "}
                    <span className="pill mute">{doc.languageTag}</span>{" "}
                    <span className={`pill ${doc.classification === "PUBLIC" ? "ok" : "warn"}`}>{doc.classification}</span>
                  </div>
                </div>
                <div className="tools">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage || busy}
                    aria-label={`Delete knowledge doc ${doc.title}`}
                    onClick={async () => {
                      if (!(await confirmAction(`Remove indexed chunks for "${doc.title}"?`))) return;
                      start(async () => {
                        toastResult(await safeAction(() => deleteKnowledgeDocAction(doc.title)));
                        router.refresh();
                      });
                    }}
                  >
                    <Trash2 aria-hidden style={{ width: 14, height: 14 }} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );

  const activityPanel = (
    <section className="card">
      <div className="hd">
        <div>
          <h2><T ta="சாட்பாட் செயல்பாட்டு பதிவு">Recent Chatbot Decisions & Shadow Logs</T></h2>
          <p className="muted small">
            <T ta="சோதனை (Shadow) மற்றும் நேரலை (Engine) முறைகளில் எந்த பாய்வு எப்போது இயங்கியது என்பதை இங்கே பார்க்கலாம்.">
              Inspect every Shadow test match, Live flow transition, and bot-loop suppression safely logged per tenant.
            </T>
          </p>
        </div>
      </div>
      {decisions.length === 0 ? (
        <p className="muted small">No automation decisions recorded yet for this workspace.</p>
      ) : (
        <div style={{ display: "grid", gap: 0 }}>
          {decisions.map((d) => (
            <div key={d.id} className="row">
              <div className="grow">
                <div className="t">
                  {d.customerName} · <span className="pill info">{d.action}</span>{" "}
                  <span className={`pill ${d.executed ? "ok" : "warn"}`}>{d.mode} · {d.executed ? "sent" : "dry-run"}</span>
                </div>
                {d.detail && <p className="muted small">{d.detail}</p>}
              </div>
              <span className="muted small">{new Date(d.createdAt).toLocaleString("en-IN")}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );

  const buttonRulesPanel = (
    <section className="card">
      <div className="hd">
        <div>
          <h2><T ta="டெம்ப்ளேட் பொத்தான் விதிகள்">Template Button Actions</T></h2>
          <p className="muted small">
            You currently have <strong>{buttonActionsCount}</strong> active template button rule(s) plus campaign scheduling automations.
          </p>
        </div>
        <div className="tools">
          <Link className="btn sm" href="/dashboard/templates">
            Templates
          </Link>
          <Link className="btn sm primary" href="/dashboard/campaigns#auto">
            Campaign Automations
          </Link>
        </div>
      </div>
    </section>
  );

  return (
    <div style={{ display: "grid", gap: 16, gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
      {/* Plain-Language Explainer Guide */}
      <HowItWorksBanner />

      {/* Workspace Vertical, Global Identity & Rollout Safety Card */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck aria-hidden style={{ width: 17, height: 17 }} />
              <T ta="பணியிட பாதுகாப்பு மற்றும் இயக்கம்">Workspace Vertical, Rollout & Safety</T>
            </h2>
            <p className="muted small">
              <T ta="முதலில் Test (Shadow) முறையில் சோதித்து, பின் Live Chatbot முறையை இயக்கவும். எப்போது வேண்டுமானாலும் Legacy-க்கு மாற்றலாம்.">
                Verify safely in Shadow mode before switching Live Engine on. Revert to Built-in Legacy anytime in 1 click.
              </T>
            </p>
          </div>
          <div className="tools">
            <span className={`pill ${mode === "engine" ? "ok" : mode === "shadow" ? "warn" : "mute"}`}>
              Mode: {mode === "engine" ? "LIVE ENGINE" : mode === "shadow" ? "SHADOW TEST" : "LEGACY BUILT-IN"}
            </span>
          </div>
        </div>

        <div className="formgrid">
          <div className="field">
            <label htmlFor="ws-biz"><T ta="வணிக வகை">Business Vertical</T></label>
            <select id="ws-biz" value={businessType} onChange={(e) => setBusinessType(e.target.value)} disabled={!canManage}>
              {BUSINESS_TYPES.map((b) => (
                <option key={b.id} value={b.id}>{b.label}</option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="ws-loc"><T ta="பதில் மொழி">Reply Language</T></label>
            <select id="ws-loc" value={locale} onChange={(e) => setLocale(e.target.value as LocaleCode)} disabled={!canManage}>
              <option value="AUTO">Auto-detect (Tamil / English)</option>
              <option value="EN">English</option>
              <option value="TA">தமிழ் (Tamil)</option>
              <option value="TANGLISH">Tanglish / Bilingual</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ws-mode"><T ta="இயக்க நிலை">Rollout Mode</T></label>
            <select id="ws-mode" value={mode} onChange={(e) => setMode(e.target.value)} disabled={!canManage}>
              <option value="legacy">Legacy (Built-in Assistant Only)</option>
              <option value="shadow">Shadow (Log Matches Quietly, No Bot Sends)</option>
              <option value="engine">Live Chatbot Engine</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ws-pause"><T ta="ஊழியர் இடைநிறுத்த நேரம் (நிமிடம்)">Staff Pause Window (mins)</T></label>
            <input
              id="ws-pause"
              type="number"
              min={5}
              max={1440}
              value={staffPauseMinutes}
              disabled={!canManage}
              onChange={(e) => setStaffPauseMinutes(Number(e.target.value) || 120)}
            />
          </div>

          <div className="field">
            <label htmlFor="ws-country"><T ta="நாடு & நாணயம்">Country (ISO) &amp; Currency</T></label>
            <div className="flex gap-2">
              <select
                id="ws-country"
                value={countryCode}
                disabled={!canManage}
                onChange={(e) => {
                  const cc = e.target.value;
                  setCountryCode(cc);
                  const preset = GLOBAL_COUNTRY_PRESETS.find((p) => p.countryCode === cc);
                  if (preset) {
                    setDefaultCurrency(preset.defaultCurrency);
                    setDefaultLocale(preset.defaultLocale);
                    setTimezone(preset.timezone);
                    if (!enabledLocales.includes(preset.defaultLocale)) {
                      setEnabledLocales((prev) => [preset.defaultLocale, ...prev].slice(0, 6));
                    }
                  }
                }}
              >
                {GLOBAL_COUNTRY_PRESETS.map((p) => (
                  <option key={p.countryCode} value={p.countryCode}>
                    {p.name} ({p.countryCode})
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="Currency code"
                maxLength={3}
                value={defaultCurrency}
                disabled={!canManage}
                style={{ width: 72 }}
                onChange={(e) => setDefaultCurrency(e.target.value.toUpperCase())}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="ws-tz"><T ta="நேர மண்டலம்">IANA Timezone &amp; Primary Locale</T></label>
            <div className="flex gap-2">
              <input
                id="ws-tz"
                type="text"
                value={timezone}
                disabled={!canManage}
                placeholder="Asia/Kolkata"
                onChange={(e) => setTimezone(e.target.value)}
              />
              <select
                aria-label="Default BCP 47 locale"
                value={defaultLocale}
                disabled={!canManage}
                onChange={(e) => {
                  const dl = e.target.value;
                  setDefaultLocale(dl);
                  if (!enabledLocales.includes(dl)) setEnabledLocales((prev) => [dl, ...prev]);
                }}
                style={{ width: 150 }}
              >
                {SUPPORTED_GLOBAL_LOCALES.map((l) => (
                  <option key={l.languageTag} value={l.languageTag}>
                    {l.displayName}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
          <strong className="muted">Enabled Customer Languages:</strong>
          {SUPPORTED_GLOBAL_LOCALES.slice(0, 9).map((l) => {
            const on = enabledLocales.includes(l.languageTag);
            return (
              <label key={l.languageTag} className="inline-flex items-center gap-1 rounded border border-line px-2 py-0.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!canManage || (on && enabledLocales.length === 1)}
                  onChange={(e) => {
                    if (e.target.checked) setEnabledLocales((prev) => [...new Set([...prev, l.languageTag])]);
                    else setEnabledLocales((prev) => prev.filter((x) => x !== l.languageTag));
                  }}
                />
                {l.languageTag}
              </label>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mt-3 pt-3 border-t border-line">
          <div className="flex flex-wrap items-center gap-2 text-xs muted">
            <Sparkles aria-hidden style={{ width: 14, height: 14 }} />
            <span>
              FAQ AI Phrasing:{" "}
              <strong>{tenantLlmEnabled ? "Enabled (Grounded Public Facts Only)" : "Off (Deterministic Only)"}</strong>
            </span>
            {isAdmin && (
              <label className="inline-flex items-center gap-1.5 ml-2">
                <input
                  type="checkbox"
                  checked={tenantLlmEnabled}
                  onChange={(e) => setTenantLlmEnabled(e.target.checked)}
                />
                Admin Opt-in Toggle
              </label>
            )}
          </div>
          <button
            type="button"
            className="btn sm primary"
            disabled={!canManage || busy}
            onClick={() =>
              start(async () => {
                const res = await safeAction(() =>
                  updateWorkspaceBotSettingsAction({
                    businessType,
                    automationLocale: locale,
                    staffPauseMinutes,
                    automationMode: mode,
                    countryCode,
                    defaultLocale,
                    defaultCurrency,
                    timezone,
                    enabledLocales,
                    ...(isAdmin ? { tenantLlmEnabled } : {}),
                  }),
                );
                toastResult(res);
                router.refresh();
              })
            }
          >
            <CheckCircle2 aria-hidden style={{ width: 14, height: 14 }} />
            <T ta="அமைப்புகளைச் சேமி">Save Workspace Settings</T>
          </button>
        </div>
      </section>

      <Tabs
        label="Chatbot Builder sections"
        tabs={[
          { id: "flows", label: "Flows & Simulator", ta: "பாய்வுகள் & சோதனை", count: initialFlows.length },
          { id: "knowledge", label: "FAQs & Brochures", ta: "கேள்வி-பதில்கள்", count: initialKnowledge.length + knowledgeDocs.length },
          { id: "connectors", label: "Connectors & Quotas", ta: "இணைப்புகள் & வரம்புகள்", count: httpConnections.length },
          { id: "activity", label: "Activity Log", ta: "செயல்பாட்டு பதிவு", count: decisions.length },
          { id: "buttons", label: "Button Rules", ta: "பொத்தான் விதிகள்", count: buttonActionsCount },
        ]}
        panels={{
          flows: flowsPanel,
          knowledge: knowledgePanel,
          connectors: (
            <IntegrationsPanel
              canManage={canManage}
              isAdmin={isAdmin}
              provider={provider}
              httpConnections={httpConnections}
              whatsAppNumbers={whatsAppNumbers}
              voiceTranscriptionEnabled={Boolean(client.voiceTranscriptionEnabled)}
              voiceDailyMinutesLimit={client.voiceDailyMinutesLimit ?? 30}
              voicePolicyVersion={client.voicePolicyVersion ?? "v1"}
              aiDailyTokenLimit={client.aiDailyTokenLimit ?? 50000}
              aiRpmLimit={client.aiRpmLimit ?? 20}
            />
          ),
          activity: activityPanel,
          buttons: buttonRulesPanel,
        }}
      />
    </div>
  );
}
