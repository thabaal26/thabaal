import "server-only";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { sendCatalogueTo, shopInfoFor } from "../catalog";
import { db } from "../db";
import { offerReorder } from "../order-intake";
import { isShopClosed } from "../pay-settings";
import { paySettingsFor } from "../pay-settings-server";
import { logMessage, replyContext, textInWindow } from "../payments";
import { getSettings, wahaConfig } from "../provider";
import { sendText as sendWahaText } from "../waha";
import { receivingNumber } from "../replies";
import { getStoredPublicImage } from "../uploaded-image";
import {
  markMessageReadAndTyping,
  sendInteractiveButtons,
  sendInteractiveList,
  sendLocationRequest,
  sendMediaMessage,
  sendTemplateMessage,
  sendTextMessage,
  sendCtaUrl,
  sendWhatsAppFlowMessage,
  type WaConfig,
} from "../whatsapp";
import { executeTenantHttpRequest } from "./http-connector";
import { signFlowSessionToken } from "./wa-flows-crypto";
import { buildInteractiveButtonsSpec, buildInteractiveListSpec } from "../whatsapp/interactive-snapshot";
import { readFields } from "../custom-fields";
import { pushAutomationLeadToSheet } from "../google-sheets-live";
import { clock } from "../assistant-intents";
import { runBoundedAiAgentStep } from "../ai";
import { reserveAiQuota, settleAiQuota } from "./ai-quota";
import { retrieveTenantKnowledgeChunks } from "./knowledge-chunks";
import { asMode } from "./buttons";
import {
  buildBotExecutionContext,
  hashBotGraph,
  isGlobalBotEngineEnabled,
  recordNodeMetricsBatch,
} from "./execution-context";
import { resolveConversationLocale } from "./i18n-flow";
import { handleSandboxInbound } from "./sandbox";
import { isSafeForPublicFaqLlm, resolveTenantKnowledge } from "./bot-knowledge";
import { chatAutomation, PAUSE_FOREVER, pauseChat } from "./conversation";
import {
  AUTOMATION_BUILTIN_FIELDS,
  extractClientAllowedDomains,
  mergeCustomerExtraAutomation,
  resolveCapturableField,
  validateAutomationCtaUrl,
  type BotHandoffContext,
  type CapturedFieldInput,
} from "./field-registry";
import {
  parseFlowPayload,
  renderFlowBodyJson,
  resumeWaitStep,
  stepFlowGraph,
  type AiResolutionInput,
  type FlowContextVars,
  type FlowInboundEvent,
  type OutboundAction,
} from "./flow-engine-core";
import { validateBotGraph, type BotGraphV1, type FlowRegistryEntry, type FlowSessionState } from "./flow-schema";
import {
  formatActionForWahaText,
  isWahaBotAutomationEnabled,
  type BotProviderType,
} from "./waha-adapter";
import {
  BOT_LOOP_GUARD,
  detectBotEchoSignals,
  isGreetingMessage,
  isNonConversationalInbound,
  matchKeyword,
  normalizeChatText,
} from "./text-guard";

type BotFlowRow = {
  id: string;
  clientId: string;
  name: string;
  triggerType: string;
  keywords: string[];
  matchMode: string;
  status: string;
  priority: number;
  version: number;
  publishedGraph: Prisma.JsonValue | null;
  createdAt: Date;
};

type Cust = {
  id: string;
  clientId: string;
  phone: string;
  name: string;
  optedOut: boolean;
  tags?: string[] | null;
};

/** Recursively collects all PortalUploadedImage asset IDs referenced in a flow graph. */
export function extractMediaIdsFromGraph(graph: BotGraphV1): string[] {
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    if (n.type === "send_message" && n.mediaAssetId) {
      ids.add(n.mediaAssetId);
    }
  }
  return [...ids];
}

/**
 * Optimistically publishes a validated BotFlow draft into an immutable `publishedGraph` snapshot.
 * Enforces role/tenant authorization at caller + verifies tenant media ownership + mandatory human handoff.
 */
export async function publishBotFlow(opts: {
  flowId: string;
  clientId: string;
  expectedVersion: number;
  publishedById: string;
}): Promise<{ ok: true; version: number; flowName: string } | { ok: false; error: string }> {
  const settings = await getSettings();
  return db.$transaction(async (tx) => {
    const flow = await tx.botFlow.findFirst({
      where: { id: opts.flowId, clientId: opts.clientId },
    });
    if (!flow) return { ok: false, error: "Flow not found." };
    if (flow.version !== opts.expectedVersion) {
      return { ok: false, error: "This flow was modified by another editor. Refresh and try publishing again." };
    }

    const graph = flow.draftGraph as unknown as BotGraphV1;
    const referencedMedia = extractMediaIdsFromGraph(graph);
    const [ownedRows, activeConnections, tenantFlows] = await Promise.all([
      referencedMedia.length
        ? tx.portalUploadedImage.findMany({
            where: { id: { in: referencedMedia }, clientId: opts.clientId },
            select: { id: true },
          })
        : Promise.resolve([] as { id: string }[]),
      tx.tenantHttpConnection.findMany({
        where: { clientId: opts.clientId, active: true },
        select: { id: true },
      }),
      tx.botFlow.findMany({
        where: { clientId: opts.clientId },
        select: { id: true, name: true, status: true, version: true, publishedGraph: true, draftGraph: true },
      }),
    ]);
    const ownedMediaIds = new Set(ownedRows.map((r) => r.id));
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

    const clientCfg = await tx.client.findUnique({
      where: { id: opts.clientId },
      select: { website: true, enabledBlueprints: true, customFields: true, enabledLocales: true },
    });
    const allowedCtaDomains = clientCfg ? extractClientAllowedDomains(clientCfg) : ["thabaal.in"];
    const customFields = readFields(clientCfg?.customFields, "customer");
    const allowedSaveFields = new Set<string>([
      ...Object.keys(AUTOMATION_BUILTIN_FIELDS),
      ...customFields.map((f) => f.key),
    ]);

    const check = validateBotGraph(graph, {
      selfFlowId: flow.id,
      requirePublished: true,
      ownedMediaIds,
      allowedCtaDomains,
      allowedSaveFields,
      enabledLocales: clientCfg?.enabledLocales ?? [],
      allowedConnectionIds,
      provider: settings.provider,
      flowRegistry,
    });
    if (!check.ok) {
      return { ok: false, error: check.errors[0] || "Flow validation failed." };
    }

    const immutableCopy = structuredClone(graph) as unknown as Prisma.InputJsonValue;
    const nextVersion = opts.expectedVersion + 1;
    const updated = await tx.botFlow.updateMany({
      where: { id: opts.flowId, clientId: opts.clientId, version: opts.expectedVersion },
      data: {
        publishedGraph: immutableCopy,
        status: "PUBLISHED",
        version: nextVersion,
        publishedAt: new Date(),
        publishedById: opts.publishedById,
      },
    });
    if (updated.count === 0) {
      return { ok: false, error: "Publish conflict detected. Refresh and try again." };
    }

    await tx.botFlowVersion.create({
      data: {
        clientId: opts.clientId,
        flowId: opts.flowId,
        version: nextVersion,
        graphHash: hashBotGraph(graph, graph.translations ?? null),
        publishedGraph: immutableCopy,
        translations: graph.translations ? (graph.translations as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        assetManifest: referencedMedia,
        publishedById: opts.publishedById,
      },
    });

    return { ok: true, version: nextVersion, flowName: flow.name };
  });
}

/** Restores a historical immutable BotFlowVersion as a brand-new incremented published version (never rewrites history). */
export async function rollbackBotFlowVersion(opts: {
  flowId: string;
  clientId: string;
  targetVersion: number;
  publishedById: string;
}): Promise<{ ok: true; version: number; restoredFromVersion: number; flowName: string } | { ok: false; error: string }> {
  const settings = await getSettings();
  return db.$transaction(async (tx) => {
    const [flow, snap] = await Promise.all([
      tx.botFlow.findFirst({ where: { id: opts.flowId, clientId: opts.clientId } }),
      tx.botFlowVersion.findFirst({
        where: { flowId: opts.flowId, clientId: opts.clientId, version: opts.targetVersion },
      }),
    ]);
    if (!flow || !snap) {
      return { ok: false, error: "Flow or historical snapshot version not found." };
    }

    const restoredGraph = structuredClone(snap.publishedGraph) as unknown as BotGraphV1;
    const referencedMedia = extractMediaIdsFromGraph(restoredGraph);
    const [ownedRows, activeConnections, tenantFlows] = await Promise.all([
      referencedMedia.length
        ? tx.portalUploadedImage.findMany({
            where: { id: { in: referencedMedia }, clientId: opts.clientId },
            select: { id: true },
          })
        : Promise.resolve([] as { id: string }[]),
      tx.tenantHttpConnection.findMany({
        where: { clientId: opts.clientId, active: true },
        select: { id: true },
      }),
      tx.botFlow.findMany({
        where: { clientId: opts.clientId },
        select: { id: true, name: true, status: true, version: true, publishedGraph: true, draftGraph: true },
      }),
    ]);
    const ownedMediaIds = new Set(ownedRows.map((r) => r.id));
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

    const clientCfg = await tx.client.findUnique({
      where: { id: opts.clientId },
      select: { website: true, enabledBlueprints: true, customFields: true, enabledLocales: true },
    });
    const allowedCtaDomains = clientCfg ? extractClientAllowedDomains(clientCfg) : ["thabaal.in"];
    const customFields = readFields(clientCfg?.customFields, "customer");
    const allowedSaveFields = new Set<string>([
      ...Object.keys(AUTOMATION_BUILTIN_FIELDS),
      ...customFields.map((f) => f.key),
    ]);

    const check = validateBotGraph(restoredGraph, {
      selfFlowId: flow.id,
      requirePublished: true,
      ownedMediaIds,
      allowedCtaDomains,
      allowedSaveFields,
      enabledLocales: clientCfg?.enabledLocales ?? [],
      allowedConnectionIds,
      provider: settings.provider,
      flowRegistry,
    });
    if (!check.ok) {
      return { ok: false, error: `Snapshot v${opts.targetVersion} cannot be restored safely: ${check.errors[0]}` };
    }

    const nextVersion = flow.version + 1;
    const restoredJson = restoredGraph as unknown as Prisma.InputJsonValue;
    const updated = await tx.botFlow.updateMany({
      where: { id: flow.id, clientId: opts.clientId, version: flow.version },
      data: {
        draftGraph: restoredJson,
        publishedGraph: restoredJson,
        status: "PUBLISHED",
        version: nextVersion,
        publishedAt: new Date(),
        publishedById: opts.publishedById,
      },
    });
    if (updated.count === 0) {
      return { ok: false, error: "Flow was updated concurrently. Refresh and try rollback again." };
    }

    await tx.botFlowVersion.create({
      data: {
        clientId: opts.clientId,
        flowId: flow.id,
        version: nextVersion,
        graphHash: hashBotGraph(restoredGraph, restoredGraph.translations ?? null),
        publishedGraph: restoredJson,
        translations: restoredGraph.translations
          ? (restoredGraph.translations as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
        assetManifest: referencedMedia,
        publishedById: opts.publishedById,
      },
    });

    return { ok: true, version: nextVersion, restoredFromVersion: opts.targetVersion, flowName: flow.name };
  });
}

type FlowInboundWithReferral = FlowInboundEvent & {
  rawType?: string | null;
  voiceClassification?: "PUBLIC_BUSINESS" | "GENERAL" | "SENSITIVE" | null;
  referral?: {
    source_type?: string | null;
    source_id?: string | null;
    headline?: string | null;
    ctwa_clid?: string | null;
  } | null;
};

function scoreFlowMatch(
  flow: BotFlowRow,
  inbound: FlowInboundWithReferral,
  allowGreetingAndDefault: boolean,
): { matched: boolean; tier: number; specificity: number; reason: string } {
  const payload = parseFlowPayload(inbound.buttonPayload);

  // 1. Exact button payload ID
  if (payload?.kind === "node_choice" && payload.flowId === flow.id) {
    return { matched: true, tier: 1, specificity: 1000, reason: `button:${payload.choiceId}` };
  }

  // 2. Click-to-WhatsApp Ad referral (CTWA_AD): strictly source_type === "ad" + click id (never organic posts)
  if (flow.triggerType === "CTWA_AD") {
    const srcType = (inbound.referral?.source_type ?? "").toLowerCase();
    const clickId = inbound.referral?.ctwa_clid?.trim();
    if (srcType === "ad" && clickId) {
      if (!flow.keywords.length) {
        return { matched: true, tier: 2, specificity: 200, reason: "ctwa-ad" };
      }
      const adId = (inbound.referral?.source_id ?? "").trim().toLowerCase();
      const headline = inbound.referral?.headline ?? "";
      for (const kw of flow.keywords) {
        const cleanKw = kw.trim().toLowerCase();
        if (cleanKw && adId && adId === cleanKw) {
          return { matched: true, tier: 2, specificity: 300, reason: `ctwa-id:${kw}` };
        }
        if (headline && matchKeyword(headline, kw, "contains")) {
          return { matched: true, tier: 2, specificity: 250 + cleanKw.length, reason: `ctwa-hl:${kw}` };
        }
      }
    }
    return { matched: false, tier: 99, specificity: 0, reason: "" };
  }

  if (inbound.kind === "text") {
    const normText = normalizeChatText(inbound.text);
    // 2. Exact full-message keyword
    if (flow.triggerType === "KEYWORD" && flow.matchMode === "exact") {
      for (const kw of flow.keywords) {
        if (matchKeyword(inbound.text, kw, "exact")) {
          return { matched: true, tier: 2, specificity: normalizeChatText(kw).length + 100, reason: `exact:${kw}` };
        }
      }
    }

    // 3. Exact greeting
    if (allowGreetingAndDefault && flow.triggerType === "GREETING" && isGreetingMessage(inbound.text)) {
      return { matched: true, tier: 3, specificity: normText.length + 50, reason: `greeting:${normText}` };
    }

    // 4. Token/phrase keyword (contains) — check keyword list also for GREETING flows with extra triggers when not in cooldown
    if (flow.triggerType === "KEYWORD" && flow.matchMode !== "exact") {
      for (const kw of flow.keywords) {
        if (matchKeyword(inbound.text, kw, "contains")) {
          return { matched: true, tier: 4, specificity: normalizeChatText(kw).length, reason: `keyword:${kw}` };
        }
      }
    }
    if (allowGreetingAndDefault && flow.triggerType === "GREETING") {
      for (const kw of flow.keywords) {
        if (matchKeyword(inbound.text, kw, "contains")) {
          return { matched: true, tier: 4, specificity: normalizeChatText(kw).length, reason: `greeting-kw:${kw}` };
        }
      }
    }
  }

  // 5. Direct unprompted media trigger
  if (flow.triggerType === "MEDIA_DIRECT" && inbound.kind === "media") {
    return { matched: true, tier: 5, specificity: 10, reason: "media-direct" };
  }

  // 6. Default menu fallback
  if (allowGreetingAndDefault && flow.triggerType === "DEFAULT_MENU" && inbound.kind === "text" && normalizeChatText(inbound.text).length >= 2) {
    return { matched: true, tier: 6, specificity: 1, reason: "default-menu" };
  }

  return { matched: false, tier: 99, specificity: 0, reason: "" };
}

function pickBestMatchingFlow(
  flows: BotFlowRow[],
  inbound: FlowInboundWithReferral,
  allowGreetingAndDefault: boolean,
): { flow: BotFlowRow; reason: string } | null {
  const hits: { flow: BotFlowRow; tier: number; specificity: number; reason: string }[] = [];
  for (const f of flows) {
    if (!f.publishedGraph || f.status !== "PUBLISHED") continue;
    const m = scoreFlowMatch(f, inbound, allowGreetingAndDefault);
    if (m.matched) hits.push({ flow: f, tier: m.tier, specificity: m.specificity, reason: m.reason });
  }
  if (!hits.length) return null;
  hits.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.flow.priority - b.flow.priority ||
      b.specificity - a.specificity ||
      a.flow.createdAt.getTime() - b.flow.createdAt.getTime() ||
      a.flow.id.localeCompare(b.flow.id),
  );
  return { flow: hits[0].flow, reason: hits[0].reason };
}

async function sendTenantMediaAsset(
  cfg: WaConfig,
  customer: Cust,
  senderId: string | null,
  mediaAssetId: string,
  opts: { mediaKind: "image" | "document"; filename?: string | null; caption?: string; label: string },
) {
  const stored = await getStoredPublicImage(mediaAssetId);
  // Strict tenant ownership: refuse unassigned or foreign-tenant assets
  if (!stored || stored.clientId !== customer.clientId) return false;
  const mediaUrl = `/api/upload/${encodeURIComponent(mediaAssetId)}`;
  const isPdf = stored.mimeType === "application/pdf" || opts.mediaKind === "document";
  const res = await sendMediaMessage(cfg, customer.phone, mediaUrl, opts.caption, {
    mediaType: isPdf ? "document" : "image",
    filename: opts.filename || (isPdf ? "brochure.pdf" : "attachment.jpg"),
    mimeType: stored.mimeType,
  });
  await logMessage(
    customer.id,
    opts.label,
    opts.caption ? `${opts.caption}\n[Media: ${mediaUrl}]` : `[Media: ${mediaUrl}]`,
    res,
    senderId,
  );
  return true;
}

async function deliverOutboundActions(
  customer: Cust,
  actions: OutboundAction[],
  cfg: WaConfig,
  senderId: string | null,
  shopName: string,
  meta: {
    provider?: BotProviderType;
    wahaCfg?: ReturnType<typeof wahaConfig>;
    canSend: boolean;
    canSendTemplate?: boolean;
    allowedCtaDomains: string[];
    sessionId: string;
    inboundId: string;
    inboundText: string;
    collectedFields: Record<string, string>;
  },
) {
  const provider: BotProviderType = meta.provider ?? "META";
  let optedOutAllNow = customer.optedOut;
  const allowTemplates = meta.canSendTemplate ?? meta.canSend;
  for (const act of actions) {
    if (act.kind === "schedule_wait") continue;
    if (act.kind === "push_sheet") {
      if (act.requireConsent && optedOutAllNow) continue;
      const mappedValues: Record<string, string> = {};
      for (const m of act.mappings) {
        const col = m.column.trim();
        const src = m.sourceField.trim();
        if (!col || !src) continue;
        if (src === "name") mappedValues[col] = customer.name;
        else if (src === "phone") mappedValues[col] = customer.phone;
        else if (src === "inbound_text") mappedValues[col] = meta.inboundText;
        else if (meta.collectedFields[src] !== undefined) mappedValues[col] = meta.collectedFields[src];
      }
      await pushAutomationLeadToSheet({
        clientId: customer.clientId,
        customerId: customer.id,
        phone: customer.phone,
        name: customer.name,
        idempotencyKey: `${customer.clientId}:${meta.sessionId}:${act.nodeId}:${meta.inboundId}`,
        mappedValues,
      }).catch(() => {});
      continue;
    }

    if (act.kind === "tag") {
      const fresh = await db.customer.findUnique({ where: { id: customer.id }, select: { tags: true } });
      const nextTags = Array.from(new Set([...(fresh?.tags ?? []), act.tag].filter(Boolean)));
      await db.customer.update({ where: { id: customer.id }, data: { tags: nextTags } });
      continue;
    }

    if (act.kind === "handoff") {
      await pauseChat(customer.clientId, customer.id, act.pauseMinutes, act.reason);
      if (act.applyTag) {
        const fresh = await db.customer.findUnique({ where: { id: customer.id }, select: { tags: true } });
        const nextTags = Array.from(new Set([...(fresh?.tags ?? []), act.applyTag].filter(Boolean)));
        await db.customer.update({ where: { id: customer.id }, data: { tags: nextTags } });
      }
      continue;
    }

    if (act.kind === "opt_out") {
      if (act.scope === "all") {
        if (meta.canSend && !optedOutAllNow) {
          await textInWindow(
            customer,
            `Done. You won't receive messages from ${shopName} anymore. Reply here anytime if you change your mind.`,
            "Stopped messages",
          ).catch(() => false);
        }
        await db.customer.update({ where: { id: customer.id }, data: { optedOut: true } });
        optedOutAllNow = true;
      } else {
        const fresh = await db.customer.findUnique({ where: { id: customer.id }, select: { tags: true } });
        const nextTags = Array.from(new Set([...(fresh?.tags ?? []), "no-offers"]));
        await db.customer.update({ where: { id: customer.id }, data: { tags: nextTags } });
        if (meta.canSend && !optedOutAllNow) {
          await textInWindow(
            customer,
            `Done. You won't receive offers from ${shopName} anymore. Messages about your orders will still reach you.`,
            "Offers stopped",
          ).catch(() => false);
        }
      }
      continue;
    }

    if (provider === "LOCAL") {
      if (optedOutAllNow || !meta.canSend) continue;
      if (act.kind === "send_template" || act.kind === "whatsapp_flow") {
        // Policy/Capability guard: never auto-convert approved templates or interactive Flows on WAHA
        continue;
      }
      const sendLocalText = async (txt: string, label: string) => {
        if (!meta.wahaCfg) {
          await logMessage(customer.id, label, txt, { id: `demo.${randomUUID()}`, simulated: true }, senderId);
          return;
        }
        const wahaId = await sendWahaText(meta.wahaCfg, customer.phone, txt);
        await logMessage(customer.id, label, txt, { id: wahaId, simulated: false }, senderId);
      };
      if (act.kind === "text") {
        await sendLocalText(act.text, act.label);
      } else if (
        act.kind === "interactive_buttons" ||
        act.kind === "interactive_list" ||
        act.kind === "cta_url" ||
        act.kind === "request_location"
      ) {
        if (act.kind === "cta_url") {
          const urlCheck = validateAutomationCtaUrl(act.url, meta.allowedCtaDomains);
          if (!urlCheck.ok) continue;
        }
        await sendLocalText(formatActionForWahaText(act), act.label);
      } else if (act.kind === "media" && act.caption) {
        await sendLocalText(act.caption, act.label);
      }
      continue;
    }

    if (act.kind === "send_template") {
      if (optedOutAllNow || !allowTemplates) continue;
      const tpl = await db.template.findFirst({
        where: { clientId: customer.clientId, name: act.templateName, status: "APPROVED" },
      });
      if (!tpl) {
        console.warn(`[flow-runner] Approved template "${act.templateName}" not found for tenant ${customer.clientId}`);
        continue;
      }
      const res = await sendTemplateMessage(cfg, {
        to: customer.phone,
        templateName: tpl.name,
        language: tpl.language || act.language || "en",
        headerType: tpl.headerType === "IMAGE" || tpl.headerType === "TEXT" ? tpl.headerType : "NONE",
        headerMediaUrl: tpl.headerMediaUrl,
        headerParams: [],
        bodyParams: act.bodyParams,
      });
      await logMessage(customer.id, act.label, tpl.body || act.templateName, res, senderId);
      continue;
    }

    if (optedOutAllNow || !meta.canSend) continue;

    if (act.kind === "request_location") {
      const res = await sendLocationRequest(cfg, customer.phone, act.body);
      await logMessage(customer.id, act.label, act.body, res, senderId);
      continue;
    }

    if (act.kind === "whatsapp_flow") {
      const res = await sendWhatsAppFlowMessage(cfg, customer.phone, {
        body: act.body,
        footer: act.footer,
        metaFlowId: act.metaFlowId,
        flowToken: act.flowToken,
        ctaText: act.ctaText,
        initialScreen: act.initialScreen,
      });
      await logMessage(customer.id, act.label, `${act.body}\n[Flow: ${act.ctaText}]`, res, senderId);
      continue;
    }

    if (act.kind === "cta_url") {
      const urlCheck = validateAutomationCtaUrl(act.url, meta.allowedCtaDomains);
      if (!urlCheck.ok) {
        console.warn(`[flow-runner] Blocked unsafe CTA URL: ${urlCheck.error}`);
        continue;
      }
      const res = await sendCtaUrl(
        cfg,
        customer.phone,
        act.body,
        { text: act.buttonText, url: urlCheck.normalized },
        { ...(act.footer ? { footer: act.footer } : {}) },
      );
      await logMessage(customer.id, act.label, `${act.body}\n[${act.buttonText}: ${urlCheck.normalized}]`, res, senderId);
      continue;
    }

    if (act.kind === "text") {
      const res = await sendTextMessage(cfg, customer.phone, act.text);
      await logMessage(customer.id, act.label, act.text, res, senderId);
      continue;
    }

    if (act.kind === "media") {
      await sendTenantMediaAsset(cfg, customer, senderId, act.mediaAssetId, {
        mediaKind: act.mediaKind,
        filename: act.filename,
        caption: act.caption,
        label: act.label,
      });
      continue;
    }

    if (act.kind === "interactive_buttons") {
      const res = await sendInteractiveButtons(cfg, customer.phone, act.body, act.buttons, {
        ...(act.header ? { header: act.header } : {}),
        ...(act.footer ? { footer: act.footer } : {}),
      });
      await logMessage(customer.id, act.label, act.body, res, senderId, {
        clientId: customer.clientId,
        cfg,
        spec: buildInteractiveButtonsSpec({
          templateName: act.label,
          body: act.body,
          buttons: act.buttons,
          header: act.header,
          footer: act.footer,
        }),
      });
      continue;
    }

    if (act.kind === "interactive_list") {
      const cleanRows = act.rows.map((r) => ({
        id: r.id,
        title: r.title,
        ...(r.description ? { description: r.description } : {}),
      }));
      const res = await sendInteractiveList(cfg, customer.phone, act.body, act.buttonLabel, cleanRows, {
        ...(act.header ? { header: act.header } : {}),
        ...(act.footer ? { footer: act.footer } : {}),
      });
      await logMessage(customer.id, act.label, act.body, res, senderId, {
        clientId: customer.clientId,
        cfg,
        spec: buildInteractiveListSpec({
          templateName: act.label,
          body: act.body,
          buttonLabel: act.buttonLabel,
          rows: cleanRows,
          header: act.header,
          footer: act.footer,
        }),
      });
      continue;
    }

    if (act.kind === "builtin_reorder") {
      const ok = await offerReorder(customer.id).catch(() => false);
      if (!ok) await sendCatalogueTo(customer.id, "asked").catch(() => false);
      continue;
    }

    if (act.kind === "builtin_catalogue") {
      await sendCatalogueTo(customer.id, "asked").catch(() => false);
      continue;
    }
  }
}

/**
 * Executes the multi-tenant Chatbot Flow Engine + Knowledge lookup for an inbound webhook event.
 * Returns `true` when the message was handled by a flow/FAQ (so legacy fallback skips it),
 * or `false` to preserve legacy fallback behaviour.
 */
export async function runBotEngine(
  customer: Cust,
  inbound: FlowInboundWithReferral,
  opts: { signed: boolean; phoneNumberId?: string; senderNumberId?: string; provider?: BotProviderType; now?: Date },
): Promise<boolean> {
  const now = opts.now ?? new Date();
  if (!opts.signed || !inbound.providerMessageId || !isGlobalBotEngineEnabled()) return false;

  const settings = await getSettings();
  const activeProvider: BotProviderType = opts.provider ?? (settings.provider === "LOCAL" ? "LOCAL" : "META");
  if (activeProvider === "LOCAL" && !isWahaBotAutomationEnabled()) {
    return false;
  }

  // Strict receiving number -> tenant verification (supports Meta phoneNumberId AND WAHA verified senderNumberId)
  let verifiedNumberId: string | null = null;
  if (opts.senderNumberId) {
    const ownedNum = await db.whatsAppNumber.findFirst({
      where: { id: opts.senderNumberId, clientId: customer.clientId },
      select: { id: true },
    });
    if (!ownedNum) return false;
    verifiedNumberId = ownedNum.id;
  } else {
    const { number } = await receivingNumber(opts.phoneNumberId);
    if (!number || number.clientId !== customer.clientId) return false;
    verifiedNumberId = number.id;
  }

  // Real-Phone Draft Sandbox priority check (runs isolated even if workspace automationMode !== "engine")
  const sandbox = await handleSandboxInbound({ customer, inbound, now }).catch(() => ({ handled: false, outbound: [] }));
  if (sandbox.handled) return true;

  const client = await db.client.findUnique({
    where: { id: customer.clientId },
    select: {
      id: true,
      name: true,
      automationMode: true,
      automationLocale: true,
      countryCode: true,
      defaultLocale: true,
      defaultCurrency: true,
      timezone: true,
      enabledLocales: true,
      tenantLlmEnabled: true,
      aiDailyTokenLimit: true,
      aiRpmLimit: true,
      aiMaxConcurrent: true,
      customFields: true,
      website: true,
      enabledBlueprints: true,
    },
  });
  if (!client) return false;
  const mode = asMode(client.automationMode);
  if (mode === "legacy") return false;
  const tenantCustomFields = readFields(client.customFields, "customer");
  const allowedCtaDomains = extractClientAllowedDomains(client);

  // Non-conversational event filter (reactions/stickers): suppress fallback auto-replies in engine mode
  if (isNonConversationalInbound({ rawType: inbound.rawType, kind: inbound.kind, mediaType: inbound.media?.type, text: inbound.text })) {
    if (mode === "engine") {
      await db.engineDecision
        .create({
          data: {
            clientId: customer.clientId,
            customerId: customer.id,
            inboundId: inbound.providerMessageId,
            action: "non_conversational_suppressed",
            mode,
            executed: false,
            detail: String(inbound.rawType || inbound.text || "non-conversational").slice(0, 200),
          },
        })
        .catch(() => {});
      return true;
    }
    return false;
  }

  // Staff human-takeover guard: remain silent during active staff pause/handoff in engine mode
  const pauseState = await chatAutomation(customer.id, now);
  if (pauseState.paused) return mode === "engine";

  // Bot-loop echo protection & daily welcome cooldown
  const burstSince = new Date(now.getTime() - BOT_LOOP_GUARD.botLikeBurstWindowMs);
  const cooldownSince = new Date(now.getTime() - BOT_LOOP_GUARD.welcomeCooldownHours * 3_600_000);
  const [recentReplies, recentWelcomes, openOrdersCount, shop, pay, custMeta] = await Promise.all([
    db.reply.findMany({
      where: { customerId: customer.id, receivedAt: { gte: burstSince } },
      select: { text: true },
      take: 10,
    }),
    db.message.count({
      where: {
        customerId: customer.id,
        createdAt: { gte: cooldownSince },
        OR: [{ templateName: "Welcome" }, { templateName: { startsWith: "Bot:" } }],
      },
    }),
    db.order.count({
      where: { customerId: customer.id, status: { in: ["NEW", "CONFIRMED", "PAID", "DISPATCHED"] } },
    }),
    shopInfoFor(customer.clientId),
    paySettingsFor(customer.clientId).catch(() => null),
    db.customer.findUnique({ where: { id: customer.id }, select: { extra: true } }),
  ]);

  const botLikeRecent = recentReplies.filter((r) => detectBotEchoSignals(r.text).patternMatched).length;
  const echo = detectBotEchoSignals(inbound.text, { recentBotLikeExchanges: botLikeRecent });
  if (echo.isBotEcho) {
    await db.engineDecision
      .create({
        data: {
          clientId: customer.clientId,
          customerId: customer.id,
          inboundId: inbound.providerMessageId,
          action: "bot_loop_suppressed",
          mode,
          executed: false,
          detail: echo.reason,
        },
      })
      .catch(() => {});
    return true; // Suppress both custom flows AND default fallback to stop bot-to-bot loops
  }

  const extraObj =
    custMeta?.extra && typeof custMeta.extra === "object" && !Array.isArray(custMeta.extra)
      ? (custMeta.extra as Record<string, unknown>)
      : null;
  const autoObj =
    extraObj?.automation && typeof extraObj.automation === "object" && !Array.isArray(extraObj.automation)
      ? (extraObj.automation as Record<string, { value?: unknown }>)
      : null;
  const custPrefLocale =
    typeof autoObj?.preferredLang?.value === "string"
      ? autoObj.preferredLang.value
      : typeof extraObj?.preferredLang === "string"
        ? extraObj.preferredLang
        : null;

  const allowGreetingAndDefault = recentWelcomes < BOT_LOOP_GUARD.maxWelcomeRepliesPerDay;
  const shopOpen = pay?.settings.hoursOn ? !isShopClosed(pay.settings, now) : true;
  const vars: FlowContextVars = {
    name: customer.name,
    shop: shop.name,
    shopOpen,
    hasOpenOrder: openOrdersCount > 0,
    customerTags: customer.tags ?? [],
    defaultLocale: client.defaultLocale,
    countryCode: client.countryCode,
    currencyCode: client.defaultCurrency,
    timezone: client.timezone,
    provider: activeProvider,
  };

  // Shadow mode: dry-run match & log only without creating/mutating flow state or sending replies
  if (mode === "shadow") {
    const published = await db.botFlow.findMany({
      where: { clientId: customer.clientId, status: "PUBLISHED" },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    });
    const pick = pickBestMatchingFlow(published, inbound, allowGreetingAndDefault);
    if (!pick) return false;
    await db.engineDecision
      .create({
        data: {
          clientId: customer.clientId,
          customerId: customer.id,
          inboundId: inbound.providerMessageId,
          flowId: pick.flow.id,
          action: "flow_shadow_match",
          mode: "shadow",
          executed: false,
          detail: `${pick.flow.name} (${pick.reason})`,
        },
      })
      .catch(() => {});
    return false;
  }

  // Execute bounded AI Agent pipeline strictly OUTSIDE PostgreSQL row-lock transactions
  let precomputedAiResolution: AiResolutionInput | null = null;
  if (mode === "engine") {
    const preConv = await db.conversation.findUnique({
      where: { customerId: customer.id },
      select: { activeFlowId: true, activeNodeId: true, flowState: true, flowExpiresAt: true },
    });
    const preSess = preConv?.flowState && typeof preConv.flowState === "object" ? (preConv.flowState as FlowSessionState) : null;
    const waitingPreNode =
      preConv?.activeFlowId &&
      preConv.activeNodeId &&
      (!preConv.flowExpiresAt || preConv.flowExpiresAt > now) &&
      preSess?.lastProcessedInbound?.providerMessageId !== inbound.providerMessageId
        ? preSess?.graphSnapshot?.nodes?.find((n) => n.id === preConv.activeNodeId)
        : null;

    if (waitingPreNode?.type === "ai_agent") {
      const maxTurns = Math.min(4, Math.max(1, waitingPreNode.maxAiTurns || 3));
      const curTurns = preSess?.aiTurns ?? 0;
      if (curTurns >= maxTurns) {
        precomputedAiResolution = { selectedExitHandle: "handoff", grounded: false, handoffReason: "AI max turn limit reached" };
      } else if (
        !client.tenantLlmEnabled ||
        inbound.voiceClassification === "SENSITIVE" ||
        inbound.kind !== "text" ||
        !isSafeForPublicFaqLlm(inbound.text)
      ) {
        precomputedAiResolution = {
          selectedExitHandle: "handoff",
          grounded: false,
          handoffReason: !client.tenantLlmEnabled ? "Tenant LLM disabled" : "Sensitive or non-text message escalated",
        };
      } else {
        const quota = await reserveAiQuota({
          clientId: customer.clientId,
          estimatedTokens: 1200,
          dailyTokenLimit: client.aiDailyTokenLimit,
          rpmLimit: client.aiRpmLimit,
          maxConcurrent: client.aiMaxConcurrent,
          now,
        });
        if (!quota.ok) {
          precomputedAiResolution = {
            selectedExitHandle: "handoff",
            grounded: false,
            handoffReason: `AI quota (${quota.reason})`,
          };
        } else {
          let usedTokens = 0;
          try {
            const preLocale = resolveConversationLocale({
              explicitSessionLocale: preSess?.sessionLocale,
              customerPreferredLocale: custPrefLocale,
              inboundText: inbound.text,
              tenantDefaultLocale: client.defaultLocale,
              tenantEnabledLocales: client.enabledLocales,
              fallbackCountry: client.countryCode,
            });
            const chunks = await retrieveTenantKnowledgeChunks({
              clientId: customer.clientId,
              queryText: inbound.text,
              languageTag: preLocale,
              limit: 6,
              now,
            }).catch(() => []);
            const s = pay?.settings;
            const hoursNote = s?.hoursOn ? `${clock(s.openAt)} to ${clock(s.closeAt)}` : null;
            const agentRes = await runBoundedAiAgentStep({
              businessName: shop.name,
              systemGoal: waitingPreNode.systemGoal,
              customerMessage: inbound.text,
              retrievedChunks: chunks,
              hoursNote,
              allowedExitHandles: (waitingPreNode.exits ?? []).map((e) => e.id),
              preferredLocale: preLocale,
            });
            usedTokens = agentRes?.estimatedTokensUsed ?? 200;
            if (!agentRes || !agentRes.grounded) {
              precomputedAiResolution = {
                selectedExitHandle: "handoff",
                grounded: false,
                handoffReason: "No verified tenant knowledge match",
              };
            } else {
              precomputedAiResolution = {
                answerText: agentRes.replyText,
                selectedExitHandle: agentRes.selectedHandle,
                grounded: agentRes.grounded,
                handoffReason: agentRes.selectedHandle ? `AI exit -> ${agentRes.selectedHandle}` : undefined,
              };
            }
          } finally {
            await settleAiQuota(quota.reservation, usedTokens);
          }
        }
      }
    }
  }

  // Two-pass loop: if an automated step encounters an external http_request node, execute it OUTSIDE DB locks
  const httpOutcomes: Record<string, { ok: boolean; saveValue?: string }> = {};
  let txResult:
    | { kind: "none" }
    | { kind: "suppressed" }
    | {
        kind: "executed";
        outbound: OutboundAction[];
        flowId?: string | null;
        flowVersion?: number;
        locale?: string;
        telemetryEvents?: { nodeId: string; event: string; metadata?: Record<string, unknown> }[];
        sessionId: string;
        collectedFields: Record<string, string>;
        decision?: { flowId: string | null; nodeId: string | null; action: string; detail: string };
      } = { kind: "none" };

  for (let pass = 0; pass < 3; pass++) {
    const passTx = await db.$transaction(async (tx) => {
    const newConvId = `conv_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    await tx.$executeRaw`
      INSERT INTO "Conversation" ("id", "clientId", "customerId", "updatedAt")
      VALUES (${newConvId}, ${customer.clientId}, ${customer.id}, NOW())
      ON CONFLICT ("customerId") DO NOTHING
    `;

    const lockedRows = await tx.$queryRaw<
      {
        id: string;
        clientId: string;
        activeFlowId: string | null;
        activeNodeId: string | null;
        flowState: unknown;
        flowExpiresAt: Date | null;
        flowRetryCount: number;
      }[]
    >`
      SELECT "id", "clientId", "activeFlowId", "activeNodeId", "flowState", "flowExpiresAt", "flowRetryCount"
      FROM "Conversation"
      WHERE "customerId" = ${customer.id}
      FOR UPDATE
    `;
    const conv = lockedRows[0];
    if (!conv || conv.clientId !== customer.clientId) {
      return { kind: "none" as const };
    }

    let activeSession: FlowSessionState | null = null;
    let activeFlowRowName = "flow";
    if (conv.activeFlowId && conv.activeNodeId && conv.flowState && typeof conv.flowState === "object") {
      const expired = conv.flowExpiresAt && conv.flowExpiresAt <= now;
      if (expired) {
        await tx.conversation.update({
          where: { id: conv.id },
          data: { activeFlowId: null, activeNodeId: null, flowState: Prisma.DbNull, flowExpiresAt: null, flowRetryCount: 0 },
        });
      } else {
        const activeFlowRow = await tx.botFlow.findFirst({
          where: { id: conv.activeFlowId, clientId: customer.clientId },
          select: { id: true, status: true, name: true, version: true },
        });
        if (!activeFlowRow || activeFlowRow.status === "PAUSED") {
          // Emergency PAUSED flow: terminate active session safely and hand over to staff
          await tx.conversation.update({
            where: { id: conv.id },
            data: {
              activeFlowId: null,
              activeNodeId: null,
              flowState: Prisma.DbNull,
              flowExpiresAt: null,
              flowRetryCount: 0,
              pausedUntil: new Date(now.getTime() + 24 * 60 * 60_000),
              pausedBy: "Paused flow safe handoff",
            },
          });
          return {
            kind: "executed" as const,
            outbound: [
              { kind: "text" as const, text: `Thanks! Someone from ${shop.name} will reply to you here shortly.`, label: "Handed to staff" },
            ],
            sessionId: conv.activeFlowId ?? "paused",
            collectedFields: {} as Record<string, string>,
            decision: { flowId: conv.activeFlowId, nodeId: conv.activeNodeId, action: "flow_emergency_paused", detail: "Emergency paused -> staff handoff" },
          };
        }
        activeSession = conv.flowState as FlowSessionState;
        activeFlowRowName = activeFlowRow.name;
      }
    }

    let stepRes;
    let usedFlowId = "";
    let usedFlowName = "flow";
    let usedFlowVersion = 1;
    let usedReason = "";
    const resolvedLocale = resolveConversationLocale({
      explicitSessionLocale: activeSession?.sessionLocale,
      customerPreferredLocale: custPrefLocale,
      inboundText: inbound.text,
      tenantDefaultLocale: client.defaultLocale,
      tenantEnabledLocales: client.enabledLocales,
      fallbackCountry: client.countryCode,
    });
    const published = await tx.botFlow.findMany({
      where: { clientId: customer.clientId, status: "PUBLISHED" },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    });
    const publishedMap = new Map(
      published
        .filter((f) => Boolean(f.publishedGraph))
        .map((f) => [
          f.id,
          { id: f.id, version: f.version, name: f.name, graph: f.publishedGraph as unknown as BotGraphV1 },
        ]),
    );
    const localizedVars: FlowContextVars = {
      ...vars,
      locale: resolvedLocale,
      httpOutcomes,
      pauseOnHttpRequest: pass < 2,
      experimentSeed: customer.id,
      subflowLookup: (fid) => publishedMap.get(fid) ?? null,
      flowTokenIssuer: (nodeId, sess) =>
        signFlowSessionToken({
          clientId: customer.clientId,
          flowId: sess.flowId,
          nodeId,
          sessionId: sess.sessionId,
          issuedAt: now.getTime(),
        }),
    };

    if (activeSession) {
      usedFlowId = activeSession.flowId;
      usedFlowName = activeFlowRowName;
      usedFlowVersion = activeSession.publishedVersion;
      usedReason = "session-continue";
      stepRes = stepFlowGraph({
        flow: { id: activeSession.flowId, version: activeSession.publishedVersion, name: usedFlowName, graph: activeSession.graphSnapshot },
        activeSession,
        inbound,
        vars: localizedVars,
        aiResolution: precomputedAiResolution,
        now,
      });

      // If unrelated text while sitting on an interactive button menu or wait timer, cancel wait timer & allow switching!
      if (stepRes.status === "not_matched") {
        await tx.botScheduledJob.updateMany({
          where: { clientId: customer.clientId, sessionId: activeSession.sessionId, status: "PENDING" },
          data: { status: "CANCELLED", lastError: "Cancelled by customer reply before delay elapsed" },
        });
        await tx.conversation.update({
          where: { id: conv.id },
          data: { activeFlowId: null, activeNodeId: null, flowState: Prisma.DbNull, flowExpiresAt: null, flowRetryCount: 0 },
        });
        activeSession = null;
      }
    }

    if (!activeSession) {
      const picked = pickBestMatchingFlow(published, inbound, allowGreetingAndDefault);
      if (!picked || !picked.flow.publishedGraph) {
        return { kind: "none" as const };
      }
      usedFlowId = picked.flow.id;
      usedFlowName = picked.flow.name;
      usedFlowVersion = picked.flow.version;
      usedReason = picked.reason;
      stepRes = stepFlowGraph({
        flow: {
          id: picked.flow.id,
          version: picked.flow.version,
          name: picked.flow.name,
          graph: picked.flow.publishedGraph as unknown as BotGraphV1,
        },
        activeSession: null,
        inbound,
        vars: localizedVars,
        now,
      });
    }

    if (!stepRes || stepRes.status === "duplicate" || stepRes.status === "stale_ignored") {
      return { kind: "suppressed" as const };
    }
    if (stepRes.status === "not_matched") {
      return { kind: "none" as const };
    }

    if (stepRes.pendingHttpNode) {
      const preCollected = {
        ...(activeSession?.collectedText ?? {}),
        ...(stepRes.nextSession?.collectedText ?? {}),
      };
      return {
        kind: "needs_http" as const,
        node: stepRes.pendingHttpNode,
        vars: localizedVars,
        collectedText: preCollected,
        sessionId: stepRes.nextSession?.sessionId ?? activeSession?.sessionId ?? usedFlowId,
      };
    }

    // Build authoritative server execution context verifying kill-switches & tenant bounds
    const execCtx = buildBotExecutionContext({
      tenantId: customer.clientId,
      conversationId: conv.id,
      inboundEventId: inbound.providerMessageId,
      sessionId: stepRes.nextSession?.sessionId ?? activeSession?.sessionId ?? usedFlowId,
      flowId: usedFlowId,
      flowVersion: usedFlowVersion,
      nodeId: stepRes.lastNodeId ?? "",
      locale: resolvedLocale,
      timezone: client.timezone,
      countryCode: client.countryCode,
      currencyCode: client.defaultCurrency,
      automationMode: mode,
      executionMode: "LIVE",
      optedOut: customer.optedOut,
      serviceWindowOpen: true,
      humanPaused: pauseState.paused,
    });
    if (!execCtx.policy.globalEngineEnabled || !execCtx.policy.tenantEnabled) {
      return { kind: "none" as const };
    }

    const handoffAct = stepRes.outbound.find((a): a is Extract<OutboundAction, { kind: "handoff" }> => a.kind === "handoff");
    const handoffCtx: BotHandoffContext | undefined =
      stepRes.handoffContext ?? handoffAct?.handoffContext;
    const pausedUntil = handoffAct
      ? handoffAct.pauseMinutes == null
        ? PAUSE_FOREVER
        : new Date(now.getTime() + handoffAct.pauseMinutes * 60_000)
      : undefined;

    // Persist allowlisted collected fields inside same locked transaction (fixed order: Conversation -> Customer)
    if (stepRes.persistFields && stepRes.persistFields.length > 0) {
      const custLockRows = await tx.$queryRaw<{ id: string; extra: unknown }[]>`
        SELECT "id", "extra"
        FROM "Customer"
        WHERE "id" = ${customer.id} AND "clientId" = ${customer.clientId}
        FOR UPDATE
      `;
      const lockedCustomer = custLockRows[0];
      if (lockedCustomer) {
        const captures: CapturedFieldInput[] = [];
        for (const pf of stepRes.persistFields) {
          const spec = resolveCapturableField(pf.key, tenantCustomFields, pf.inputType, pf.overwritePolicy);
          if (!spec) continue;
          captures.push({
            key: spec.key,
            label: spec.label,
            type: spec.type,
            value: pf.value,
            overwritePolicy: spec.overwritePolicy,
            nodeId: pf.nodeId,
          });
        }
        if (captures.length > 0) {
          const mergedExtra = mergeCustomerExtraAutomation({
            currentExtra: lockedCustomer.extra,
            captures,
            tenantCustomFields,
            flowId: usedFlowId,
            flowVersion: usedFlowVersion,
            now,
          });
          await tx.customer.update({
            where: { id: lockedCustomer.id },
            data: { extra: mergedExtra as unknown as Prisma.InputJsonValue },
          });
        }
      }
    }

    const flowStateToSave: Prisma.InputJsonValue | typeof Prisma.DbNull = stepRes.nextSession
      ? (stepRes.nextSession as unknown as Prisma.InputJsonValue)
      : handoffCtx
        ? ({ schemaVersion: 1, handoffContext: { ...handoffCtx, flowName: usedFlowName || handoffCtx.flowName } } as unknown as Prisma.InputJsonValue)
        : Prisma.DbNull;

    await tx.conversation.update({
      where: { id: conv.id },
      data: {
        activeFlowId: stepRes.nextSession ? stepRes.nextSession.flowId : null,
        activeNodeId: stepRes.nextSession ? stepRes.nextSession.currentNodeId : null,
        flowState: flowStateToSave,
        flowExpiresAt: stepRes.nextSession ? stepRes.nextExpiresAt : null,
        flowRetryCount: stepRes.nextSession ? stepRes.nextSession.nodeRetryCount : 0,
        ...(pausedUntil ? { pausedUntil, pausedBy: handoffAct?.reason ?? "Flow handoff" } : {}),
      },
    });

    const usedSessionId = stepRes.nextSession?.sessionId ?? activeSession?.sessionId ?? usedFlowId;
    for (const act of stepRes.outbound) {
      if (act.kind === "schedule_wait") {
        const runAt = new Date(now.getTime() + act.delayMinutes * 60_000);
        const idemKey = `wait:${usedSessionId}:${act.nodeId}:${usedFlowVersion}`;
        await tx.botScheduledJob.upsert({
          where: { idempotencyKey: idemKey },
          update: { runAt, status: "PENDING", leaseUntil: null, lastError: null },
          create: {
            clientId: customer.clientId,
            conversationId: conv.id,
            customerId: customer.id,
            flowId: usedFlowId,
            flowVersion: usedFlowVersion,
            nodeId: act.nodeId,
            sessionId: usedSessionId,
            idempotencyKey: idemKey,
            runAt,
            status: "PENDING",
          },
        });
      }
    }

    await tx.engineDecision
      .create({
        data: {
          clientId: customer.clientId,
          customerId: customer.id,
          inboundId: inbound.providerMessageId,
          flowId: usedFlowId!,
          nodeId: stepRes.lastNodeId,
          action: stepRes.outbound[0]?.kind ?? "flow_step",
          mode: "engine",
          executed: true,
          detail: `${usedFlowName} (${usedReason}): ${stepRes.summary}`.slice(0, 400),
        },
      })
      .catch((e) => {
        if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
      });

    const collectedFieldsSnapshot: Record<string, string> = {
      ...(activeSession?.collectedText ?? {}),
      ...(stepRes.nextSession?.collectedText ?? {}),
    };
    for (const pf of stepRes.persistFields ?? []) {
      collectedFieldsSnapshot[pf.key] = pf.value;
    }

    return {
      kind: "executed" as const,
      outbound: stepRes.outbound,
      flowId: usedFlowId,
      flowVersion: usedFlowVersion,
      locale: resolvedLocale,
      telemetryEvents: stepRes.telemetryEvents ?? [],
      sessionId: usedSessionId,
      collectedFields: collectedFieldsSnapshot,
    };
  });

    if (passTx.kind === "needs_http") {
      const bodyStr =
        passTx.node.method === "POST"
          ? renderFlowBodyJson(passTx.node.bodyTemplate, passTx.vars, passTx.collectedText, now)
          : null;
      const httpRes = await executeTenantHttpRequest({
        clientId: customer.clientId,
        connectionId: passTx.node.connectionId,
        method: passTx.node.method,
        url: passTx.node.url,
        bodyJson: bodyStr,
        idempotencyKey: `${customer.clientId}:${passTx.sessionId}:${passTx.node.id}:${inbound.providerMessageId}`,
        extractField: passTx.node.extractField ?? null,
      }).catch((e) => ({ ok: false as const, error: e instanceof Error ? e.message : "HTTP failed" }));
      httpOutcomes[passTx.node.id] = {
        ok: httpRes.ok,
        saveValue: "extractedValue" in httpRes ? httpRes.extractedValue : undefined,
      };
      continue;
    }

    txResult = passTx;
    break;
  }

  if (txResult.kind === "suppressed") return true;

  // Enforce messaging policy guard outside the lock transaction before any Meta API / WAHA send
  const ctx = await replyContext(customer, now);
  const wahaCfg = activeProvider === "LOCAL" ? wahaConfig(settings) : null;
  const canSend =
    !customer.optedOut &&
    ctx.open &&
    (activeProvider === "META" ? settings.provider === "META" : settings.provider === "LOCAL" && isWahaBotAutomationEnabled());
  const canSendTemplate = activeProvider === "META" && settings.provider === "META" && !customer.optedOut;

  if (txResult.kind === "executed") {
    if (activeProvider === "META" && canSend && inbound.providerMessageId && !inbound.providerMessageId.startsWith("sim-")) {
      await markMessageReadAndTyping(ctx.cfg, inbound.providerMessageId, true).catch(() => false);
    }
    await Promise.all([
      deliverOutboundActions(customer, txResult.outbound, ctx.cfg, verifiedNumberId ?? ctx.number?.id ?? null, shop.name, {
        provider: activeProvider,
        wahaCfg,
        canSend,
        canSendTemplate,
        allowedCtaDomains,
        sessionId: txResult.sessionId,
        inboundId: inbound.providerMessageId,
        inboundText: inbound.text,
        collectedFields: txResult.collectedFields,
      }),
      "flowId" in txResult && txResult.flowId
        ? recordNodeMetricsBatch({
            clientId: customer.clientId,
            flowId: txResult.flowId,
            flowVersion: txResult.flowVersion ?? 1,
            sessionId: txResult.sessionId,
            inboundEventId: inbound.providerMessageId,
            locale: txResult.locale ?? "en-IN",
            events: (txResult.telemetryEvents ?? []) as Parameters<typeof recordNodeMetricsBatch>[0]["events"],
            now,
          })
        : Promise.resolve(),
    ]);
    return true;
  }

  // No published flow matched -> check deterministic Tenant Knowledge Base (+ opt-in guarded FAQ LLM)
  if (inbound.kind === "text" && inbound.text.trim()) {
    const canTryFallbackLlm = client.tenantLlmEnabled && inbound.voiceClassification !== "SENSITIVE";
    const knowledge = await resolveTenantKnowledge({
      clientId: customer.clientId,
      customerText: inbound.text,
      automationLocale: client.automationLocale,
      preferredLocaleTag: client.defaultLocale,
      tenantLlmEnabled: canTryFallbackLlm,
      aiDailyTokenLimit: client.aiDailyTokenLimit,
      aiRpmLimit: client.aiRpmLimit,
      aiMaxConcurrent: client.aiMaxConcurrent,
    });
    if (knowledge) {
      await db.engineDecision
        .create({
          data: {
            clientId: customer.clientId,
            customerId: customer.id,
            inboundId: inbound.providerMessageId,
            action: knowledge.source,
            mode: "engine",
            executed: canSend,
            detail: knowledge.question.slice(0, 200),
          },
        })
        .catch(() => {});

      if (canSend) {
        if (knowledge.mediaAssetId) {
          await sendTenantMediaAsset(ctx.cfg, customer, ctx.number?.id ?? null, knowledge.mediaAssetId, {
            mediaKind: knowledge.mediaAssetId.toLowerCase().endsWith(".pdf") ? "document" : "image",
            caption: knowledge.answer,
            label: "Bot: FAQ",
          });
        } else {
          const res = await sendTextMessage(ctx.cfg, customer.phone, knowledge.answer);
          await logMessage(customer.id, "Bot: FAQ", knowledge.answer, res, ctx.number?.id ?? null);
        }
      }
      return true;
    }

    // Aggregate safe, non-sensitive missed questions (no prescriptions, OTP/PAN/UTR, phone numbers, or greetings)
    const cleanedMissed = normalizeChatText(inbound.text).replace(/\d{5,}/g, "[#]").slice(0, 160);
    if (cleanedMissed.length >= 4 && !isGreetingMessage(inbound.text) && isSafeForPublicFaqLlm(inbound.text)) {
      await db.engineDecision
        .create({
          data: {
            clientId: customer.clientId,
            customerId: customer.id,
            inboundId: inbound.providerMessageId,
            action: "unmatched_question",
            mode: "engine",
            executed: false,
            detail: cleanedMissed,
          },
        })
        .catch(() => {});
    }
  }

  return false;
}

/**
 * Polls durable `BotScheduledJob` rows safely using PostgreSQL FOR UPDATE SKIP LOCKED (V3-C).
 * Cancels cleanly if customer opted out, paused, or moved off the wait step; strictly restricts
 * deliveries outside the 24-hour Meta service window to `send_template` actions only.
 */
export async function processScheduledBotJobs(now = new Date(), limit = 25): Promise<{ claimed: number; completed: number; cancelled: number }> {
  if (!isGlobalBotEngineEnabled()) return { claimed: 0, completed: 0, cancelled: 0 };

  const batchLimit = Math.max(1, Math.min(100, limit));
  const leaseUntil = new Date(now.getTime() + 120_000);

  const claimed = await db.$transaction(async (tx) => {
    const dueRows = await tx.$queryRaw<
      {
        id: string;
        clientId: string;
        conversationId: string;
        customerId: string;
        flowId: string;
        flowVersion: number;
        nodeId: string;
        sessionId: string;
      }[]
    >`
      SELECT "id", "clientId", "conversationId", "customerId", "flowId", "flowVersion", "nodeId", "sessionId"
      FROM "BotScheduledJob"
      WHERE "status" = 'PENDING' AND "runAt" <= ${now}
      ORDER BY "runAt" ASC
      LIMIT ${batchLimit}
      FOR UPDATE SKIP LOCKED
    `;
    if (!dueRows.length) return [];
    const ids = dueRows.map((r) => r.id);
    await tx.botScheduledJob.updateMany({
      where: { id: { in: ids } },
      data: { status: "RUNNING", leaseUntil, attempts: { increment: 1 } },
    });
    return dueRows;
  });

  let completed = 0;
  let cancelled = 0;
  const settings = await getSettings();

  for (const job of claimed) {
    try {
      const [customer, client, conv, shop] = await Promise.all([
        db.customer.findUnique({ where: { id: job.customerId }, select: { id: true, clientId: true, phone: true, name: true, optedOut: true, tags: true } }),
        db.client.findUnique({ where: { id: job.clientId }, select: { id: true, automationMode: true, defaultLocale: true, countryCode: true, defaultCurrency: true, timezone: true, website: true, enabledBlueprints: true } }),
        db.conversation.findUnique({ where: { customerId: job.customerId } }),
        shopInfoFor(job.clientId),
      ]);

      const activeSess = conv?.flowState && typeof conv.flowState === "object" ? (conv.flowState as FlowSessionState) : null;
      const validState =
        customer &&
        client &&
        asMode(client.automationMode) === "engine" &&
        !customer.optedOut &&
        conv &&
        (!conv.pausedUntil || conv.pausedUntil <= now) &&
        conv.activeFlowId === job.flowId &&
        conv.activeNodeId === job.nodeId &&
        activeSess?.sessionId === job.sessionId;

      if (!validState || !customer || !client || !conv || !activeSess) {
        await db.botScheduledJob.update({
          where: { id: job.id },
          data: { status: "CANCELLED", lastError: "Superseded, paused, or opted out before wake", leaseUntil: null },
        });
        cancelled++;
        continue;
      }

      const flowRow = await db.botFlow.findFirst({ where: { id: job.flowId, clientId: job.clientId }, select: { name: true, status: true } });
      if (!flowRow || flowRow.status !== "PUBLISHED") {
        await db.botScheduledJob.update({
          where: { id: job.id },
          data: { status: "CANCELLED", lastError: "Flow no longer published", leaseUntil: null },
        });
        cancelled++;
        continue;
      }

      const publishedChildRows = await db.botFlow.findMany({
        where: { clientId: job.clientId, status: "PUBLISHED" },
        select: { id: true, version: true, name: true, publishedGraph: true },
      });
      const childMap = new Map(
        publishedChildRows
          .filter((r) => Boolean(r.publishedGraph))
          .map((r) => [r.id, { id: r.id, version: r.version, name: r.name, graph: r.publishedGraph as unknown as BotGraphV1 }]),
      );

      const vars: FlowContextVars = {
        name: customer.name,
        shop: shop.name,
        shopOpen: true,
        hasOpenOrder: false,
        customerTags: customer.tags ?? [],
        locale: activeSess.sessionLocale || client.defaultLocale,
        defaultLocale: client.defaultLocale,
        countryCode: client.countryCode,
        currencyCode: client.defaultCurrency,
        timezone: client.timezone,
        provider: settings.provider === "LOCAL" ? "LOCAL" : "META",
        experimentSeed: customer.id,
        subflowLookup: (fid) => childMap.get(fid) ?? null,
      };
      const resumed = resumeWaitStep({ flowName: flowRow.name, activeSession: activeSess, vars, now });
      if (resumed.status !== "handled") {
        await db.botScheduledJob.update({
          where: { id: job.id },
          data: { status: "CANCELLED", lastError: resumed.summary, leaseUntil: null },
        });
        cancelled++;
        continue;
      }

      const ctx = await replyContext(customer, now);
      const windowOpen = ctx.open;
      const canSendFreeform =
        !customer.optedOut &&
        windowOpen &&
        (settings.provider === "META" || (settings.provider === "LOCAL" && isWahaBotAutomationEnabled()));
      const canSendTemplate = settings.provider === "META" && !customer.optedOut;
      const jobWahaCfg = settings.provider === "LOCAL" ? wahaConfig(settings) : null;
      const deliverable = windowOpen
        ? resumed.outbound
        : resumed.outbound.filter((a) => a.kind === "send_template" || a.kind === "tag" || a.kind === "handoff" || a.kind === "schedule_wait");
      const suppressedCount = resumed.outbound.length - deliverable.length;

      await db.$transaction(async (tx) => {
        await tx.conversation.update({
          where: { id: conv.id },
          data: {
            activeFlowId: resumed.nextSession ? resumed.nextSession.flowId : null,
            activeNodeId: resumed.nextSession ? resumed.nextSession.currentNodeId : null,
            flowState: resumed.nextSession ? (resumed.nextSession as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
            flowExpiresAt: resumed.nextSession ? resumed.nextExpiresAt : null,
          },
        });
        for (const act of deliverable) {
          if (act.kind === "schedule_wait") {
            const nextRun = new Date(now.getTime() + act.delayMinutes * 60_000);
            const idem = `wait:${job.sessionId}:${act.nodeId}:${job.flowVersion}`;
            await tx.botScheduledJob.upsert({
              where: { idempotencyKey: idem },
              update: { runAt: nextRun, status: "PENDING", leaseUntil: null },
              create: {
                clientId: job.clientId,
                conversationId: conv.id,
                customerId: customer.id,
                flowId: job.flowId,
                flowVersion: job.flowVersion,
                nodeId: act.nodeId,
                sessionId: job.sessionId,
                idempotencyKey: idem,
                runAt: nextRun,
                status: "PENDING",
              },
            });
          }
        }
        await tx.botScheduledJob.update({
          where: { id: job.id },
          data: { status: "COMPLETED", leaseUntil: null, lastError: null },
        });
        await tx.engineDecision
          .create({
            data: {
              clientId: job.clientId,
              customerId: customer.id,
              inboundId: `job_${job.id}`,
              flowId: job.flowId,
              nodeId: resumed.lastNodeId,
              action: !windowOpen && suppressedCount > 0 ? "wait_resumed_outside_window_template_only" : "wait_resumed",
              mode: "engine",
              executed: canSendTemplate || canSendFreeform,
              detail: !windowOpen
                ? `Wait resumed outside 24h window (${suppressedCount} freeform msg(s) blocked; templates allowed)`
                : `Wait resumed cleanly within 24h window`,
            },
          })
          .catch(() => {});
      });

      await deliverOutboundActions(customer, deliverable, ctx.cfg, ctx.number?.id ?? null, shop.name, {
        provider: settings.provider === "LOCAL" ? "LOCAL" : "META",
        wahaCfg: jobWahaCfg,
        canSend: canSendFreeform,
        canSendTemplate,
        allowedCtaDomains: extractClientAllowedDomains(client),
        sessionId: job.sessionId,
        inboundId: `job_${job.id}`,
        inboundText: "",
        collectedFields: activeSess.collectedText ?? {},
      });
      completed++;
    } catch (err) {
      await db.botScheduledJob
        .update({
          where: { id: job.id },
          data: {
            status: "FAILED",
            leaseUntil: null,
            lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          },
        })
        .catch(() => {});
    }
  }

  return { claimed: claimed.length, completed, cancelled };
}
