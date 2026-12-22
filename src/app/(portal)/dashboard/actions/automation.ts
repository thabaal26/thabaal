"use server";

import { revalidatePath } from "next/cache";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { Prisma } from "@prisma/client";
import { getScope } from "@/lib/session";
import { BUSINESS_TYPES, type BusinessTypeId } from "@/lib/business-types";
import { lookupKnowledgeDeterministic } from "@/lib/engine/bot-knowledge";
import {
  deleteTenantKnowledgeDoc,
  ingestDocumentTextChunks,
  syncKnowledgeItemToChunks,
  type KnowledgeClassification,
} from "@/lib/engine/knowledge-chunks";
import { simulateFlowSequence, type FlowContextVars, type SimulateSequenceInput } from "@/lib/engine/flow-engine-core";
import { extractMediaIdsFromGraph, publishBotFlow, rollbackBotFlowVersion } from "@/lib/engine/flow-runner";
import { seal } from "@/lib/secret-box";
import { validateConnectorHost } from "@/lib/engine/http-connector";
import { generateWhatsAppFlowKeyPair } from "@/lib/engine/wa-flows-crypto";
import {
  isValidBcp47Tag,
  isValidCurrencyCode,
  isValidIanaTimezone,
  normalizeLegacyLocaleToken,
  resolveConversationLocale,
} from "@/lib/engine/i18n-flow";
import { createDraftSandboxAttempt } from "@/lib/engine/sandbox";
import {
  FLOW_LIMITS,
  validateBotGraph,
  type BotGraphV1,
  type FlowRegistryEntry,
  type LocaleCode,
  type MatchMode,
  type TriggerType,
} from "@/lib/engine/flow-schema";
import { STARTER_BLUEPRINTS, starterKnowledgeOf } from "@/lib/engine/starter-blueprints";
import { normalizeChatText } from "@/lib/engine/text-guard";
import { readFields } from "@/lib/custom-fields";
import {
  AUTOMATION_BUILTIN_FIELDS,
  CTA_DOMAIN_PREFIX,
  extractClientAllowedDomains,
  normalizeAllowedDomain,
} from "@/lib/engine/field-registry";
import { db } from "@/lib/db";
import { clearAutomationModeCache, getSettings } from "@/lib/provider";
import { cleanAction, quickReplies, type ButtonActionInput } from "@/lib/engine/keys";
import { asMode, AUTO_REPLY_OFF_MODE } from "@/lib/engine/buttons";
import { pauseChat, resumeChat, resumeFromBotHandoff } from "@/lib/engine/conversation";
import { mine, owned, requireAdmin, requireManager, requireOrderAccess, requireUser } from "@/lib/session";
import type { ActionResult } from "./templates";

// Automatic replies (lib/engine): what a template's quick-reply button does when tapped, pausing and resuming
// automatic replies in one chat, and (admins) a business's automation mode. Every lookup is limited to the
// signed-in business; a record of another business is "not found".

/** Saves what one quick-reply button of a template does (managers). */
export async function saveButtonAction(templateId: string, buttonKey: string, input: ButtonActionInput): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const t = await db.template.findUnique({ where: { id: templateId }, select: { clientId: true, buttons: true } });
  if (!t || !mine(s, t.clientId)) return { ok: false, message: "Template not found." };
  if (!quickReplies(t.buttons).some((b) => b.key === buttonKey)) return { ok: false, message: "That button isn't on this template." };
  const checked = cleanAction(input);
  if (!checked.ok) return { ok: false, message: checked.error };
  const data = { action: checked.value.action, value: checked.value.value, replyText: checked.value.replyText, enabled: checked.value.enabled };
  await db.buttonAction.upsert({
    where: { templateId_buttonKey: { templateId, buttonKey } },
    create: { clientId: t.clientId, templateId, buttonKey, ...data },
    update: data,
  });
  revalidatePath(`/dashboard/templates/${templateId}`);
  return { ok: true, message: "Saved. Taps on this button now get this action (when automatic actions are on for your business)." };
}

/** The button goes back to today's built-in reply (managers). */
export async function removeButtonAction(templateId: string, buttonKey: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const r = await db.buttonAction.deleteMany({ where: { templateId, buttonKey, ...owned(s) } });
  if (!r.count) return { ok: false, message: "Nothing to remove." };
  revalidatePath(`/dashboard/templates/${templateId}`);
  return { ok: true, message: "Removed. This button gets the built-in reply again." };
}

async function ownCustomer(customerId: string) {
  const s = await requireOrderAccess();
  if ("denied" in s) return { error: s.denied };
  const c = await db.customer.findFirst({ where: { id: customerId, ...owned(s) }, select: { id: true, clientId: true } });
  return c ? { c } : { error: "Customer not found." };
}

/** Automatic replies off for this customer until staff resume them (staff and managers). */
export async function pauseChatReplies(customerId: string): Promise<ActionResult> {
  const r = await ownCustomer(customerId);
  if ("error" in r) return { ok: false, message: r.error! };
  const u = await requireUser();
  await pauseChat(r.c.clientId, r.c.id, null, u.name || u.email || "Staff");
  revalidatePath("/dashboard/replies");
  return { ok: true, message: "Automatic replies paused for this chat. Your team answers until you resume them." };
}

/** Automatic replies on again for this customer, also right after a staff reply (staff and managers). */
export async function resumeChatReplies(customerId: string): Promise<ActionResult> {
  const r = await ownCustomer(customerId);
  if ("error" in r) return { ok: false, message: r.error! };
  await resumeChat(r.c.clientId, r.c.id);
  revalidatePath("/dashboard/replies");
  return { ok: true, message: "Automatic replies are on again for this chat." };
}

/** A business's automation mode and staff quiet time (admins only). */
export async function saveAutomationSettings(clientId: string, input: { mode: string; staffPauseMinutes: number }): Promise<ActionResult> {
  const s = await requireAdmin();
  if ("denied" in s) return { ok: false, message: s.denied };
  const mode = asMode(input.mode);
  if (mode !== input.mode) return { ok: false, message: "Pick a mode." };
  if (!Number.isInteger(input.staffPauseMinutes) || input.staffPauseMinutes < 5 || input.staffPauseMinutes > 24 * 60)
    return { ok: false, message: "Quiet time after a staff reply must be 5 minutes to 24 hours." };
  const r = await db.client.updateMany({ where: { id: clientId }, data: { automationMode: mode, staffPauseMinutes: input.staffPauseMinutes } });
  if (!r.count) return { ok: false, message: "Client not found." };
  clearAutomationModeCache(clientId);
  revalidatePath(`/admin/clients/${clientId}`);
  revalidatePath("/dashboard/replies");
  return {
    ok: true,
    message:
      mode === "engine"
        ? "Automatic actions are on: mapped buttons run their saved action."
        : mode === "shadow"
          ? "Testing: Thabaal logs what mapped buttons would do; customers still get today's replies."
          : "Automatic actions are off: customers get today's built-in replies.",
  };
}

/** Global 1-click Auto-Reply ON/OFF master switch for all WhatsApp numbers of this workspace (managers & admins). */
export async function setWorkspaceAutoReplyAction(enabled: boolean): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const clientId = s.clientId!;
  let nextMode: string = AUTO_REPLY_OFF_MODE;
  if (enabled) {
    const publishedFlows = await db.botFlow.count({ where: { clientId, status: "PUBLISHED" } });
    nextMode = publishedFlows > 0 ? "engine" : "legacy";
  }
  await db.client.update({ where: { id: clientId }, data: { automationMode: nextMode } });
  clearAutomationModeCache(clientId);
  safeRevalidatePath("/dashboard/replies");
  safeRevalidatePath("/dashboard/automations");
  return {
    ok: true,
    message: enabled
      ? "Auto-reply turned ON for all WhatsApp numbers."
      : "Auto-reply turned OFF for all WhatsApp numbers. Messages still arrive in Chats for manual replies.",
  };
}

const VALID_TRIGGERS = new Set<TriggerType>(["KEYWORD", "GREETING", "BUTTON", "MEDIA_DIRECT", "DEFAULT_MENU", "CTWA_AD"]);
const VALID_MATCH_MODES = new Set<MatchMode>(["exact", "contains"]);
const VALID_LOCALES = new Set<LocaleCode>(["AUTO", "EN", "TA", "TANGLISH"]);
const VALID_BIZ_TYPES = new Set<string>(BUSINESS_TYPES.map((b) => b.id));
const MAX_FLOWS_PER_CLIENT = 25;
const MAX_KNOWLEDGE_PER_CLIENT = 100;

function cleanKeywords(raw: string[] | string): string[] {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    const trimmed = String(item ?? "").trim().slice(0, FLOW_LIMITS.maxKeywordChars);
    const norm = normalizeChatText(trimmed);
    if (!trimmed || !norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= FLOW_LIMITS.maxKeywords) break;
  }
  return out;
}

async function ownedMediaIdSet(clientId: string, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Set();
  const rows = await db.portalUploadedImage.findMany({
    where: { id: { in: unique }, clientId },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

function revalidateAutomationPaths(clientId: string) {
  safeRevalidatePath("/dashboard/automations");
  safeRevalidatePath("/dashboard/campaigns");
  safeRevalidatePath("/dashboard/settings");
  safeRevalidatePath(`/admin/clients/${clientId}`);
}

/** Seeds a prebuilt vertical blueprint flow strictly as a safe DRAFT for the active workspace. */
export async function createBotFlowFromBlueprintAction(
  blueprintKey: string,
): Promise<ActionResult & { flowId?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const allSeeds = Object.values(STARTER_BLUEPRINTS).flat();
  const seed = allSeeds.find((b) => b.key === blueprintKey);
  if (!seed) return { ok: false, message: "Selected starter blueprint was not found." };

  const count = await db.botFlow.count({ where: { clientId: s.clientId } });
  if (count >= MAX_FLOWS_PER_CLIENT) {
    return { ok: false, message: `You can keep up to ${MAX_FLOWS_PER_CLIENT} flows per business. Delete an unused flow first.` };
  }

  const created = await db.botFlow.create({
    data: {
      clientId: s.clientId,
      name: seed.name,
      triggerType: seed.triggerType,
      keywords: [...seed.keywords],
      matchMode: seed.matchMode,
      status: "DRAFT",
      priority: seed.priority,
      version: 1,
      draftGraph: structuredClone(seed.graph) as unknown as Prisma.InputJsonValue,
      publishedGraph: Prisma.DbNull,
    },
    select: { id: true, name: true },
  });

  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Added "${created.name}" as a draft. Review and publish when ready.`, flowId: created.id };
}

/** Creates a minimal starter DRAFT flow with a built-in human handoff node. */
export async function createBlankBotFlowAction(input?: {
  name?: string;
  triggerType?: TriggerType;
}): Promise<ActionResult & { flowId?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const [count, clientLoc] = await Promise.all([
    db.botFlow.count({ where: { clientId: s.clientId } }),
    db.client.findUnique({ where: { id: s.clientId }, select: { countryCode: true, defaultLocale: true } }),
  ]);
  if (count >= MAX_FLOWS_PER_CLIENT) {
    return { ok: false, message: `You can keep up to ${MAX_FLOWS_PER_CLIENT} flows per business.` };
  }

  const isIndiaOrTamil = (clientLoc?.countryCode ?? "IN") === "IN" || (clientLoc?.defaultLocale ?? "").startsWith("ta");
  const name = (input?.name ?? "Custom Flow").trim().slice(0, 80) || "Custom Flow";
  const triggerType: TriggerType = input?.triggerType && VALID_TRIGGERS.has(input.triggerType) ? input.triggerType : "KEYWORD";
  const starterGraph: BotGraphV1 = {
    schemaVersion: 1,
    startNodeId: "welcome",
    nodes: [
      {
        id: "welcome",
        type: "interactive_buttons",
        label: "Welcome Prompt",
        body: isIndiaOrTamil
          ? "Vanakkam {name}! Welcome to *{shop}*. How can we help you today?"
          : "Hello {name}! Welcome to *{shop}*. How can we help you today?",
        footer: "{shop}",
        buttons: [
          { id: "opt1", title: "View Catalogue" },
          { id: "opt2", title: "Talk to Staff" },
        ],
      },
      {
        id: "cat_act",
        type: "action",
        label: "Send Catalogue",
        actionKind: "builtin_catalogue",
      },
      {
        id: "handoff_staff",
        type: "handoff",
        label: "Hand over to Staff",
        replyText: "Thanks {name}! Our {shop} team will reply to you right away.",
        pauseMinutes: 1440,
        applyTag: "needs-staff",
      },
    ],
    edges: [
      { id: "e_1", sourceNodeId: "welcome", sourceHandle: "btn:opt1", targetNodeId: "cat_act" },
      { id: "e_2", sourceNodeId: "welcome", sourceHandle: "btn:opt2", targetNodeId: "handoff_staff" },
      { id: "e_3", sourceNodeId: "cat_act", sourceHandle: "next", targetNodeId: "handoff_staff" },
    ],
  };

  const created = await db.botFlow.create({
    data: {
      clientId: s.clientId,
      name,
      triggerType,
      keywords: triggerType === "KEYWORD" ? ["help", "price"] : [],
      matchMode: "contains",
      status: "DRAFT",
      priority: 100,
      version: 1,
      draftGraph: starterGraph as unknown as Prisma.InputJsonValue,
      publishedGraph: Prisma.DbNull,
    },
    select: { id: true, name: true },
  });

  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Created "${created.name}" draft.`, flowId: created.id };
}

async function loadTenantGraphPolicy(clientId: string) {
  const [settings, cfg, activeConnections, tenantFlows] = await Promise.all([
    getSettings(),
    db.client.findUnique({
      where: { id: clientId },
      select: {
        name: true,
        automationLocale: true,
        countryCode: true,
        defaultLocale: true,
        defaultCurrency: true,
        timezone: true,
        enabledLocales: true,
        website: true,
        enabledBlueprints: true,
        customFields: true,
      },
    }),
    db.tenantHttpConnection.findMany({
      where: { clientId, active: true },
      select: { id: true },
    }),
    db.botFlow.findMany({
      where: { clientId },
      select: { id: true, name: true, status: true, version: true, publishedGraph: true, draftGraph: true },
    }),
  ]);
  const allowedCtaDomains = cfg ? extractClientAllowedDomains(cfg) : ["thabaal.in"];
  const customFields = readFields(cfg?.customFields, "customer");
  const allowedSaveFields = new Set<string>([
    ...Object.keys(AUTOMATION_BUILTIN_FIELDS),
    ...customFields.map((f) => f.key),
  ]);
  const enabledLocales = cfg?.enabledLocales ?? ["en-IN", "ta-IN"];
  const allowedConnectionIds = new Set(activeConnections.map((c) => c.id));
  const flowRegistry = new Map<string, FlowRegistryEntry>(
    tenantFlows.map((tf) => [
      tf.id,
      {
        id: tf.id,
        name: tf.name,
        status: tf.status,
        version: tf.version,
        graph: ((tf.publishedGraph ?? tf.draftGraph) as unknown) as BotGraphV1,
      },
    ]),
  );
  return { cfg, allowedCtaDomains, allowedSaveFields, enabledLocales, allowedConnectionIds, provider: settings.provider, flowRegistry };
}

/** Saves changes ONLY to draftGraph; never alters active publishedGraph snapshots mid-session. */
export async function saveBotFlowDraftAction(input: {
  flowId: string;
  name: string;
  triggerType: TriggerType;
  keywords: string[] | string;
  matchMode: MatchMode;
  priority: number;
  draftGraph: BotGraphV1;
}): Promise<ActionResult & { validation?: { ok: boolean; errors: string[]; warnings: string[] } }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const flow = await db.botFlow.findUnique({ where: { id: input.flowId } });
  if (!flow || !mine(s, flow.clientId)) return { ok: false, message: "Flow not found." };

  const name = input.name.trim().slice(0, 80);
  if (name.length < 2) return { ok: false, message: "Give the flow a clear name (at least 2 characters)." };
  if (!VALID_TRIGGERS.has(input.triggerType)) return { ok: false, message: "Invalid trigger type." };
  const matchMode: MatchMode = VALID_MATCH_MODES.has(input.matchMode) ? input.matchMode : "contains";
  const priority = Math.max(1, Math.min(999, Math.round(Number(input.priority) || 100)));
  const keywords = cleanKeywords(input.keywords);

  const [ownedMediaIds, policy] = await Promise.all([
    ownedMediaIdSet(s.clientId, extractMediaIdsFromGraph(input.draftGraph)),
    loadTenantGraphPolicy(s.clientId),
  ]);
  const check = validateBotGraph(input.draftGraph, {
    selfFlowId: flow.id,
    requirePublished: false,
    ownedMediaIds,
    allowedCtaDomains: policy.allowedCtaDomains,
    allowedSaveFields: policy.allowedSaveFields,
    enabledLocales: policy.enabledLocales,
    allowedConnectionIds: policy.allowedConnectionIds,
    provider: policy.provider,
    flowRegistry: policy.flowRegistry,
  });
  if (!check.ok) {
    return { ok: false, message: check.errors[0] || "Flow has structural errors.", validation: check };
  }

  await db.botFlow.updateMany({
    where: { id: flow.id, clientId: s.clientId },
    data: {
      name,
      triggerType: input.triggerType,
      keywords,
      matchMode,
      priority,
      draftGraph: structuredClone(input.draftGraph) as unknown as Prisma.InputJsonValue,
    },
  });

  revalidateAutomationPaths(s.clientId);
  return {
    ok: true,
    message: check.warnings.length ? `Saved draft (${check.warnings[0]}).` : "Draft saved.",
    validation: check,
  };
}

/** Validates, freezes an immutable `publishedGraph` snapshot, and promotes the flow to PUBLISHED. */
export async function publishBotFlowAction(input: {
  flowId: string;
  expectedVersion: number;
}): Promise<ActionResult & { version?: number }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const user = await requireUser();

  const res = await publishBotFlow({
    flowId: input.flowId,
    clientId: s.clientId,
    expectedVersion: input.expectedVersion,
    publishedById: user.id,
  });
  if (!res.ok) return { ok: false, message: res.error };

  revalidateAutomationPaths(s.clientId);
  return {
    ok: true,
    message: `Published "${res.flowName}" (v${res.version}). Enable Live Engine mode to run it on WhatsApp.`,
    version: res.version,
  };
}

/** Pauses or resumes an already-published BotFlow without touching its draftGraph. */
export async function toggleBotFlowStatusAction(input: {
  flowId: string;
  status: "PUBLISHED" | "PAUSED";
}): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const flow = await db.botFlow.findFirst({ where: { id: input.flowId, clientId: s.clientId } });
  if (!flow) return { ok: false, message: "Flow not found." };
  if (input.status === "PUBLISHED" && !flow.publishedGraph) {
    return { ok: false, message: "Publish this draft once before turning it live." };
  }

  await db.botFlow.updateMany({
    where: { id: flow.id, clientId: s.clientId },
    data: { status: input.status },
  });
  revalidateAutomationPaths(s.clientId);
  return {
    ok: true,
    message: input.status === "PAUSED" ? `"${flow.name}" paused safely.` : `"${flow.name}" is active again.`,
  };
}

/** Deletes a BotFlow cleanly after detaching active Conversation references inside one transaction. */
export async function deleteBotFlowAction(flowId: string): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const flow = await db.botFlow.findFirst({ where: { id: flowId, clientId: s.clientId }, select: { id: true, name: true } });
  if (!flow) return { ok: false, message: "Flow not found." };

  await db.$transaction([
    db.conversation.updateMany({
      where: { activeFlowId: flow.id, clientId: s.clientId },
      data: {
        activeFlowId: null,
        activeNodeId: null,
        flowState: Prisma.DbNull,
        flowExpiresAt: null,
        flowRetryCount: 0,
      },
    }),
    db.botFlow.deleteMany({ where: { id: flow.id, clientId: s.clientId } }),
  ]);

  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Deleted flow "${flow.name}".` };
}

/** Creates or updates a tenant-scoped FAQ knowledge entry with optional brochure asset. */
export async function saveKnowledgeItemAction(input: {
  id?: string;
  question: string;
  keywords: string[] | string;
  answer: string;
  mediaAssetId?: string | null;
  locale?: LocaleCode;
  enabled: boolean;
}): Promise<ActionResult & { itemId?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const question = input.question.trim().slice(0, 200);
  const answer = input.answer.trim().slice(0, 1500);
  if (question.length < 3 || answer.length < 3) {
    return { ok: false, message: "Both the question and the verified answer need at least 3 characters." };
  }
  const keywords = cleanKeywords(input.keywords);
  if (!keywords.length) return { ok: false, message: "Add at least one search keyword for this FAQ." };

  const mediaId = input.mediaAssetId?.trim() || null;
  if (mediaId) {
    const ownedIds = await ownedMediaIdSet(s.clientId, [mediaId]);
    if (!ownedIds.has(mediaId)) {
      return { ok: false, message: "Selected file does not belong to this workspace." };
    }
  }

  const locale: LocaleCode = input.locale && VALID_LOCALES.has(input.locale) ? input.locale : "EN";
  const langTag = locale === "TA" ? "ta-IN" : locale === "TANGLISH" ? "ta-Latn-IN" : "en-IN";

  if (input.id) {
    const existing = await db.botKnowledgeItem.findFirst({ where: { id: input.id, clientId: s.clientId }, select: { id: true } });
    if (!existing) return { ok: false, message: "FAQ item not found." };
    await db.botKnowledgeItem.updateMany({
      where: { id: existing.id, clientId: s.clientId },
      data: { question, keywords, answer, mediaAssetId: mediaId, locale, enabled: Boolean(input.enabled) },
    });
    await syncKnowledgeItemToChunks({
      clientId: s.clientId,
      sourceItemId: existing.id,
      question,
      keywords,
      answer,
      languageTag: langTag,
      enabled: Boolean(input.enabled),
    });
    revalidateAutomationPaths(s.clientId);
    return { ok: true, message: "FAQ updated.", itemId: existing.id };
  }

  const count = await db.botKnowledgeItem.count({ where: { clientId: s.clientId } });
  if (count >= MAX_KNOWLEDGE_PER_CLIENT) {
    return { ok: false, message: `You can store up to ${MAX_KNOWLEDGE_PER_CLIENT} FAQ items per business.` };
  }

  const created = await db.botKnowledgeItem.create({
    data: {
      clientId: s.clientId,
      question,
      keywords,
      answer,
      mediaAssetId: mediaId,
      locale,
      enabled: Boolean(input.enabled),
    },
    select: { id: true },
  });
  await syncKnowledgeItemToChunks({
    clientId: s.clientId,
    sourceItemId: created.id,
    question,
    keywords,
    answer,
    languageTag: langTag,
    enabled: Boolean(input.enabled),
  });
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: "FAQ added.", itemId: created.id };
}

/** Deletes a tenant-scoped FAQ knowledge entry and its indexed RAG chunks. */
export async function deleteKnowledgeItemAction(itemId: string): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const deleted = await db.botKnowledgeItem.deleteMany({ where: { id: itemId, clientId: s.clientId } });
  if (deleted.count === 0) return { ok: false, message: "FAQ item not found." };
  await db.botKnowledgeChunk.deleteMany({ where: { clientId: s.clientId, sourceItemId: itemId } });
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: "FAQ removed." };
}

/** Ingests unstructured document / policy copy strictly into this tenant's BotKnowledgeChunk index. */
export async function ingestKnowledgeDocumentAction(input: {
  title: string;
  rawText: string;
  languageTag?: string;
  classification?: KnowledgeClassification;
}): Promise<ActionResult & { inserted?: number }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const langTag = input.languageTag && isValidBcp47Tag(input.languageTag) ? input.languageTag : "en-IN";
  const classification: KnowledgeClassification =
    input.classification === "INTERNAL" || input.classification === "SENSITIVE" ? input.classification : "PUBLIC";

  const res = await ingestDocumentTextChunks({
    clientId: s.clientId,
    title: input.title,
    rawText: input.rawText,
    languageTag: langTag,
    classification,
  });
  if (!res.ok) return { ok: false, message: res.error };
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Indexed ${res.inserted} knowledge chunk(s) cleanly for this workspace.`, inserted: res.inserted };
}

/** Deletes all RAG knowledge chunks matching a titled document cleanly within tenant scope. */
export async function deleteKnowledgeDocAction(title: string): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const removed = await deleteTenantKnowledgeDoc(s.clientId, title);
  if (removed === 0) return { ok: false, message: "Knowledge document was not found." };
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Removed "${title}" (${removed} chunk(s)).` };
}

/** Seeds starter vertical FAQ items as disabled (DRAFT review state) until approved by the manager. */
export async function loadStarterKnowledgeAction(businessType?: string): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const client = await db.client.findUnique({ where: { id: s.clientId }, select: { businessType: true } });
  const seeds = starterKnowledgeOf(businessType ?? client?.businessType);
  const existing = await db.botKnowledgeItem.findMany({ where: { clientId: s.clientId }, select: { question: true } });
  const existingSet = new Set(existing.map((e) => normalizeChatText(e.question)));

  const toAdd = seeds.filter((seed) => !existingSet.has(normalizeChatText(seed.question)));
  if (!toAdd.length) return { ok: true, message: "Starter FAQs for this business type are already in your list." };

  await db.botKnowledgeItem.createMany({
    data: toAdd.map((seed) => ({
      clientId: s.clientId,
      question: seed.question,
      keywords: [...seed.keywords],
      answer: seed.answer,
      locale: seed.locale,
      enabled: false,
    })),
  });
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Added ${toAdd.length} starter FAQ draft(s). Review and enable each when ready.` };
}

/** Pure in-memory flow + FAQ simulator (no Meta sends or database writes). */
export async function simulateBotFlowAction(input: {
  flowId?: string;
  flowName?: string;
  draftGraph: BotGraphV1;
  inputs: SimulateSequenceInput[];
  locale?: LocaleCode;
  localeTag?: string;
  fixtures?: {
    shopOpen?: boolean;
    hasOpenOrder?: boolean;
    customerTags?: string[];
    simProvider?: "META" | "LOCAL";
    simHttpOutcome?: "ok" | "fail";
  };
}): Promise<{
  ok: boolean;
  message?: string;
  validation?: { ok: boolean; errors: string[]; warnings: string[] };
  turns?: ReturnType<typeof simulateFlowSequence>;
  faqFallback?: { question: string; answer: string } | null;
}> {
  const s = await getScope();
  if (!s.clientId) return { ok: false, message: "Pick a business workspace first." };

  const [ownedMediaIds, policy] = await Promise.all([
    ownedMediaIdSet(s.clientId, extractMediaIdsFromGraph(input.draftGraph)),
    loadTenantGraphPolicy(s.clientId),
  ]);
  const client = policy.cfg;
  if (!client) return { ok: false, message: "Workspace not found." };

  const simProvider = input.fixtures?.simProvider ?? policy.provider;
  const validation = validateBotGraph(input.draftGraph, {
    selfFlowId: input.flowId,
    requirePublished: true,
    ownedMediaIds,
    allowedCtaDomains: policy.allowedCtaDomains,
    allowedSaveFields: policy.allowedSaveFields,
    enabledLocales: policy.enabledLocales,
    allowedConnectionIds: policy.allowedConnectionIds,
    provider: simProvider,
    flowRegistry: policy.flowRegistry,
  });

  const simLocale = resolveConversationLocale({
    explicitSessionLocale: input.localeTag || (input.locale && input.locale !== "AUTO" ? normalizeLegacyLocaleToken(input.locale, client.countryCode) : null),
    tenantDefaultLocale: client.defaultLocale,
    tenantEnabledLocales: client.enabledLocales,
    fallbackCountry: client.countryCode,
  });

  const httpOutcomes: Record<string, { ok: boolean; saveValue?: string }> = {};
  if (input.fixtures?.simHttpOutcome) {
    for (const n of input.draftGraph.nodes) {
      if (n.type === "http_request") {
        httpOutcomes[n.id] =
          input.fixtures.simHttpOutcome === "fail"
            ? { ok: false }
            : { ok: true, saveValue: n.saveField ? "SIM-STATUS-OK" : undefined };
      }
    }
  }

  const vars: FlowContextVars = {
    name: "Karthik",
    shop: client.name,
    shopOpen: input.fixtures?.shopOpen ?? true,
    hasOpenOrder: input.fixtures?.hasOpenOrder ?? false,
    customerTags: input.fixtures?.customerTags ?? [],
    locale: simLocale,
    defaultLocale: client.defaultLocale,
    countryCode: client.countryCode,
    currencyCode: client.defaultCurrency,
    timezone: client.timezone,
    provider: simProvider,
    httpOutcomes,
    subflowLookup: (fid) => {
      const entry = policy.flowRegistry.get(fid);
      if (!entry || entry.status !== "PUBLISHED") return null;
      return { id: entry.id, version: entry.version, name: entry.name, graph: entry.graph };
    },
  };

  const turns = simulateFlowSequence({
    flowId: input.flowId ?? "sim-flow",
    flowName: input.flowName ?? "Draft Flow",
    graph: input.draftGraph,
    vars,
    inputs: input.inputs.slice(0, 15),
  });

  let faqFallback: { question: string; answer: string } | null = null;
  const lastTurn = turns[turns.length - 1];
  const lastInput = input.inputs[input.inputs.length - 1];
  if (lastTurn?.status === "not_matched" && lastInput?.kind === "text") {
    const langHint = input.locale === "TA" || client.automationLocale === "TA" ? "ta" : "en";
    const faq = await lookupKnowledgeDeterministic(s.clientId, lastInput.text, langHint);
    if (faq) faqFallback = { question: faq.question, answer: faq.answer };
  }

  return { ok: true, validation, turns, faqFallback };
}

/** Updates workspace business vertical, reply language, staff pause window, and safe rollout mode. */
export async function updateWorkspaceBotSettingsAction(input: {
  businessType?: string;
  automationLocale?: LocaleCode;
  staffPauseMinutes?: number;
  automationMode?: string;
  tenantLlmEnabled?: boolean;
  ctaDomains?: string[];
  countryCode?: string;
  defaultLocale?: string;
  defaultCurrency?: string;
  timezone?: string;
  enabledLocales?: string[];
  voiceTranscriptionEnabled?: boolean;
  voiceDailyMinutesLimit?: number;
  voicePolicyVersion?: string;
  aiDailyTokenLimit?: number;
  aiRpmLimit?: number;
}): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const data: Prisma.ClientUpdateInput = {};
  if (input.businessType !== undefined) {
    if (!VALID_BIZ_TYPES.has(input.businessType)) return { ok: false, message: "Invalid business category." };
    data.businessType = input.businessType as BusinessTypeId;
  }
  if (input.automationLocale !== undefined) {
    if (!VALID_LOCALES.has(input.automationLocale)) return { ok: false, message: "Invalid language option." };
    data.automationLocale = input.automationLocale;
  }
  if (input.countryCode !== undefined) {
    const cc = input.countryCode.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return { ok: false, message: "Country code must be 2 letters (ISO 3166-1, e.g. IN, US, GB, AE)." };
    data.countryCode = cc;
  }
  if (input.defaultLocale !== undefined) {
    const dl = input.defaultLocale.trim();
    if (!isValidBcp47Tag(dl)) return { ok: false, message: `Invalid default language tag "${dl}". Use BCP 47 (e.g. en-IN, ta-IN, ta-Latn-IN).` };
    data.defaultLocale = dl;
  }
  if (input.defaultCurrency !== undefined) {
    const cur = input.defaultCurrency.trim().toUpperCase();
    if (!isValidCurrencyCode(cur)) return { ok: false, message: `Invalid currency code "${cur}". Use ISO 4217 (e.g. INR, USD, EUR).` };
    data.defaultCurrency = cur;
  }
  if (input.timezone !== undefined) {
    const tz = input.timezone.trim();
    if (!isValidIanaTimezone(tz)) return { ok: false, message: `Invalid timezone "${tz}". Choose a standard IANA timezone.` };
    data.timezone = tz;
  }
  if (input.enabledLocales !== undefined) {
    const cleanLocs = [...new Set(input.enabledLocales.map((l) => l.trim()).filter(isValidBcp47Tag))].slice(0, 10);
    if (cleanLocs.length === 0) return { ok: false, message: "Keep at least one valid BCP 47 language enabled." };
    data.enabledLocales = cleanLocs;
  }
  if (input.staffPauseMinutes !== undefined) {
    const mins = Math.max(5, Math.min(1440, Math.round(Number(input.staffPauseMinutes) || 120)));
    data.staffPauseMinutes = mins;
  }
  if (input.ctaDomains !== undefined) {
    const cleanedDomains: string[] = [];
    const seenDom = new Set<string>();
    for (const raw of input.ctaDomains) {
      const host = normalizeAllowedDomain(raw);
      if (!host) return { ok: false, message: `Invalid CTA domain "${raw}". Enter a valid domain name like shop.example.com.` };
      if (!seenDom.has(host)) {
        seenDom.add(host);
        cleanedDomains.push(host);
      }
      if (cleanedDomains.length >= 5) break;
    }
    const existing = await db.client.findUnique({ where: { id: s.clientId }, select: { enabledBlueprints: true } });
    const preserved = (existing?.enabledBlueprints ?? []).filter((x) => !x.startsWith(CTA_DOMAIN_PREFIX));
    data.enabledBlueprints = [...preserved, ...cleanedDomains.map((d) => `${CTA_DOMAIN_PREFIX}${d}`)];
  }
  let hint = "";
  if (input.automationMode !== undefined) {
    const mode = asMode(input.automationMode);
    if (mode === "engine") {
      const publishedCount = await db.botFlow.count({ where: { clientId: s.clientId, status: "PUBLISHED" } });
      if (publishedCount === 0) {
        hint = " Tip: publish a flow below so customers receive your custom chatbot menu.";
      }
    }
    data.automationMode = mode;
  }
  if (input.tenantLlmEnabled !== undefined) {
    if (!s.isAdmin) {
      return { ok: false, message: "Only portal administrators can toggle opt-in AI FAQ matching." };
    }
    data.tenantLlmEnabled = Boolean(input.tenantLlmEnabled);
  }
  if (
    input.voiceTranscriptionEnabled !== undefined ||
    input.voiceDailyMinutesLimit !== undefined ||
    input.voicePolicyVersion !== undefined ||
    input.aiDailyTokenLimit !== undefined ||
    input.aiRpmLimit !== undefined
  ) {
    if (!s.isAdmin) {
      return { ok: false, message: "Only portal administrators can change AI quota or voice transcription policy." };
    }
    if (input.voiceTranscriptionEnabled !== undefined) {
      data.voiceTranscriptionEnabled = Boolean(input.voiceTranscriptionEnabled);
    }
    if (input.voiceDailyMinutesLimit !== undefined) {
      data.voiceDailyMinutesLimit = Math.max(1, Math.min(240, Math.round(Number(input.voiceDailyMinutesLimit) || 30)));
    }
    if (input.voicePolicyVersion !== undefined) {
      data.voicePolicyVersion = input.voicePolicyVersion.trim().slice(0, 40) || "v1";
    }
    if (input.aiDailyTokenLimit !== undefined) {
      data.aiDailyTokenLimit = Math.max(1000, Math.min(500_000, Math.round(Number(input.aiDailyTokenLimit) || 50_000)));
    }
    if (input.aiRpmLimit !== undefined) {
      data.aiRpmLimit = Math.max(1, Math.min(120, Math.round(Number(input.aiRpmLimit) || 20)));
    }
  }

  if (Object.keys(data).length === 0) return { ok: true, message: "Nothing changed." };

  await db.client.update({ where: { id: s.clientId }, data });
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Chatbot workspace settings updated.${hint}` };
}

/** Guarded Resume Bot directly from a Chats Inbox Handoff Context Banner. */
export async function resumeBotFromHandoffAction(customerId: string): Promise<ActionResult> {
  const s = await requireOrderAccess();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.customer.findUnique({ where: { id: customerId }, select: { id: true, clientId: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Customer not found in this workspace." };

  const res = await resumeFromBotHandoff(c.clientId, c.id);
  if (!res.ok) return { ok: false, message: res.message };
  safeRevalidatePath("/dashboard/replies");
  safeRevalidatePath(`/dashboard/customers/${c.id}`);
  return { ok: true, message: res.message };
}

/** Quick Setup 1-Minute Quiz: compiles simple shopkeeper toggles into a standard BotGraphV1 DRAFT flow. */
export async function applyQuickSetupWizardAction(input: {
  welcomeText: string;
  includeCatalogue: boolean;
  includeHoursInfo: boolean;
  askPincodeOrCity: "none" | "city" | "pincode" | "postal";
  collectMediaOrDoc: boolean;
  handoffText: string;
}): Promise<ActionResult & { flowId?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const welcome = input.welcomeText.trim().slice(0, 600);
  const handoff = input.handoffText.trim().slice(0, 600);
  if (welcome.length < 3 || handoff.length < 3) {
    return { ok: false, message: "Welcome text and Staff handoff message are required." };
  }

  const [count, clientMeta] = await Promise.all([
    db.botFlow.count({ where: { clientId: s.clientId } }),
    db.client.findUnique({ where: { id: s.clientId }, select: { countryCode: true, defaultLocale: true } }),
  ]);
  if (count >= MAX_FLOWS_PER_CLIENT) {
    return { ok: false, message: `You can keep up to ${MAX_FLOWS_PER_CLIENT} flows per business.` };
  }
  const isIndiaOrTamil = (clientMeta?.countryCode ?? "IN") === "IN" || (clientMeta?.defaultLocale ?? "").startsWith("ta");

  const buttons: { id: string; title: string }[] = [];
  const nodes: BotGraphV1["nodes"] = [];
  const edges: BotGraphV1["edges"] = [];

  nodes.push({
    id: "handoff_staff",
    type: "handoff",
    label: "Hand over to Staff",
    replyText: handoff,
    pauseMinutes: 1440,
    applyTag: "needs-staff",
  });

  if (input.includeCatalogue) {
    buttons.push({ id: "opt_cat", title: "View Catalogue" });
    nodes.push({ id: "act_cat", type: "action", label: "Send Catalogue", actionKind: "builtin_catalogue" });
    edges.push({ id: "e_opt_cat", sourceNodeId: "welcome_menu", sourceHandle: "btn:opt_cat", targetNodeId: "act_cat" });
    edges.push({ id: "e_cat_done", sourceNodeId: "act_cat", sourceHandle: "next", targetNodeId: "handoff_staff" });
  }

  if (input.collectMediaOrDoc) {
    buttons.push({ id: "opt_doc", title: "Upload Photo / PDF" });
    nodes.push({
      id: "collect_doc",
      type: "collect_input",
      label: "Collect File",
      promptText: "Please upload your photo or PDF right here, {name}. You can send up to 5 pages, then tap Done.",
      inputKind: "media",
      allowMultiple: true,
      maxFiles: 5,
      maxInvalidRetries: 1,
      doneButtonTitle: "Done, Submit",
      cancelButtonTitle: "Talk to Staff",
      applyTag: "doc-received",
    });
    edges.push({ id: "e_opt_doc", sourceNodeId: "welcome_menu", sourceHandle: "btn:opt_doc", targetNodeId: "collect_doc" });
    edges.push({ id: "e_doc_ok", sourceNodeId: "collect_doc", sourceHandle: "success", targetNodeId: "handoff_staff" });
    edges.push({ id: "e_doc_cancel", sourceNodeId: "collect_doc", sourceHandle: "cancel", targetNodeId: "handoff_staff" });
  } else if (input.askPincodeOrCity !== "none") {
    const isIndiaPin = input.askPincodeOrCity === "pincode" && isIndiaOrTamil;
    const isPostal = input.askPincodeOrCity === "postal" || (input.askPincodeOrCity === "pincode" && !isIndiaOrTamil);
    buttons.push({ id: "opt_info", title: isIndiaPin || isPostal ? "Check Delivery Area" : "Share My City" });
    nodes.push({
      id: "collect_loc",
      type: "collect_input",
      label: isIndiaPin ? "Collect Delivery Pincode" : isPostal ? "Collect Postal / ZIP Code" : "Collect Customer City",
      promptText: isIndiaPin
        ? "Please enter your 6-digit delivery pincode so we can confirm delivery availability."
        : isPostal
          ? "Please enter your delivery postal / ZIP code so we can confirm service availability."
          : "Which city or area are you messaging from, {name}?",
      inputKind: "text",
      inputType: isIndiaPin ? "PINCODE" : isPostal ? "POSTAL_CODE" : "TEXT",
      overwritePolicy: "REQUIRE_CONFIRMATION",
      saveField: isIndiaPin ? "delivery_pincode" : isPostal ? "delivery_postal_code" : "customer_city",
      maxInvalidRetries: 1,
      doneButtonTitle: "Done",
      cancelButtonTitle: "Talk to Staff",
    });
    edges.push({ id: "e_opt_info", sourceNodeId: "welcome_menu", sourceHandle: "btn:opt_info", targetNodeId: "collect_loc" });
    edges.push({ id: "e_info_ok", sourceNodeId: "collect_loc", sourceHandle: "success", targetNodeId: "handoff_staff" });
    edges.push({ id: "e_info_cancel", sourceNodeId: "collect_loc", sourceHandle: "cancel", targetNodeId: "handoff_staff" });
  } else if (input.includeHoursInfo && buttons.length < 2) {
    buttons.push({ id: "opt_hours", title: "Shop Timing" });
    nodes.push({
      id: "cond_hours",
      type: "condition",
      label: "Check Shop Open",
      check: "shop_open",
    });
    nodes.push({
      id: "msg_open",
      type: "send_message",
      label: "Open Now Notice",
      text: "We are open right now at *{shop}*! Tell us what you need below.",
    });
    nodes.push({
      id: "msg_closed",
      type: "send_message",
      label: "Closed Hours Notice",
      text: "Our desk is currently away. Leave your message here and *{shop}* will reply as soon as we open!",
    });
    edges.push({ id: "e_opt_hours", sourceNodeId: "welcome_menu", sourceHandle: "btn:opt_hours", targetNodeId: "cond_hours" });
    edges.push({ id: "e_hours_t", sourceNodeId: "cond_hours", sourceHandle: "true", targetNodeId: "msg_open" });
    edges.push({ id: "e_hours_f", sourceNodeId: "cond_hours", sourceHandle: "false", targetNodeId: "msg_closed" });
    edges.push({ id: "e_open_h", sourceNodeId: "msg_open", sourceHandle: "next", targetNodeId: "handoff_staff" });
    edges.push({ id: "e_closed_h", sourceNodeId: "msg_closed", sourceHandle: "next", targetNodeId: "handoff_staff" });
  }

  buttons.push({ id: "opt_staff", title: "Talk to Team" });
  edges.push({ id: "e_opt_staff", sourceNodeId: "welcome_menu", sourceHandle: "btn:opt_staff", targetNodeId: "handoff_staff" });

  nodes.unshift({
    id: "welcome_menu",
    type: "interactive_buttons",
    label: "Welcome Menu",
    body: welcome,
    footer: "{shop}",
    buttons: buttons.slice(0, 3),
  });

  const graph: BotGraphV1 = { schemaVersion: 1, startNodeId: "welcome_menu", nodes, edges };
  const created = await db.botFlow.create({
    data: {
      clientId: s.clientId,
      name: "Quick Setup Welcome Flow",
      triggerType: "GREETING",
      keywords: isIndiaOrTamil ? ["hi", "hello", "vanakkam", "வணக்கம்"] : ["hi", "hello", "hey"],
      matchMode: "contains",
      status: "DRAFT",
      priority: 10,
      version: 1,
      draftGraph: graph as unknown as Prisma.InputJsonValue,
      publishedGraph: Prisma.DbNull,
    },
    select: { id: true, name: true },
  });

  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: `Created "${created.name}" as a Draft from Quick Setup.`, flowId: created.id };
}

/** Platform-Admin-only curated cross-tenant blueprint cloner: strips tenant media, sheets & private links cleanly. */
export async function cloneBotFlowToTenantAction(input: {
  sourceFlowId: string;
  targetClientId: string;
}): Promise<ActionResult & { flowId?: string }> {
  const s = await requireAdmin();
  if ("denied" in s) return { ok: false, message: s.denied };
  if (s.viewOnly) return { ok: false, message: "Exit read-only Help a client view first." };

  const [src, target] = await Promise.all([
    db.botFlow.findUnique({ where: { id: input.sourceFlowId } }),
    db.client.findUnique({ where: { id: input.targetClientId }, select: { id: true, name: true } }),
  ]);
  if (!src || !target) return { ok: false, message: "Source flow or destination business not found." };

  const rawGraph = structuredClone(src.draftGraph) as BotGraphV1;
  const cleanedNodes = rawGraph.nodes.map((node) => {
    if (node.type === "send_message") {
      return { ...node, mediaAssetId: null, mediaKind: null, mediaFilename: null };
    }
    if (node.type === "action" && node.actionKind === "push_sheet") {
      return { ...node, actionKind: "tag" as const, value: "lead-captured", sheetMappings: null };
    }
    if (node.type === "cta_url") {
      return { ...node, url: "https://thabaal.in" };
    }
    if (node.type === "http_request") {
      return { ...node, connectionId: "", url: "https://api.example.com/webhook" };
    }
    if (node.type === "whatsapp_flow") {
      return { ...node, metaFlowId: "" };
    }
    return node;
  });

  const created = await db.botFlow.create({
    data: {
      clientId: target.id,
      name: `${src.name} (Template)`,
      triggerType: src.triggerType,
      keywords: [...src.keywords],
      matchMode: src.matchMode,
      status: "DRAFT",
      priority: src.priority,
      version: 1,
      draftGraph: { ...rawGraph, nodes: cleanedNodes } as unknown as Prisma.InputJsonValue,
      publishedGraph: Prisma.DbNull,
    },
    select: { id: true },
  });

  revalidateAutomationPaths(target.id);
  return { ok: true, message: `Cloned sanitized Draft flow into ${target.name}.`, flowId: created.id };
}

/** Restores a historical immutable BotFlowVersion as a brand-new incremented published version (V3-0). */
export async function rollbackBotFlowVersionAction(input: {
  flowId: string;
  targetVersion: number;
}): Promise<ActionResult & { version?: number }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const user = await requireUser();

  const res = await rollbackBotFlowVersion({
    flowId: input.flowId,
    clientId: s.clientId,
    targetVersion: input.targetVersion,
    publishedById: user.id,
  });
  if (!res.ok) return { ok: false, message: res.error };

  revalidateAutomationPaths(s.clientId);
  return {
    ok: true,
    message: `Restored v${res.restoredFromVersion} cleanly as new published v${res.version} of "${res.flowName}".`,
    version: res.version,
  };
}

/** Mints a single-use nonced TRY-XXXXXXXX real-phone Draft Sandbox code (isolated from CRM/Orders/Sheets, V3-A). */
export async function createDraftSandboxAttemptAction(input: {
  flowId: string;
  testerPhone: string;
}): Promise<ActionResult & { code?: string; testerPhone?: string; expiresAt?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const user = await requireUser();

  const res = await createDraftSandboxAttempt({
    clientId: s.clientId,
    flowId: input.flowId,
    managerUserId: user.id,
    allowedTesterPhone: input.testerPhone,
  });
  if (!res.ok) return { ok: false, message: res.error };

  return {
    ok: true,
    message: `Sandbox code ${res.code} generated (expires in 30 mins). Send it to your business WhatsApp from +${res.testerPhone}.`,
    code: res.code,
    testerPhone: res.testerPhone,
    expiresAt: res.expiresAt,
  };
}

/** Registers or updates a tenant-owned SSRF-hardened external HTTPS webhook connector (V3-C). */
export async function saveHttpConnectionAction(input: {
  id?: string;
  name: string;
  allowedHosts: string[];
  allowedMethods?: ("GET" | "POST")[];
  signingSecret?: string | null;
  active?: boolean;
}): Promise<ActionResult & { connectionId?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const name = input.name.trim().slice(0, 60);
  if (name.length < 2) return { ok: false, message: "Connector name needs at least 2 characters." };

  const cleanHosts: string[] = [];
  for (const h of input.allowedHosts ?? []) {
    const valid = validateConnectorHost(h);
    if (!valid) {
      return { ok: false, message: `Unsafe or invalid host "${h}". Use public domain names only (no IPs or localhost).` };
    }
    if (!cleanHosts.includes(valid)) cleanHosts.push(valid);
  }
  if (!cleanHosts.length) return { ok: false, message: "Add at least one public HTTPS domain host." };

  const methods = (input.allowedMethods?.length ? input.allowedMethods : ["POST"]).filter(
    (m): m is "GET" | "POST" => m === "GET" || m === "POST",
  );
  if (!methods.length) return { ok: false, message: "Select GET and/or POST." };

  const encryptedSecret = input.signingSecret?.trim() ? (seal(input.signingSecret.trim()) ?? null) : undefined;

  if (input.id) {
    const existing = await db.tenantHttpConnection.findFirst({ where: { id: input.id, clientId: s.clientId }, select: { id: true } });
    if (!existing) return { ok: false, message: "HTTP connector not found." };
    await db.tenantHttpConnection.update({
      where: { id: existing.id },
      data: {
        name,
        allowedHosts: cleanHosts,
        allowedMethods: methods,
        active: input.active ?? true,
        ...(encryptedSecret !== undefined ? { encryptedSecret } : {}),
      },
    });
    revalidateAutomationPaths(s.clientId);
    return { ok: true, message: "HTTP connector updated.", connectionId: existing.id };
  }

  const created = await db.tenantHttpConnection.create({
    data: {
      clientId: s.clientId,
      name,
      allowedHosts: cleanHosts,
      allowedMethods: methods,
      encryptedSecret: encryptedSecret ?? null,
      active: input.active ?? true,
    },
    select: { id: true },
  });
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: "HTTP connector created.", connectionId: created.id };
}

/** Deletes a tenant-owned HTTP connector cleanly. */
export async function deleteHttpConnectionAction(connectionId: string): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const deleted = await db.tenantHttpConnection.deleteMany({ where: { id: connectionId, clientId: s.clientId } });
  if (deleted.count === 0) return { ok: false, message: "HTTP connector not found." };
  revalidateAutomationPaths(s.clientId);
  return { ok: true, message: "HTTP connector removed." };
}

/** Generates and saves a 2048-bit RSA endpoint keypair for a tenant's WhatsApp Number (V3-C). */
export async function generateFlowEndpointKeyAction(whatsAppNumberId: string): Promise<ActionResult & { publicKeyPem?: string }> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };

  const num = await db.whatsAppNumber.findFirst({ where: { id: whatsAppNumberId, clientId: s.clientId }, select: { id: true } });
  if (!num) return { ok: false, message: "WhatsApp number not found in this workspace." };

  const pair = generateWhatsAppFlowKeyPair();
  await db.whatsAppNumber.update({
    where: { id: num.id },
    data: { flowPrivateKeyEnc: pair.privateKeyEnc },
  });
  revalidateAutomationPaths(s.clientId);
  return {
    ok: true,
    message: "Generated and sealed RSA-2048 endpoint keypair for Meta WhatsApp Flows.",
    publicKeyPem: pair.publicKeyPem,
  };
}
