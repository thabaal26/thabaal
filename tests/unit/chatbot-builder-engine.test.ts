import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { validateBotGraph, FLOW_LIMITS, PRESCRIPTION_COLLECTION_POLICY, type BotGraphV1 } from "@/lib/engine/flow-schema";
import { STARTER_BLUEPRINTS } from "@/lib/engine/starter-blueprints";
import {
  normalizeChatText,
  containsTamilScript,
  isGreetingMessage,
  isNonConversationalInbound,
  detectBotEchoSignals,
} from "@/lib/engine/text-guard";
import {
  FLOW_BTN_PREFIX,
  COLLECT_DONE_PREFIX,
  simulateFlowSequence,
  stepFlowGraph,
} from "@/lib/engine/flow-engine-core";
import { publishBotFlow, rollbackBotFlowVersion, processScheduledBotJobs, runBotEngine } from "@/lib/engine/flow-runner";
import { reserveAiQuota, settleAiQuota } from "@/lib/engine/ai-quota";
import { ingestDocumentTextChunks, retrieveTenantKnowledgeChunks } from "@/lib/engine/knowledge-chunks";
import { isTrustedMetaMediaUrl, resolveAndTranscribeVoiceNote } from "@/lib/engine/voice-stt";
import {
  computeThabaalWebhookSignature,
  executeTenantHttpRequest,
  isPublicRoutableIp,
  validateConnectorHost,
} from "@/lib/engine/http-connector";
import {
  decryptWhatsAppFlowRequest,
  deriveFlowPublicKeyInfo,
  encryptWhatsAppFlowResponse,
  generateWhatsAppFlowKeyPair,
  signFlowSessionToken,
  verifyFlowSessionToken,
} from "@/lib/engine/wa-flows-crypto";
import { seal } from "@/lib/secret-box";
import { isSafeForPublicFaqLlm, resolveTenantKnowledge } from "@/lib/engine/bot-knowledge";
import { readFields } from "@/lib/custom-fields";
import { atomicMergeCustomerExtra, atomicResolveAutomationCapture } from "@/lib/customer-extra-store";
import { replyWindowEnd } from "@/lib/replies";
import {
  extractAutomationFields,
  extractHandoffContext,
  mergeCustomerExtraAutomation,
  resolveCapturableField,
  validateAutomationCtaUrl,
  validateCapturedFieldValue,
} from "@/lib/engine/field-registry";
import {
  formatActionForWahaText,
  matchPendingPromptReply,
  normalizeWahaInboundPayload,
} from "@/lib/engine/waha-adapter";
import {
  applyNodeTranslation,
  detectHighConfidenceLocale,
  formatTenantMoney,
  formatTenantTimestamp,
  isValidBcp47Tag,
  resolveConversationLocale,
} from "@/lib/engine/i18n-flow";
import { escapeSheetCell, pushAutomationLeadToSheet } from "@/lib/google-sheets-live";

test("CHATBOT-BUILDER-ENGINE: Full hybrid invariants, locking, isolation & multi-page UX", async (t) => {
  const ts = Date.now();
  const clientAId = `cli_bot_a_${ts}`;
  const clientBId = `cli_bot_b_${ts}`;
  const userManagerId = `usr_bot_mgr_${ts}`;
  const userViewerId = `usr_bot_vw_${ts}`;
  const adminUserId = `usr_bot_adm_${ts}`;
  const assetAId = `botasset_a_${ts}.pdf`;
  const assetBId = `botasset_b_${ts}.pdf`;
  const phoneNumberIdA = `pn_bot_a_${ts}`;

  await db.setting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, provider: "LOCAL", wahaUrl: "" },
  });

  await db.client.createMany({
    data: [
      {
        id: clientAId,
        name: "Arumugam Bot Test Pharmacy",
        businessType: "pharmacy",
        automationMode: "engine",
        automationLocale: "AUTO",
        tenantLlmEnabled: false,
        planRequired: false,
      },
      {
        id: clientBId,
        name: "Other Tenant Oils",
        businessType: "retail",
        automationMode: "legacy",
        tenantLlmEnabled: false,
        planRequired: false,
      },
    ],
  });

  await db.whatsAppNumber.create({
    data: {
      clientId: clientAId,
      label: "Main Pharmacy",
      phoneNumberId: phoneNumberIdA,
      businessAccountId: `waba_a_${ts}`,
      displayPhone: "+91 98765 00001",
      verifiedName: "Arumugam Pharmacy",
      isDefault: true,
    },
  });

  await db.user.createMany({
    data: [
      {
        id: userManagerId,
        email: `botmgr-${ts}@example.com`,
        name: "Pharmacy Owner",
        passwordHash: "unused",
        role: "CLIENT",
        access: "MANAGER",
        clientId: clientAId,
      },
      {
        id: userViewerId,
        email: `botvw-${ts}@example.com`,
        name: "Pharmacy Viewer",
        passwordHash: "unused",
        role: "CLIENT",
        access: "VIEWER",
        clientId: clientAId,
      },
      {
        id: adminUserId,
        email: `botadm-${ts}@example.com`,
        name: "Portal Admin",
        passwordHash: "unused",
        role: "ADMIN",
      },
    ],
  });

  await db.portalUploadedImage.createMany({
    data: [
      { id: assetAId, clientId: clientAId, mimeType: "application/pdf", data: Buffer.from("%PDF-1.4\n"), isPublic: false },
      { id: assetBId, clientId: clientBId, mimeType: "application/pdf", data: Buffer.from("%PDF-1.4\n"), isPublic: false },
    ],
  });

  const { createSession, setTestSessionToken } = await import("@/lib/session");
  const {
    createBotFlowFromBlueprintAction,
    saveBotFlowDraftAction,
    publishBotFlowAction,
    deleteBotFlowAction,
    saveKnowledgeItemAction,
    loadStarterKnowledgeAction,
    simulateBotFlowAction,
    updateWorkspaceBotSettingsAction,
    resumeBotFromHandoffAction,
    applyQuickSetupWizardAction,
    cloneBotFlowToTenantAction,
    rollbackBotFlowVersionAction,
    createDraftSandboxAttemptAction,
  } = await import("@/app/(portal)/dashboard/actions/automation");
  const { deleteClient } = await import("@/app/(portal)/dashboard/actions/clients");

  t.after(async () => {
    setTestSessionToken(null);
    delete process.env.BOT_ENGINE_GLOBAL_DISABLED;
    await db.botSandboxToken.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.botNodeMetric.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.botFlowVersion.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.sheetLog.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.engineDecision.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.conversation.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.botFlow.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.botKnowledgeItem.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.portalUploadedImage.deleteMany({ where: { id: { in: [assetAId, assetBId] } } }).catch(() => {});
    await db.user.deleteMany({ where: { id: { in: [userManagerId, userViewerId, adminUserId] } } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: [clientAId, clientBId] } } }).catch(() => {});
  });

  await t.test("1. All 7 starter vertical blueprints pass strict publish validation", () => {
    const keys = Object.keys(STARTER_BLUEPRINTS);
    assert.ok(keys.includes("pharmacy"));
    assert.ok(keys.includes("retail"));
    assert.ok(keys.includes("consulting"));
    assert.ok(keys.includes("restaurant"));
    assert.ok(keys.includes("service"));
    assert.ok(keys.includes("wholesale"));
    assert.ok(keys.includes("other"));

    for (const vert of keys) {
      for (const seed of STARTER_BLUEPRINTS[vert]) {
        const res = validateBotGraph(seed.graph, { requirePublished: true });
        assert.equal(res.ok, true, `Blueprint ${vert}/${seed.key} failed: ${res.errors.join("; ")}`);
      }
    }
  });

  await t.test("2. Graph safety checks: mandatory handoff, cycle rejection, node cap, foreign media rejection", () => {
    const noHandoff: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "m1",
      nodes: [{ id: "m1", type: "send_message", label: "M1", text: "Hello" }],
      edges: [],
    };
    const r1 = validateBotGraph(noHandoff, { requirePublished: true });
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => /handoff/i.test(e)));

    const cyclic: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "a",
      nodes: [
        { id: "a", type: "send_message", label: "A", text: "Loop A" },
        { id: "b", type: "send_message", label: "B", text: "Loop B" },
        { id: "h", type: "handoff", label: "H", replyText: "Staff" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "a", sourceHandle: "next", targetNodeId: "b" },
        { id: "e2", sourceNodeId: "b", sourceHandle: "next", targetNodeId: "a" },
      ],
    };
    const r2 = validateBotGraph(cyclic, { requirePublished: true });
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => /cycle|loop/i.test(e)));

    const tooMany: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "n0",
      nodes: Array.from({ length: FLOW_LIMITS.maxNodes + 1 }, (_, i) => ({
        id: `n${i}`,
        type: "send_message" as const,
        label: `N${i}`,
        text: "ok",
      })),
      edges: [],
    };
    assert.equal(validateBotGraph(tooMany, { requirePublished: false }).ok, false);

    const foreignMedia: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "s1",
      nodes: [
        { id: "s1", type: "send_message", label: "PDF", text: "Brochure", mediaAssetId: assetBId, mediaKind: "document" },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Done" },
      ],
      edges: [{ id: "e1", sourceNodeId: "s1", sourceHandle: "next", targetNodeId: "h1" }],
    };
    const r4 = validateBotGraph(foreignMedia, { requirePublished: true, ownedMediaIds: new Set([assetAId]) });
    assert.equal(r4.ok, false);
    assert.ok(r4.errors.some((e) => /workspace|asset|upload/i.test(e)));
  });

  await t.test("3. Tamil normalization, greeting match, reaction/sticker & bot-echo guards", () => {
    assert.equal(normalizeChatText("  வணக்கம்!!  "), "வணக்கம்");
    assert.equal(containsTamilScript("வணக்கம் நண்பா"), true);
    assert.equal(containsTamilScript("Hello"), false);
    assert.equal(isGreetingMessage("Gi"), true);
    assert.equal(isGreetingMessage("வணக்கம்"), true);
    assert.equal(isGreetingMessage("Vanakkam!"), true);
    assert.equal(isGreetingMessage("2 peice"), false);

    assert.equal(isNonConversationalInbound({ rawType: "reaction", text: "Reacted 👍🏻" }), true);
    assert.equal(isNonConversationalInbound({ rawType: "sticker", text: "[Sticker]" }), true);
    assert.equal(isNonConversationalInbound({ rawType: "text", text: "Hi" }), false);

    const echo = detectBotEchoSignals("Thank you for contacting ABC Traders! Let us know how we can help.");
    assert.equal(echo.isBotEcho, true);
    const burst = detectBotEchoSignals("okay", { recentBotLikeExchanges: 3 });
    assert.equal(burst.burstExceeded, true);
  });

  await t.test("4. Multi-page collect_input (retry preserved, max 5 pages, stale/dup guards, handoff)", () => {
    const rxSeed = STARTER_BLUEPRINTS.pharmacy[0];
    const sim = simulateFlowSequence({
      flowId: "flow_rx",
      flowName: rxSeed.name,
      graph: rxSeed.graph,
      vars: { name: "Karthik", shop: "Arumugam Pharmacy", shopOpen: true, hasOpenOrder: false, customerTags: [] },
      inputs: [
        { kind: "text", text: "வணக்கம்" },
        { kind: "button", text: "Send Prescription", buttonPayload: `${FLOW_BTN_PREFIX}flow_rx:welcome_menu:opt1` },
        { kind: "text", text: "Need fever tablet" },
        { kind: "media", text: "[Photo]", media: { id: "m1", type: "image", mimeType: "image/jpeg" } },
        { kind: "media", text: "[PDF]", media: { id: "m2", type: "document", mimeType: "application/pdf" } },
        { kind: "button", text: "Done, Submit", buttonPayload: `${COLLECT_DONE_PREFIX}flow_rx:collect_doc` },
      ],
    });

    assert.equal(sim[0].outbound[0]?.kind, "interactive_buttons");
    assert.equal(sim[1].waitingAtNodeId, "collect_doc");
    // Turn 3 invalid text retries cleanly without dropping collect_doc wait state
    assert.equal(sim[2].waitingAtNodeId, "collect_doc");
    // Turn 4 & 5 capture both pages cleanly
    assert.equal(sim[3].waitingAtNodeId, "collect_doc");
    assert.equal(sim[4].waitingAtNodeId, "collect_doc");
    // Turn 6 Done, Submit acknowledges 2 files & runs handoff, ending active session cleanly
    assert.equal(sim[5].waitingAtNodeId, null);
    assert.ok(sim[5].outbound.some((a) => a.kind === "text" && a.text.includes("2")));
    assert.ok(sim[5].outbound.some((a) => a.kind === "handoff"));

    // Verify duplicate & stale timestamp rejection directly via stepFlowGraph
    const first = stepFlowGraph({
      flow: { id: "flow_rx", version: 1, name: "Rx", graph: rxSeed.graph },
      activeSession: null,
      inbound: { providerMessageId: "wamid.1", providerTimestamp: 2000, kind: "text", text: "hi" },
      vars: { name: "K", shop: "Shop", shopOpen: true, hasOpenOrder: false, customerTags: [] },
    });
    const dup = stepFlowGraph({
      flow: { id: "flow_rx", version: 1, name: "Rx", graph: rxSeed.graph },
      activeSession: first.nextSession,
      inbound: { providerMessageId: "wamid.1", providerTimestamp: 2001, kind: "text", text: "hi" },
      vars: { name: "K", shop: "Shop", shopOpen: true, hasOpenOrder: false, customerTags: [] },
    });
    assert.equal(dup.status, "duplicate");

    const stale = stepFlowGraph({
      flow: { id: "flow_rx", version: 1, name: "Rx", graph: rxSeed.graph },
      activeSession: first.nextSession,
      inbound: { providerMessageId: "wamid.old", providerTimestamp: 1990, kind: "text", text: "old msg" },
      vars: { name: "K", shop: "Shop", shopOpen: true, hasOpenOrder: false, customerTags: [] },
    });
    assert.equal(stale.status, "stale_ignored");
    assert.equal(PRESCRIPTION_COLLECTION_POLICY.maxFiles, 5);
  });

  await t.test("5. Optimistic publish conflict, frozen active session snapshot, composite FK & locking", async () => {
    const custA = await db.customer.create({
      data: { clientId: clientAId, phone: `9198000${ts.toString().slice(-5)}`, name: "Patient Ravi" },
    });
    const rxGraphV1 = structuredClone(STARTER_BLUEPRINTS.pharmacy[0].graph);
    const flowA = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Pharmacy Rx",
        triggerType: "GREETING",
        keywords: ["rx"],
        matchMode: "contains",
        status: "DRAFT",
        priority: 10,
        version: 1,
        draftGraph: rxGraphV1 as unknown as Prisma.InputJsonValue,
      },
    });

    // Reject publishing if tenant references foreign assetBId
    const crossAssetFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Bad Foreign Asset",
        triggerType: "KEYWORD",
        keywords: ["badpdf"],
        matchMode: "contains",
        status: "DRAFT",
        version: 1,
        draftGraph: {
          schemaVersion: 1,
          startNodeId: "s",
          nodes: [
            { id: "s", type: "send_message", label: "S", text: "Hi", mediaAssetId: assetBId, mediaKind: "document" },
            { id: "h", type: "handoff", label: "H", replyText: "Staff" },
          ],
          edges: [{ id: "e1", sourceNodeId: "s", sourceHandle: "next", targetNodeId: "h" }],
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const foreignPub = await publishBotFlow({ flowId: crossAssetFlow.id, clientId: clientAId, expectedVersion: 1, publishedById: userManagerId });
    assert.equal(foreignPub.ok, false);

    // Valid publish v1 -> v2
    const pub1 = await publishBotFlow({ flowId: flowA.id, clientId: clientAId, expectedVersion: 1, publishedById: userManagerId });
    assert.equal(pub1.ok, true);
    if (pub1.ok) assert.equal(pub1.version, 2);

    // Stale expectedVersion: 1 must fail!
    const stalePub = await publishBotFlow({ flowId: flowA.id, clientId: clientAId, expectedVersion: 1, publishedById: userManagerId });
    assert.equal(stalePub.ok, false);

    // Verify PostgreSQL composite FK rejects assigning Tenant B's flow to Tenant A's customer
    const flowB = await db.botFlow.create({
      data: {
        clientId: clientBId,
        name: "Tenant B Only",
        triggerType: "GREETING",
        status: "DRAFT",
        draftGraph: rxGraphV1 as unknown as Prisma.InputJsonValue,
      },
    });
    await assert.rejects(
      db.conversation.create({
        data: { clientId: clientAId, customerId: custA.id, activeFlowId: flowB.id },
      }),
    );

    // Simulate inbound message entering welcome -> editing draft + republishing does NOT mutate active session
    await runBotEngine(
      { id: custA.id, clientId: clientAId, phone: custA.phone, name: custA.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_s1_${ts}`, providerTimestamp: 5000, kind: "text", text: "Hi" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(5000_000) },
    );

    // Edit draftGraph & republish to v3 AFTER customer entered session
    const modifiedGraph = structuredClone(rxGraphV1);
    if (modifiedGraph.nodes[0].type === "interactive_buttons") {
      modifiedGraph.nodes[0].body = "CHANGED V3 MENU SHOULD NOT AFFECT ACTIVE V2 SESSION";
    }
    await db.botFlow.update({ where: { id: flowA.id }, data: { draftGraph: modifiedGraph as unknown as Prisma.InputJsonValue } });
    const pub2 = await publishBotFlow({ flowId: flowA.id, clientId: clientAId, expectedVersion: 2, publishedById: userManagerId });
    assert.equal(pub2.ok, true);

    const convBeforeNext = await db.conversation.findUnique({ where: { customerId: custA.id } });
    assert.ok(convBeforeNext);
    const snap = convBeforeNext.flowState as { publishedVersion?: number; graphSnapshot?: BotGraphV1 };
    assert.equal(snap.publishedVersion, 2);
    assert.notEqual(
      snap.graphSnapshot?.nodes[0].type === "interactive_buttons" ? snap.graphSnapshot.nodes[0].body : "",
      "CHANGED V3 MENU SHOULD NOT AFFECT ACTIVE V2 SESSION",
    );

    // Concurrent webhook race on same customer (1 valid choice + 2 simultaneous duplicate button events)
    await Promise.all([
      runBotEngine(
        { id: custA.id, clientId: clientAId, phone: custA.phone, name: custA.name, optedOut: false, tags: [] },
        {
          providerMessageId: `wamid_btn_${ts}_1`,
          providerTimestamp: 5010,
          kind: "button",
          text: "Send Prescription",
          buttonPayload: `${FLOW_BTN_PREFIX}${flowA.id}:welcome_menu:opt1`,
        },
        { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(5010_000) },
      ),
      runBotEngine(
        { id: custA.id, clientId: clientAId, phone: custA.phone, name: custA.name, optedOut: false, tags: [] },
        {
          providerMessageId: `wamid_btn_${ts}_1`,
          providerTimestamp: 5010,
          kind: "button",
          text: "Send Prescription",
          buttonPayload: `${FLOW_BTN_PREFIX}${flowA.id}:welcome_menu:opt1`,
        },
        { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(5010_000) },
      ),
    ]);

    const afterRace = await db.conversation.findUnique({ where: { customerId: custA.id } });
    assert.equal(afterRace?.activeNodeId, "collect_doc");
  });

  await t.test("6. Knowledge deterministic matching, tenant isolation & strict LLM safety screen", async () => {
    assert.equal(isSafeForPublicFaqLlm("Do you deliver on Sundays?"), true);
    assert.equal(isSafeForPublicFaqLlm("What tablet dosage mg should I take for fever?"), false);
    assert.equal(isSafeForPublicFaqLlm("Tell me MRP price of paracetamol"), false);
    assert.equal(isSafeForPublicFaqLlm("Here is my OTP 998877 and PAN"), false);

    await db.botKnowledgeItem.create({
      data: {
        clientId: clientAId,
        question: "Do you deliver late night?",
        keywords: ["night delivery", "late night"],
        answer: "We deliver until 10 PM daily within Madurai.",
        mediaAssetId: assetAId,
        locale: "EN",
        enabled: true,
      },
    });

    const hitA = await resolveTenantKnowledge({
      clientId: clientAId,
      customerText: "Do you have night delivery?",
      automationLocale: "AUTO",
      tenantLlmEnabled: false,
    });
    assert.ok(hitA);
    assert.equal(hitA.mediaAssetId, assetAId);
    assert.equal(hitA.source, "deterministic-faq");

    const hitB = await resolveTenantKnowledge({
      clientId: clientBId,
      customerText: "Do you have night delivery?",
      automationLocale: "AUTO",
      tenantLlmEnabled: false,
    });
    assert.equal(hitB, null);
  });

  await t.test("7. Server Actions CRUD, Manager vs Admin LLM gate & safe FK-free deletion", async () => {
    const token = await createSession(userManagerId);
    setTestSessionToken(token);

    // Non-admin manager cannot enable tenantLlmEnabled
    const deniedLlm = await updateWorkspaceBotSettingsAction({ tenantLlmEnabled: true });
    assert.equal(deniedLlm.ok, false);

    // Manager can switch rollout mode cleanly
    const shadowOk = await updateWorkspaceBotSettingsAction({ automationMode: "shadow" });
    assert.equal(shadowOk.ok, true);

    const created = await createBotFlowFromBlueprintAction("retail-welcome-catalogue");
    assert.equal(created.ok, true);
    assert.ok(created.flowId);

    const createdRow = await db.botFlow.findUnique({ where: { id: created.flowId } });
    assert.equal(createdRow?.status, "DRAFT");
    assert.equal(createdRow?.publishedGraph, null);

    const saved = await saveBotFlowDraftAction({
      flowId: created.flowId!,
      name: "Retail Welcome Custom",
      triggerType: "GREETING",
      keywords: ["hi", "hello"],
      matchMode: "contains",
      priority: 50,
      draftGraph: createdRow!.draftGraph as unknown as BotGraphV1,
    });
    assert.equal(saved.ok, true);

    const pub = await publishBotFlowAction({ flowId: created.flowId!, expectedVersion: 1 });
    assert.equal(pub.ok, true);

    // Deleting active flow must cleanly detach active Conversation FK refs first
    const cust2 = await db.customer.create({
      data: { clientId: clientAId, phone: `9197000${ts.toString().slice(-5)}`, name: "Detach Check" },
    });
    await db.conversation.create({
      data: { clientId: clientAId, customerId: cust2.id, activeFlowId: created.flowId, activeNodeId: "welcome_menu" },
    });

    // Simulator action & starter FAQ seed (draft disabled) work cleanly
    const simRes = await simulateBotFlowAction({
      flowId: created.flowId,
      draftGraph: createdRow!.draftGraph as unknown as BotGraphV1,
      inputs: [{ kind: "text", text: "Hi" }],
    });
    assert.equal(simRes.ok, true);
    assert.ok((simRes.turns?.length ?? 0) === 1);

    const faqSeedRes = await loadStarterKnowledgeAction("pharmacy");
    assert.equal(faqSeedRes.ok, true);
    const savedFaq = await saveKnowledgeItemAction({
      question: "Custom FAQ Test",
      keywords: ["customtest"],
      answer: "Custom answer verified.",
      mediaAssetId: assetAId,
      locale: "EN",
      enabled: true,
    });
    assert.equal(savedFaq.ok, true);

    // Cross-tenant media attachment MUST be blocked in saveKnowledgeItemAction
    const badFaq = await saveKnowledgeItemAction({
      question: "Cross tenant asset",
      keywords: ["crosstest"],
      answer: "Blocked",
      mediaAssetId: assetBId,
      enabled: true,
    });
    assert.equal(badFaq.ok, false);

    const delRes = await deleteBotFlowAction(created.flowId!);
    assert.equal(delRes.ok, true);

    const convAfter = await db.conversation.findUnique({ where: { customerId: cust2.id } });
    assert.equal(convAfter?.activeFlowId, null);
    assert.equal(convAfter?.activeNodeId, null);
  });

  await t.test("8. deleteClient cleanly deletes client even with active BotFlow & Conversation FK links", async () => {
    const tempCliId = `cli_del_fk_${ts}`;
    await db.client.create({ data: { id: tempCliId, name: "Temp FK Delete Co", planRequired: false } });
    const tempCust = await db.customer.create({ data: { clientId: tempCliId, phone: `9196000${ts.toString().slice(-5)}`, name: "C" } });
    const tempFlow = await db.botFlow.create({
      data: {
        clientId: tempCliId,
        name: "F",
        triggerType: "GREETING",
        status: "PUBLISHED",
        draftGraph: STARTER_BLUEPRINTS.other[0].graph as unknown as Prisma.InputJsonValue,
        publishedGraph: STARTER_BLUEPRINTS.other[0].graph as unknown as Prisma.InputJsonValue,
      },
    });
    await db.conversation.create({
      data: { clientId: tempCliId, customerId: tempCust.id, activeFlowId: tempFlow.id, activeNodeId: "welcome_menu" },
    });

    setTestSessionToken(await createSession(adminUserId));
    const delClientRes = await deleteClient(tempCliId, "Temp FK Delete Co");
    assert.equal(delClientRes.ok, true, delClientRes.message);
  });

  await t.test("9. Shadow mode dry-runs without mutating session, and Engine suppresses emoji reactions cleanly", async () => {
    const custS = await db.customer.create({
      data: { clientId: clientAId, phone: `9195000${ts.toString().slice(-5)}`, name: "Shadow & Reaction Check" },
    });
    const flow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Shadow Flow",
        triggerType: "GREETING",
        keywords: ["hi"],
        matchMode: "contains",
        status: "PUBLISHED",
        priority: 1,
        version: 1,
        draftGraph: STARTER_BLUEPRINTS.retail[0].graph as unknown as Prisma.InputJsonValue,
        publishedGraph: STARTER_BLUEPRINTS.retail[0].graph as unknown as Prisma.InputJsonValue,
      },
    });

    // Switch workspace to shadow mode temporarily
    await db.client.update({ where: { id: clientAId }, data: { automationMode: "shadow" } });
    const shadowHandled = await runBotEngine(
      { id: custS.id, clientId: clientAId, phone: custS.phone, name: custS.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_sh_${ts}`, providerTimestamp: 6000, kind: "text", text: "Hi" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(6000_000) },
    );
    assert.equal(shadowHandled, false);
    const convShadow = await db.conversation.findUnique({ where: { customerId: custS.id } });
    assert.equal(convShadow, null);
    const decShadow = await db.engineDecision.findUnique({ where: { inboundId: `wamid_sh_${ts}` } });
    assert.equal(decShadow?.action, "flow_shadow_match");
    assert.equal(decShadow?.executed, false);

    // Switch back to engine mode and send an emoji reaction -> must return true (suppressed!)
    await db.client.update({ where: { id: clientAId }, data: { automationMode: "engine" } });
    const reactionHandled = await runBotEngine(
      { id: custS.id, clientId: clientAId, phone: custS.phone, name: custS.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_rx_${ts}`, providerTimestamp: 6010, kind: "media", rawType: "reaction", text: "Reacted 👍🏻" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(6010_000) },
    );
    assert.equal(reactionHandled, true);
    const decReaction = await db.engineDecision.findUnique({ where: { inboundId: `wamid_rx_${ts}` } });
    assert.equal(decReaction?.action, "non_conversational_suppressed");
    assert.equal(decReaction?.executed, false);

    await db.botFlow.delete({ where: { id: flow.id } }).catch(() => {});
  });

  await t.test("10. V2-A1 CRM capture allowlist, typed validation, atomic Customer.extra merge & Customer.phone immutability", async () => {
    const badPin = validateCapturedFieldValue("PINCODE", "123");
    assert.equal(badPin.ok, false);
    const okPin = validateCapturedFieldValue("PINCODE", " 600 040 ");
    assert.equal(okPin.ok, true);
    if (okPin.ok) assert.equal(okPin.normalized, "600040");

    const okEmail = validateCapturedFieldValue("EMAIL", " Boss@Thenan.IN ");
    assert.equal(okEmail.ok, true);
    if (okEmail.ok) assert.equal(okEmail.normalized, "boss@thenan.in");

    const okPhone = validateCapturedFieldValue("PHONE", "9876543210");
    assert.equal(okPhone.ok, true);
    if (okPhone.ok) assert.equal(okPhone.normalized, "919876543210");

    const okDate = validateCapturedFieldValue("DATE", "16/12/2026");
    assert.equal(okDate.ok, true);
    if (okDate.ok) assert.equal(okDate.normalized, "2026-12-16");

    // Arbitrary or protected saveField (like "phone" or "optedOut") MUST fail allowlist validation
    const protectedGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "c1",
      nodes: [
        { id: "c1", type: "collect_input", label: "Steal", promptText: "Num?", inputKind: "text", saveField: "phone" },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Done" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "c1", sourceHandle: "success", targetNodeId: "h1" },
        { id: "e2", sourceNodeId: "c1", sourceHandle: "cancel", targetNodeId: "h1" },
      ],
    };
    const badSave = validateBotGraph(protectedGraph, {
      requirePublished: true,
      allowedSaveFields: new Set(["delivery_pincode", "contact_phone_pending"]),
    });
    assert.equal(badSave.ok, false);

    // Pure atomic merge keeps Customer.extra unrelated keys & honors REQUIRE_CONFIRMATION pending conflict
    const merged1 = mergeCustomerExtraAutomation({
      currentExtra: { gstin: "33ABC123" },
      captures: [
        {
          key: "delivery_pincode",
          label: "Delivery Pincode",
          type: "PINCODE",
          value: "600040",
          overwritePolicy: "REQUIRE_CONFIRMATION",
          nodeId: "c1",
        },
        {
          key: "contact_phone_pending",
          label: "Alternate Phone",
          type: "PHONE",
          value: "919988776655",
          overwritePolicy: "ALWAYS_REPLACE",
          nodeId: "c2",
        },
      ],
      tenantCustomFields: [],
      flowId: "f1",
      flowVersion: 1,
    });
    assert.equal(merged1.gstin, "33ABC123");
    const auto1 = merged1.automation as Record<string, { value?: string; pendingValue?: string }>;
    assert.equal(auto1.delivery_pincode.value, "600040");
    assert.equal(auto1.contact_phone_pending.value, "919988776655");

    const merged2 = mergeCustomerExtraAutomation({
      currentExtra: merged1,
      captures: [
        {
          key: "delivery_pincode",
          label: "Delivery Pincode",
          type: "PINCODE",
          value: "625001",
          overwritePolicy: "REQUIRE_CONFIRMATION",
          nodeId: "c1",
        },
      ],
      tenantCustomFields: [],
      flowId: "f1",
      flowVersion: 1,
    });
    const auto2 = merged2.automation as Record<string, { value?: string; pendingValue?: string }>;
    assert.equal(auto2.delivery_pincode.value, "600040");
    assert.equal(auto2.delivery_pincode.pendingValue, "625001");

    // Live DB flow collection preserves Customer.phone and merges into Customer.extra.automation under lock
    const originalPhone = `9198761${ts.toString().slice(-5)}`;
    const custCrm = await db.customer.create({
      data: {
        clientId: clientAId,
        phone: originalPhone,
        name: "CRM Capture Customer",
        extra: { gstin: "33KEEP999" } as unknown as Prisma.InputJsonValue,
      },
    });
    const crmFlowGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ask_phone",
      nodes: [
        {
          id: "ask_phone",
          type: "collect_input",
          label: "Ask Alt Phone",
          promptText: "Send alternate phone:",
          inputKind: "text",
          inputType: "PHONE",
          overwritePolicy: "REQUIRE_CONFIRMATION",
          saveField: "contact_phone_pending",
          maxInvalidRetries: 1,
        },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Recorded for {shop}!" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "ask_phone", sourceHandle: "success", targetNodeId: "h1" },
        { id: "e2", sourceNodeId: "ask_phone", sourceHandle: "cancel", targetNodeId: "h1" },
      ],
    };
    const crmFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "CRM Alt Phone",
        triggerType: "KEYWORD",
        keywords: ["altphone"],
        matchMode: "contains",
        status: "PUBLISHED",
        priority: 1,
        version: 1,
        draftGraph: crmFlowGraph as unknown as Prisma.InputJsonValue,
        publishedGraph: crmFlowGraph as unknown as Prisma.InputJsonValue,
      },
    });

    await runBotEngine(
      { id: custCrm.id, clientId: clientAId, phone: custCrm.phone, name: custCrm.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_crm_1_${ts}`, providerTimestamp: 7000, kind: "text", text: "altphone" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7000_000) },
    );
    await runBotEngine(
      { id: custCrm.id, clientId: clientAId, phone: custCrm.phone, name: custCrm.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_crm_2_${ts}`, providerTimestamp: 7010, kind: "text", text: "9944332211" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7010_000) },
    );

    const custAfter = await db.customer.findUniqueOrThrow({ where: { id: custCrm.id } });
    assert.equal(custAfter.phone, originalPhone, "Verified Customer.phone MUST remain immutable");
    const extraAfter = custAfter.extra as Record<string, unknown>;
    assert.equal(extraAfter.gstin, "33KEEP999");
    const altAuto = (extraAfter.automation as Record<string, { value?: string }>)?.contact_phone_pending;
    assert.equal(altAuto?.value, "919944332211");

    await db.botFlow.delete({ where: { id: crmFlow.id } }).catch(() => {});
  });

  await t.test("11. V2-A1 Handoff context persistence & guarded Resume Bot RBAC", async () => {
    const custH = await db.customer.create({
      data: { clientId: clientAId, phone: `9198762${ts.toString().slice(-5)}`, name: "Handoff Context Check" },
    });
    const handoffGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "h_only",
      nodes: [{ id: "h_only", type: "handoff", label: "Staff", replyText: "Handing over {name}", pauseMinutes: 60 }],
      edges: [],
    };
    const hf = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Instant Handoff Flow",
        triggerType: "KEYWORD",
        keywords: ["supportdesk"],
        matchMode: "contains",
        status: "PUBLISHED",
        priority: 1,
        version: 1,
        draftGraph: handoffGraph as unknown as Prisma.InputJsonValue,
        publishedGraph: handoffGraph as unknown as Prisma.InputJsonValue,
      },
    });

    await runBotEngine(
      { id: custH.id, clientId: clientAId, phone: custH.phone, name: custH.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_hf_${ts}`, providerTimestamp: 7100, kind: "text", text: "supportdesk" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7100_000) },
    );

    const conv = await db.conversation.findUnique({ where: { customerId: custH.id } });
    assert.equal(conv?.activeNodeId, null);
    assert.ok(conv?.pausedUntil && conv.pausedUntil.getTime() > 7100_000);
    const hCtx = extractHandoffContext(conv?.flowState);
    assert.ok(hCtx);
    assert.equal(hCtx?.flowId, hf.id);
    assert.equal(hCtx?.resumable, true);

    // VIEWER role cannot resume bot
    setTestSessionToken(await createSession(userViewerId));
    const viewerDenied = await resumeBotFromHandoffAction(custH.id);
    assert.equal(viewerDenied.ok, false);

    // Opted-out customer cannot be resumed even by MANAGER
    await db.customer.update({ where: { id: custH.id }, data: { optedOut: true } });
    setTestSessionToken(await createSession(userManagerId));
    const optOutDenied = await resumeBotFromHandoffAction(custH.id);
    assert.equal(optOutDenied.ok, false);

    // Restored customer resumed cleanly by MANAGER without sending outbound messages
    await db.customer.update({ where: { id: custH.id }, data: { optedOut: false } });
    const resumedOk = await resumeBotFromHandoffAction(custH.id);
    assert.equal(resumedOk.ok, true);
    const convResumed = await db.conversation.findUnique({ where: { customerId: custH.id } });
    assert.equal(convResumed?.pausedUntil, null);
    assert.equal(extractHandoffContext(convResumed?.flowState)?.resumable, false);

    await db.botFlow.delete({ where: { id: hf.id } }).catch(() => {});
  });

  await t.test("12. V2-A2 CTWA_AD trigger separation & strict cta_url validator", async () => {
    const allow = ["thabaal.in", "shop.thenan.in"];
    assert.equal(validateAutomationCtaUrl("http://thabaal.in/pay", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://user:pass@thabaal.in", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://thabaal.in:8443/x", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://127.0.0.1/admin", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://localhost/login", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://evil-domain.com/phish", allow).ok, false);
    assert.equal(validateAutomationCtaUrl("https://shop.thenan.in/oils?ref=ad", allow).ok, true);

    const ctwaGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "cta1",
      nodes: [
        {
          id: "cta1",
          type: "cta_url",
          label: "Ad Landing",
          body: "View our Cold-Pressed Oils menu:",
          buttonText: "Browse Menu",
          url: "https://thabaal.in",
        },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Team notified" },
      ],
      edges: [{ id: "e1", sourceNodeId: "cta1", sourceHandle: "next", targetNodeId: "h1" }],
    };

    // Simulator checks outbound cta_url output shape cleanly
    const sim = simulateFlowSequence({
      flowId: "sim_ctwa",
      flowName: "Ad Flow",
      graph: ctwaGraph,
      vars: { name: "Arjun", shop: "Thenan", shopOpen: true, hasOpenOrder: false, customerTags: [] },
      inputs: [{ kind: "text", text: "Interested in this ad" }],
    });
    assert.equal(sim[0]?.outbound[0]?.kind, "cta_url");

    const custAd = await db.customer.create({
      data: { clientId: clientAId, phone: `9198763${ts.toString().slice(-5)}`, name: "CTWA Ad Lead" },
    });
    const adFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Meta Ad Welcome",
        triggerType: "CTWA_AD",
        keywords: [],
        matchMode: "contains",
        status: "PUBLISHED",
        priority: 1,
        version: 1,
        draftGraph: ctwaGraph as unknown as Prisma.InputJsonValue,
        publishedGraph: ctwaGraph as unknown as Prisma.InputJsonValue,
      },
    });

    // Organic post referral (not ad + ctwa_clid) MUST NOT trigger CTWA_AD
    const nonAdHandled = await runBotEngine(
      { id: custAd.id, clientId: clientAId, phone: custAd.phone, name: custAd.name, optedOut: false, tags: [] },
      {
        providerMessageId: `wamid_noad_${ts}`,
        providerTimestamp: 7200,
        kind: "text",
        text: "Interested in this post",
        referral: { source_type: "post", source_id: "p1", headline: "Post", ctwa_clid: null },
      },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7200_000) },
    );
    assert.equal(nonAdHandled, false);

    // Genuine Meta ad referral with ctwa_clid triggers CTWA_AD
    const adHandled = await runBotEngine(
      { id: custAd.id, clientId: clientAId, phone: custAd.phone, name: custAd.name, optedOut: false, tags: [] },
      {
        providerMessageId: `wamid_ad_${ts}`,
        providerTimestamp: 7210,
        kind: "text",
        text: "Tell me more",
        referral: { source_type: "ad", source_id: "ad_42", headline: "Wood Pressed Oil", ctwa_clid: "clid_ok_123" },
      },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7210_000) },
    );
    assert.equal(adHandled, true);

    await db.botFlow.delete({ where: { id: adFlow.id } }).catch(() => {});
  });

  await t.test("13. V2-A3 push_sheet formula-injection escaping & SheetLog idempotency deduplication", async () => {
    assert.equal(escapeSheetCell("=CMD()"), "'=CMD()");
    assert.equal(escapeSheetCell("+1+1"), "'+1+1");
    assert.equal(escapeSheetCell("-2+3"), "'-2+3");
    assert.equal(escapeSheetCell("@SUM(A1)"), "'@SUM(A1)");
    assert.equal(escapeSheetCell("Safe value"), "Safe value");

    const custS = await db.customer.create({
      data: { clientId: clientAId, phone: `9198764${ts.toString().slice(-5)}`, name: "=MALICE" },
    });
    const idemKey = `sheet_idem_${ts}`;
    const first = await pushAutomationLeadToSheet({
      clientId: clientAId,
      customerId: custS.id,
      phone: custS.phone,
      name: custS.name,
      idempotencyKey: idemKey,
      mappedValues: { Query: "=HYPERLINK(\"http://evil\")" },
    });
    assert.equal(first.dispatched, true);

    const dup = await pushAutomationLeadToSheet({
      clientId: clientAId,
      customerId: custS.id,
      phone: custS.phone,
      name: custS.name,
      idempotencyKey: idemKey,
      mappedValues: { Query: "=HYPERLINK(\"http://evil\")" },
    });
    assert.equal(dup.dispatched, false);
    assert.equal(dup.skippedReason, "duplicate_idempotency_key");

    const rows = await db.engineDecision.findMany({ where: { clientId: clientAId, inboundId: `sheet:${clientAId}:${idemKey}` } });
    assert.equal(rows.length, 1);
    assert.ok(rows[0]?.detail?.includes("'=HYPERLINK"), "Stored sheet push decision must stay formula-escaped");
  });

  await t.test("14. V2-A4/A5 Quick Setup Wizard draft output, unmatched FAQ scrubber & Admin-only tenant clone sanitization", async () => {
    setTestSessionToken(await createSession(userManagerId));
    const wizRes = await applyQuickSetupWizardAction({
      welcomeText: "Welcome to our test shop!",
      includeCatalogue: true,
      includeHoursInfo: true,
      askPincodeOrCity: "pincode",
      collectMediaOrDoc: false,
      handoffText: "Team will help shortly",
    });
    assert.equal(wizRes.ok, true);
    assert.ok(wizRes.flowId);
    const wizRow = await db.botFlow.findUniqueOrThrow({ where: { id: wizRes.flowId } });
    assert.equal(wizRow.status, "DRAFT");
    const wizCheck = validateBotGraph(wizRow.draftGraph, {
      requirePublished: true,
      allowedSaveFields: new Set(["delivery_pincode", "customer_city"]),
    });
    assert.equal(wizCheck.ok, true, `Quick setup graph failed: ${wizCheck.errors.join("; ")}`);

    // Non-admin manager CANNOT clone cross-tenant
    const mgrCloneDenied = await cloneBotFlowToTenantAction({ sourceFlowId: wizRow.id, targetClientId: clientBId });
    assert.equal(mgrCloneDenied.ok, false);

    // Rich flow with media + push_sheet + custom CTA cloned by ADMIN must strip all private fields
    const richGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "m1",
      nodes: [
        { id: "m1", type: "send_message", label: "Brochure", text: "Brochure", mediaAssetId: assetAId, mediaKind: "document", mediaFilename: "brochure.pdf" },
        { id: "c1", type: "cta_url", label: "Link", body: "Visit", buttonText: "Go", url: "https://shop.example.org/p" },
        { id: "a1", type: "action", label: "Push", actionKind: "push_sheet", sheetMappings: [{ column: "Note", sourceField: "lastInput" }] },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Done" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "m1", sourceHandle: "next", targetNodeId: "c1" },
        { id: "e2", sourceNodeId: "c1", sourceHandle: "next", targetNodeId: "a1" },
        { id: "e3", sourceNodeId: "a1", sourceHandle: "next", targetNodeId: "h1" },
      ],
    };
    const richFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Rich Flow For Clone",
        triggerType: "KEYWORD",
        keywords: ["cloneme"],
        status: "DRAFT",
        draftGraph: richGraph as unknown as Prisma.InputJsonValue,
      },
    });

    setTestSessionToken(await createSession(adminUserId));
    const clonedRes = await cloneBotFlowToTenantAction({ sourceFlowId: richFlow.id, targetClientId: clientBId });
    assert.equal(clonedRes.ok, true);
    const clonedRow = await db.botFlow.findUniqueOrThrow({ where: { id: clonedRes.flowId } });
    assert.equal(clonedRow.clientId, clientBId);
    assert.equal(clonedRow.status, "DRAFT");
    const cg = clonedRow.draftGraph as unknown as BotGraphV1;
    const cm = cg.nodes.find((n) => n.id === "m1");
    const cc = cg.nodes.find((n) => n.id === "c1");
    const ca = cg.nodes.find((n) => n.id === "a1");
    assert.equal(cm?.type === "send_message" ? cm.mediaAssetId : "err", null);
    assert.equal(cc?.type === "cta_url" ? cc.url : "err", "https://thabaal.in");
    assert.equal(ca?.type === "action" ? ca.actionKind : "err", "tag");

    // Unmatched safe question logged vs sensitive OTP/dosage scrubbed
    const custU = await db.customer.create({
      data: { clientId: clientAId, phone: `9198765${ts.toString().slice(-5)}`, name: "Unmatched Check" },
    });
    await runBotEngine(
      { id: custU.id, clientId: clientAId, phone: custU.phone, name: custU.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_unm_safe_${ts}`, providerTimestamp: 7300, kind: "text", text: "What are your Sunday parking hours?" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7300_000) },
    );
    await runBotEngine(
      { id: custU.id, clientId: clientAId, phone: custU.phone, name: custU.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_unm_pii_${ts}`, providerTimestamp: 7310, kind: "text", text: "My OTP is 884422 please confirm dosage" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(7310_000) },
    );
    const decSafe = await db.engineDecision.findUnique({ where: { inboundId: `wamid_unm_safe_${ts}` } });
    const decPii = await db.engineDecision.findUnique({ where: { inboundId: `wamid_unm_pii_${ts}` } });
    assert.equal(decSafe?.action, "unmatched_question");
    assert.equal(decSafe?.detail, "what are your sunday parking hours");
    assert.equal(decPii, null, "OTP/dosage message MUST NOT be logged into unmatched_question");
  });

  await t.test("15. V3-0 Execution Foundation: immutable BotFlowVersion, non-destructive rollback, idempotent BotNodeMetric & kill switch", async () => {
    setTestSessionToken(await createSession(userManagerId));
    const resCreate = await createBotFlowFromBlueprintAction("retail-welcome-catalogue");
    assert.equal(resCreate.ok, true);
    const fId = resCreate.flowId!;

    const pubV2 = await publishBotFlowAction({ flowId: fId, expectedVersion: 1 });
    assert.equal(pubV2.ok, true);
    assert.equal(pubV2.version, 2);

    const ver2 = await db.botFlowVersion.findUnique({ where: { flowId_version: { flowId: fId, version: 2 } } });
    assert.ok(ver2);
    assert.ok(ver2.graphHash.length === 64);

    // Edit draft & publish v3
    const row2 = await db.botFlow.findUniqueOrThrow({ where: { id: fId } });
    const v3Graph = structuredClone(row2.draftGraph as unknown as BotGraphV1);
    const handoffNode = v3Graph.nodes.find((n) => n.type === "handoff");
    if (handoffNode && handoffNode.type === "handoff") handoffNode.replyText = "V3 updated handoff text";
    const saveV3 = await saveBotFlowDraftAction({
      flowId: fId,
      name: row2.name,
      triggerType: "KEYWORD",
      keywords: ["v3metriccheck"],
      matchMode: "contains",
      priority: 1,
      draftGraph: v3Graph,
    });
    assert.equal(saveV3.ok, true);

    const pubV3 = await publishBotFlowAction({ flowId: fId, expectedVersion: 2 });
    assert.equal(pubV3.ok, true);
    assert.equal(pubV3.version, 3);

    // Rollback to v2 -> MUST create v4 cleanly without mutating historical v2 or v3 rows
    const rbRes = await rollbackBotFlowVersionAction({ flowId: fId, targetVersion: 2 });
    assert.equal(rbRes.ok, true);
    assert.equal(rbRes.version, 4);

    const allVersions = await db.botFlowVersion.findMany({ where: { flowId: fId }, orderBy: { version: "asc" } });
    assert.deepEqual(allVersions.map((v) => v.version), [2, 3, 4]);
    const v2Again = allVersions.find((v) => v.version === 2)!;
    const v4Snap = allVersions.find((v) => v.version === 4)!;
    assert.equal(v2Again.graphHash, v4Snap.graphHash, "Restored v4 hash must match historical v2 snapshot");

    // Telemetry + Kill switch verification
    const custM = await db.customer.create({
      data: { clientId: clientAId, phone: `9198771${ts.toString().slice(-5)}`, name: "Telemetry Check" },
    });
    const handledLive = await runBotEngine(
      { id: custM.id, clientId: clientAId, phone: custM.phone, name: custM.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_v3m_${ts}`, providerTimestamp: 8000, kind: "text", text: "v3metriccheck" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(8000_000) },
    );
    assert.equal(handledLive, true);

    const metrics = await db.botNodeMetric.findMany({ where: { clientId: clientAId, flowId: fId, flowVersion: 4 } });
    assert.ok(metrics.length >= 1, "Expected append-only BotNodeMetric rows on v4");

    // Global kill switch halts execution cleanly
    try {
      process.env.BOT_ENGINE_GLOBAL_DISABLED = "1";
      const blockedByKillSwitch = await runBotEngine(
        { id: custM.id, clientId: clientAId, phone: custM.phone, name: custM.name, optedOut: false, tags: [] },
        { providerMessageId: `wamid_kill_${ts}`, providerTimestamp: 8010, kind: "text", text: "v3metriccheck" },
        { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(8010_000) },
      );
      assert.equal(blockedByKillSwitch, false);
    } finally {
      delete process.env.BOT_ENGINE_GLOBAL_DISABLED;
    }

    await deleteBotFlowAction(fId);
  });

  await t.test("16. V3-A Global Identity, BCP 47 ta-IN vs ta-Latn-IN, Translation Overlay Fallback & International Fields", () => {
    assert.equal(isValidBcp47Tag("ta-IN"), true);
    assert.equal(isValidBcp47Tag("ta-Latn-IN"), true);
    assert.equal(isValidBcp47Tag("TANGLISH"), false);

    // Romanized Tamil stays ta-Latn-IN (never misclassified as English); uncertain plain Latin returns null
    assert.equal(detectHighConfidenceLocale("Vanakkam, enakku order venum"), "ta-Latn-IN");
    assert.equal(detectHighConfidenceLocale("வணக்கம்"), "ta-IN");
    assert.equal(detectHighConfidenceLocale("ok"), null);

    // 5-tier locale precedence
    assert.equal(
      resolveConversationLocale({
        explicitSessionLocale: "es-ES",
        customerPreferredLocale: "ta-IN",
        inboundText: "வணக்கம்",
        tenantDefaultLocale: "en-IN",
      }),
      "es-ES",
    );
    assert.equal(
      resolveConversationLocale({
        customerPreferredLocale: "ta-IN",
        inboundText: "price",
        tenantDefaultLocale: "en-US",
      }),
      "ta-IN",
    );

    // Translation overlays keep payload button IDs invariant & reject >20 char localized button titles
    const locGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "m1",
      nodes: [
        {
          id: "m1",
          type: "interactive_buttons",
          label: "Menu",
          body: "Welcome {name}!",
          buttons: [
            { id: "opt1", title: "Buy Now" },
            { id: "opt2", title: "Help" },
          ],
        },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Staff joining" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "m1", sourceHandle: "btn:opt1", targetNodeId: "h1" },
        { id: "e2", sourceNodeId: "m1", sourceHandle: "btn:opt2", targetNodeId: "h1" },
      ],
      translations: {
        "ta-IN": {
          m1: {
            body: "வணக்கம் {name}!",
            buttonLabels: { opt1: "இப்போது வாங்கு", opt2: "உதவி" },
          },
        },
        "es-ES": {
          m1: {
            body: "¡Hola {name}!",
            buttonLabels: { opt1: "Esta etiqueta de boton es demasiado larga" },
          },
        },
      },
    };
    const trCheck = validateBotGraph(locGraph, { requirePublished: true, enabledLocales: ["en-IN", "ta-IN", "es-ES"] });
    assert.equal(trCheck.ok, false);
    assert.ok(trCheck.errors.some((e) => e.includes("[es-ES]") && e.includes("20 characters")));

    // Missing locale overlay cleanly falls back to base node (never empty)
    const renderedTa = applyNodeTranslation(locGraph.nodes[0], "ta-IN", "en-IN", locGraph.translations);
    assert.equal(renderedTa.type === "interactive_buttons" ? renderedTa.body : "", "வணக்கம் {name}!");
    assert.equal(renderedTa.type === "interactive_buttons" ? renderedTa.buttons[0].id : "", "opt1");
    assert.equal(renderedTa.type === "interactive_buttons" ? renderedTa.buttons[0].title : "", "இப்போது வாங்கு");

    const renderedFrFallback = applyNodeTranslation(locGraph.nodes[0], "fr-FR", "en-IN", locGraph.translations);
    assert.equal(renderedFrFallback.type === "interactive_buttons" ? renderedFrFallback.body : "", "Welcome {name}!");

    // Country-specific postal/phone formatting & explicit currency formatting (independent of locale)
    const ukZip = validateCapturedFieldValue("POSTAL_CODE", "sw1a 1aa", { countryCode: "GB" });
    assert.equal(ukZip.ok, true);
    if (ukZip.ok) assert.equal(ukZip.normalized, "SW1A 1AA");
    const badUsZip = validateCapturedFieldValue("POSTAL_CODE", "ABC", { countryCode: "US" });
    assert.equal(badUsZip.ok, false);

    const usPhone = validateCapturedFieldValue("PHONE", "4155551234", { countryCode: "US" });
    assert.equal(usPhone.ok, true);
    if (usPhone.ok) assert.equal(usPhone.normalized, "14155551234", "US tenant defaults to calling code 1, NOT 91");

    const usdMoney = formatTenantMoney(1250.5, "USD", "ta-IN");
    assert.ok(usdMoney.includes("$") || usdMoney.includes("USD"), "Currency stays USD regardless of Tamil locale");
    const nyStamp = formatTenantTimestamp(new Date("2026-07-15T14:00:00Z"), "America/New_York", "d MMM yyyy, h:mm a");
    assert.ok(nyStamp.includes("10:00 AM"), `Expected EDT 10:00 AM, got ${nyStamp}`);
  });

  await t.test("17. V3-A Isolated Real-Phone Draft Sandbox: single-use nonce, zero CRM mutation & phone scoping", async () => {
    setTestSessionToken(await createSession(userManagerId));
    const draftGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "s_ask",
      nodes: [
        {
          id: "s_ask",
          type: "collect_input",
          label: "Sandbox Pincode",
          promptText: "Sandbox: Enter postal code:",
          inputKind: "text",
          inputType: "PINCODE",
          saveField: "delivery_pincode",
        },
        { id: "s_hand", type: "handoff", label: "Staff", replyText: "Sandbox complete!" },
      ],
      edges: [
        { id: "se1", sourceNodeId: "s_ask", sourceHandle: "success", targetNodeId: "s_hand" },
        { id: "se2", sourceNodeId: "s_ask", sourceHandle: "cancel", targetNodeId: "s_hand" },
      ],
    };
    const draftFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Unpublished Sandbox Draft",
        triggerType: "KEYWORD",
        keywords: ["sandboxonly"],
        status: "DRAFT",
        draftGraph: draftGraph as unknown as Prisma.InputJsonValue,
      },
    });

    const testerPhoneLocal = "9876500111";
    const testerE164 = `91${testerPhoneLocal}`;
    const otherE164 = "919876500999";

    const testerCust = await db.customer.create({
      data: { clientId: clientAId, phone: testerE164, name: "Owner Tester" },
    });
    const wrongCust = await db.customer.create({
      data: { clientId: clientAId, phone: otherE164, name: "Stranger" },
    });

    // Keep workspace strictly in LEGACY mode to verify Sandbox works without exposing live customers
    await db.client.update({ where: { id: clientAId }, data: { automationMode: "legacy" } });

    const codeRes = await createDraftSandboxAttemptAction({ flowId: draftFlow.id, testerPhone: testerPhoneLocal });
    assert.equal(codeRes.ok, true);
    assert.match(codeRes.code ?? "", /^TRY-[A-Z0-9]{8}$/);

    // Wrong phone using the same token MUST NOT execute sandbox
    const wrongHandled = await runBotEngine(
      { id: wrongCust.id, clientId: clientAId, phone: otherE164, name: "Stranger", optedOut: false, tags: [] },
      { providerMessageId: `wamid_sb_wrong_${ts}`, providerTimestamp: 8100, kind: "text", text: codeRes.code! },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(8100_000) },
    );
    assert.equal(wrongHandled, false);

    // Authorized tester phone triggers draft sandbox turn 1 -> prompts for pincode
    const okTurn1 = await runBotEngine(
      { id: testerCust.id, clientId: clientAId, phone: testerE164, name: "Owner Tester", optedOut: false, tags: [] },
      { providerMessageId: `wamid_sb_ok1_${ts}`, providerTimestamp: 8110, kind: "text", text: codeRes.code! },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(8110_000) },
    );
    assert.equal(okTurn1, true);

    // Replay of same code after single-use consumption fails closed as sandbox trigger (no active duplicate issue)
    const tokenAfter1 = await db.botSandboxToken.findFirst({ where: { clientId: clientAId, flowId: draftFlow.id } });
    assert.ok(tokenAfter1?.consumedAt, "Sandbox nonce must be stamped consumed atomically");

    // Multi-turn reply continues inside sandbox without touching Customer.extra or Conversation
    const okTurn2 = await runBotEngine(
      { id: testerCust.id, clientId: clientAId, phone: testerE164, name: "Owner Tester", optedOut: false, tags: [] },
      { providerMessageId: `wamid_sb_ok2_${ts}`, providerTimestamp: 8120, kind: "text", text: "600040" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: new Date(8120_000) },
    );
    assert.equal(okTurn2, true);

    const testerAfter = await db.customer.findUniqueOrThrow({ where: { id: testerCust.id } });
    const convTester = await db.conversation.findUnique({ where: { customerId: testerCust.id } });
    assert.equal(testerAfter.extra, null, "Sandbox test MUST NOT write to real Customer.extra CRM data");
    assert.equal(convTester, null, "Sandbox test MUST NOT mutate live Conversation state");

    // Restore engine mode cleanly & delete temp flow
    await db.client.update({ where: { id: clientAId }, data: { automationMode: "engine" } });
    await db.botFlow.delete({ where: { id: draftFlow.id } }).catch(() => {});
  });

  await t.test("18. V3-A Global Starter Blueprints validate cleanly across all new worldwide verticals", () => {
    for (const vert of ["ecommerce_d2c", "healthcare_clinic", "real_estate_agency", "education_coaching", "salon_booking", "logistics_support"]) {
      const seeds = STARTER_BLUEPRINTS[vert];
      assert.ok(seeds?.length >= 1, `Expected blueprint(s) for ${vert}`);
      for (const s of seeds) {
        const check = validateBotGraph(s.graph, { requirePublished: true });
        assert.equal(check.ok, true, `${vert}/${s.key} failed validation: ${check.errors.join("; ")}`);
      }
    }
  });

  await t.test("19. V3-B1 ai_agent node validation & bounded turn escalation (pure engine)", () => {
    const tooManyTurns: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ai1",
      nodes: [
        {
          id: "ai1",
          type: "ai_agent",
          label: "AI Helper",
          systemGoal: "Answer store policy FAQs only.",
          maxAiTurns: 6,
          exits: [{ id: "handoff", label: "Staff" }],
        },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Connecting to staff." },
      ],
      edges: [{ id: "e1", sourceNodeId: "ai1", sourceHandle: "handoff", targetNodeId: "h1" }],
    };
    const badTurns = validateBotGraph(tooManyTurns, { requirePublished: true });
    assert.equal(badTurns.ok, false);
    assert.ok(badTurns.errors.some((e) => e.includes("maxAiTurns")));

    const missingHandoff: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ai1",
      nodes: [
        {
          id: "ai1",
          type: "ai_agent",
          label: "AI Helper",
          systemGoal: "Answer store policy FAQs only.",
          maxAiTurns: 2,
          exits: [{ id: "handoff", label: "Staff" }],
        },
        tooManyTurns.nodes[1],
      ],
      edges: [],
    };
    const noHand = validateBotGraph(missingHandoff, { requirePublished: true });
    assert.equal(noHand.ok, false);
    assert.ok(noHand.errors.some((e) => e.includes('mandatory "handoff"')));

    const validGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ai1",
      nodes: [
        {
          id: "ai1",
          type: "ai_agent",
          label: "AI Helper",
          systemGoal: "Answer cold-pressed oil storage and shipping FAQs only.",
          welcomePrompt: "Ask me any general store question!",
          maxAiTurns: 2,
          exits: [{ id: "handoff", label: "Human staff" }],
        },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Handing over to our staff team now." },
      ],
      edges: [{ id: "e1", sourceNodeId: "ai1", sourceHandle: "handoff", targetNodeId: "h1" }],
    };
    assert.equal(validateBotGraph(validGraph, { requirePublished: true }).ok, true);

    const baseVars = { name: "Arun", shop: "Thenan Oils", shopOpen: true, hasOpenOrder: false, customerTags: [] };
    const startRes = stepFlowGraph({
      flow: { id: "f_ai", version: 1, name: "AI FAQ", graph: validGraph },
      activeSession: null,
      inbound: { providerMessageId: "m0", providerTimestamp: 100, kind: "text", text: "help" },
      vars: baseVars,
      now: new Date(100_000),
    });
    assert.ok(startRes.nextSession);
    assert.equal(startRes.nextSession.aiTurns, 0);

    // Turn 1 grounded AI answer keeps session at ai1 with aiTurns = 1
    const turn1 = stepFlowGraph({
      flow: { id: "f_ai", version: 1, name: "AI FAQ", graph: validGraph },
      activeSession: startRes.nextSession,
      inbound: { providerMessageId: "m1", providerTimestamp: 110, kind: "text", text: "shipping time?" },
      vars: baseVars,
      aiResolution: { answerText: "We dispatch within 24 hours.", grounded: true },
      now: new Date(110_000),
    });
    assert.equal(turn1.nextSession?.aiTurns, 1);
    assert.equal(turn1.outbound[0]?.kind, "text");

    // Turn 2 grounded AI answer keeps session at ai1 with aiTurns = 2
    const turn2 = stepFlowGraph({
      flow: { id: "f_ai", version: 1, name: "AI FAQ", graph: validGraph },
      activeSession: turn1.nextSession,
      inbound: { providerMessageId: "m2", providerTimestamp: 120, kind: "text", text: "shelf life?" },
      vars: baseVars,
      aiResolution: { answerText: "Shelf life is 6 months sealed.", grounded: true },
      now: new Date(120_000),
    });
    assert.equal(turn2.nextSession?.aiTurns, 2);

    // Turn 3 exceeds maxAiTurns (2) -> mandatory handoff escalation
    const turn3 = stepFlowGraph({
      flow: { id: "f_ai", version: 1, name: "AI FAQ", graph: validGraph },
      activeSession: turn2.nextSession,
      inbound: { providerMessageId: "m3", providerTimestamp: 130, kind: "text", text: "anything else" },
      vars: baseVars,
      aiResolution: { answerText: "Should not answer", grounded: true },
      now: new Date(130_000),
    });
    assert.equal(turn3.nextSession, null);
    assert.ok(turn3.outbound.some((a) => a.kind === "handoff"));
  });

  await t.test("20. V3-B1 BotKnowledgeChunk cross-tenant SQL isolation & 4-layer atomic AI quota burst", async () => {
    const ingA = await ingestDocumentTextChunks({
      clientId: clientAId,
      title: "Thenan Shipping Policy",
      rawText: "Orders packed daily in Madurai with cold-pressed sesame bottles sealed cleanly. Courier takes 2 days across Tamil Nadu.",
      languageTag: "en-IN",
      classification: "PUBLIC",
    });
    assert.equal(ingA.ok, true);

    await ingestDocumentTextChunks({
      clientId: clientAId,
      title: "Internal Staff SOP",
      rawText: "Confidential vendor margin sheet and private distributor password details.",
      languageTag: "en-IN",
      classification: "SENSITIVE",
    });

    await ingestDocumentTextChunks({
      clientId: clientBId,
      title: "Clinic Private Guide",
      rawText: "UniqueSecretClientBToken courier warranty across Mumbai clinic branches.",
      languageTag: "en-IN",
      classification: "PUBLIC",
    });

    const hitsA = await retrieveTenantKnowledgeChunks({
      clientId: clientAId,
      queryText: "Madurai sesame courier UniqueSecretClientBToken password",
      languageTag: "en-IN",
    });
    assert.ok(hitsA.some((c) => c.content.includes("Thenan Shipping Policy")));
    assert.ok(!hitsA.some((c) => c.content.includes("UniqueSecretClientBToken")), "Tenant B chunk MUST NEVER leak to Tenant A");
    assert.ok(!hitsA.some((c) => c.classification === "SENSITIVE"), "SENSITIVE chunks MUST be filtered inside SQL");

    // Atomic concurrency reserve-first / settle-later test
    const burst = await Promise.all([
      reserveAiQuota({ clientId: clientAId, maxConcurrent: 2, rpmLimit: 20, dailyTokenLimit: 50_000 }),
      reserveAiQuota({ clientId: clientAId, maxConcurrent: 2, rpmLimit: 20, dailyTokenLimit: 50_000 }),
      reserveAiQuota({ clientId: clientAId, maxConcurrent: 2, rpmLimit: 20, dailyTokenLimit: 50_000 }),
      reserveAiQuota({ clientId: clientAId, maxConcurrent: 2, rpmLimit: 20, dailyTokenLimit: 50_000 }),
    ]);
    const granted = burst.filter((r): r is Extract<(typeof burst)[number], { ok: true }> => r.ok);
    const rejected = burst.filter((r): r is Extract<(typeof burst)[number], { ok: false }> => !r.ok);
    assert.equal(granted.length, 2, "Strictly 2 concurrent AI slots permitted when maxConcurrent=2");
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((r) => r.reason === "concurrent_limit"));

    for (const g of granted) {
      await settleAiQuota(g.reservation, 320);
    }
    const postSettle = await reserveAiQuota({ clientId: clientAId, maxConcurrent: 2, rpmLimit: 20, dailyTokenLimit: 50_000 });
    assert.equal(postSettle.ok, true, "Slot must free cleanly after settleAiQuota");
    if (postSettle.ok) await settleAiQuota(postSettle.reservation, 50);
  });

  await t.test("21. V3-B2 Voice STT privacy gate (default OFF) & trusted Meta CDN URL check", async () => {
    assert.equal(isTrustedMetaMediaUrl("https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=abc"), true);
    assert.equal(isTrustedMetaMediaUrl("https://scontent.whatsapp.net/v/t62/voice.ogg"), true);
    assert.equal(isTrustedMetaMediaUrl("http://lookaside.fbsbx.com/voice.ogg"), false);
    assert.equal(isTrustedMetaMediaUrl("https://169.254.169.254/latest/meta-data"), false);
    assert.equal(isTrustedMetaMediaUrl("https://evil.example.com/voice.ogg"), false);
    assert.equal(isTrustedMetaMediaUrl("https://lookaside.fbsbx.com:8443/voice.ogg"), false);

    // Default tenant has voiceTranscriptionEnabled === false
    const disabledRes = await resolveAndTranscribeVoiceNote({
      clientId: clientAId,
      phoneNumberId: phoneNumberIdA,
      sourceMessageId: `wamid_voice_${ts}`,
      mediaId: "999111222",
      mimeType: "audio/ogg; codecs=opus",
    });
    assert.equal(disabledRes.ok, false);
    if (!disabledRes.ok) {
      assert.equal(disabledRes.reason, "voice_stt_disabled");
    }
  });

  await t.test("22. V3-C SSRF, DNS-rebinding & cross-tenant TenantHttpConnection hardening", async () => {
    for (const blockedIp of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
    ]) {
      assert.equal(isPublicRoutableIp(blockedIp), false, `Expected ${blockedIp} blocked`);
    }
    assert.equal(isPublicRoutableIp("93.184.216.34"), true);
    assert.equal(isPublicRoutableIp("2606:4700:4700::1111"), true);

    assert.equal(validateConnectorHost("127.0.0.1"), null);
    assert.equal(validateConnectorHost("metadata.google.internal"), null);
    assert.equal(validateConnectorHost("crm.partner.com"), "crm.partner.com");

    const connA = await db.tenantHttpConnection.create({
      data: {
        clientId: clientAId,
        name: "CRM Webhook",
        allowedHosts: ["crm.partner.com"],
        allowedMethods: ["POST"],
        encryptedSecret: seal("top-secret-hmac-key") ?? "top-secret-hmac-key",
        active: true,
      },
    });

    // Cross-tenant access strictly blocked
    const crossTenant = await executeTenantHttpRequest({
      clientId: clientBId,
      connectionId: connA.id,
      method: "POST",
      url: "https://crm.partner.com/lead",
      idempotencyKey: "ev_cross_1",
      customDnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    assert.equal(crossTenant.ok, false);

    // Non-allowlisted host blocked
    const badHost = await executeTenantHttpRequest({
      clientId: clientAId,
      connectionId: connA.id,
      method: "POST",
      url: "https://evil.example.com/steal",
      idempotencyKey: "ev_host_1",
      customDnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    assert.equal(badHost.ok, false);

    // DNS returning metadata IP blocked even when hostname matches allowlist (anti-DNS rebinding)
    const rebindAttempt = await executeTenantHttpRequest({
      clientId: clientAId,
      connectionId: connA.id,
      method: "POST",
      url: "https://crm.partner.com/lead",
      idempotencyKey: "ev_rebind_1",
      customDnsResolver: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    assert.equal(rebindAttempt.ok, false);
    assert.match(rebindAttempt.error ?? "", /unsafe IP/i);

    // Public resolved IP pinned + signed HMAC X-Thabaal-* headers verified
    let capturedHeaders: Record<string, string> = {};
    let capturedPinnedIp = "";
    const okReq = await executeTenantHttpRequest({
      clientId: clientAId,
      connectionId: connA.id,
      method: "POST",
      url: "https://crm.partner.com/lead",
      bodyJson: '{"phone":"919876543210"}',
      idempotencyKey: "ev_ok_1",
      extractField: "ticketId",
      customDnsResolver: async () => [{ address: "93.184.216.34", family: 4 }],
      mockTransport: async (req) => {
        capturedPinnedIp = req.pinnedIp;
        capturedHeaders = req.headers;
        return { statusCode: 200, bodyText: '{"ticketId":"TCK-902"}' };
      },
    });
    assert.equal(okReq.ok, true);
    assert.equal(capturedPinnedIp, "93.184.216.34");
    assert.equal(okReq.extractedValue, "TCK-902");
    assert.equal(capturedHeaders["X-Thabaal-Tenant-ID"], clientAId);
    assert.equal(
      capturedHeaders["X-Thabaal-Signature"],
      computeThabaalWebhookSignature("top-secret-hmac-key", capturedHeaders["X-Thabaal-Timestamp"], "ev_ok_1", '{"phone":"919876543210"}'),
    );
  });

  await t.test("23. V3-C WhatsApp Flows crypto, signed flow_token & request_location capture", async () => {
    const token = signFlowSessionToken({
      clientId: clientAId,
      flowId: "f_1",
      nodeId: "wf_1",
      sessionId: "sess_1",
      issuedAt: Date.now(),
    });
    const verified = verifyFlowSessionToken(token);
    assert.equal(verified?.clientId, clientAId);
    assert.equal(verifyFlowSessionToken(`${token.slice(0, -2)}zz`), null);

    // RSA-OAEP + AES-128-GCM Meta WhatsApp Flows roundtrip
    const cryptoNode = await import("node:crypto");
    const kp = generateWhatsAppFlowKeyPair();
    const aesKey = cryptoNode.randomBytes(16);
    const iv = cryptoNode.randomBytes(16);
    const cipher = cryptoNode.createCipheriv("aes-128-gcm", aesKey, iv);
    const plainReq = JSON.stringify({ action: "INIT", flow_token: token, screen: "ORDER" });
    const encData = Buffer.concat([cipher.update(plainReq, "utf8"), cipher.final(), cipher.getAuthTag()]);
    const encAesKey = cryptoNode.publicEncrypt(
      { key: kp.publicKeyPem, padding: cryptoNode.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
      aesKey,
    );
    const dec = decryptWhatsAppFlowRequest({
      encryptedFlowDataB64: encData.toString("base64"),
      encryptedAesKeyB64: encAesKey.toString("base64"),
      initialVectorB64: iv.toString("base64"),
      privateKeyPemOrEnc: kp.privateKeyEnc,
    });
    assert.equal(dec.decryptedBody.action, "INIT");
    assert.equal(dec.decryptedBody.flow_token, token);

    const encRespB64 = encryptWhatsAppFlowResponse({ version: "3.0", data: { ok: true } }, dec.aesKey, dec.initialVector);
    const flippedIv = Buffer.from(iv.map((b) => ~b & 0xff));
    const encRespBuf = Buffer.from(encRespB64, "base64");
    const respDec = cryptoNode.createDecipheriv("aes-128-gcm", aesKey, flippedIv);
    respDec.setAuthTag(encRespBuf.subarray(encRespBuf.length - 16));
    const respPlain = JSON.parse(Buffer.concat([respDec.update(encRespBuf.subarray(0, encRespBuf.length - 16)), respDec.final()]).toString("utf8"));
    assert.equal(respPlain.data.ok, true);

    // Pure request_location + whatsapp_flow nodes
    const locFlowGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "loc1",
      nodes: [
        { id: "loc1", type: "request_location", label: "Share GPS", promptText: "Send pin", saveField: "delivery_location" },
        { id: "wf1", type: "whatsapp_flow", label: "Order Form", body: "Fill form", metaFlowId: "99887766", ctaText: "Open Form", saveField: "notes" },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Form received!" },
      ],
      edges: [
        { id: "el1", sourceNodeId: "loc1", sourceHandle: "success", targetNodeId: "wf1" },
        { id: "el2", sourceNodeId: "loc1", sourceHandle: "cancel", targetNodeId: "h1" },
        { id: "ew1", sourceNodeId: "wf1", sourceHandle: "submitted", targetNodeId: "h1" },
        { id: "ew2", sourceNodeId: "wf1", sourceHandle: "cancel", targetNodeId: "h1" },
      ],
    };
    assert.equal(validateBotGraph(locFlowGraph, { requirePublished: true }).ok, true);

    const vars = { name: "Kavi", shop: "Thenan Oils", shopOpen: true, hasOpenOrder: false, customerTags: [] };
    const s1 = stepFlowGraph({
      flow: { id: "f_loc", version: 1, name: "GPS Flow", graph: locFlowGraph },
      activeSession: null,
      inbound: { providerMessageId: "ml0", providerTimestamp: 200, kind: "text", text: "loc" },
      vars,
      now: new Date(200_000),
    });
    assert.equal(s1.outbound[0]?.kind, "request_location");

    const s2 = stepFlowGraph({
      flow: { id: "f_loc", version: 1, name: "GPS Flow", graph: locFlowGraph },
      activeSession: s1.nextSession,
      inbound: {
        providerMessageId: "ml1",
        providerTimestamp: 210,
        kind: "media",
        text: "Location pin",
        location: { latitude: 9.9252, longitude: 78.1198, name: "Madurai", address: "Anna Nagar" },
      },
      vars,
      now: new Date(210_000),
    });
    assert.equal(s2.nextSession?.currentNodeId, "wf1");
    assert.equal(s2.outbound[0]?.kind, "whatsapp_flow");
    assert.ok(s2.nextSession?.collectedText.delivery_location?.includes("9.92520"));

    const s3 = stepFlowGraph({
      flow: { id: "f_loc", version: 1, name: "GPS Flow", graph: locFlowGraph },
      activeSession: s2.nextSession,
      inbound: {
        providerMessageId: "ml2",
        providerTimestamp: 220,
        kind: "text",
        text: "Submitted flow",
        flowReply: {
          verifiedClientId: clientAId,
          verifiedSessionId: s2.nextSession!.sessionId,
          verifiedNodeId: "wf1",
          responseJson: JSON.stringify({ pack: "2L Groundnut", flow_token: "tok" }),
        },
      },
      vars,
      now: new Date(220_000),
    });
    assert.equal(s3.nextSession, null);
    assert.ok(s3.outbound.some((a) => a.kind === "handoff"));
  });

  await t.test("24. V3-C Async Wait BotScheduledJob cancellation on early reply & 24h Meta window template guard", async () => {
    const waitGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "w1",
      nodes: [
        { id: "w1", type: "wait", label: "Wait 10m", delayMinutes: 10 },
        { id: "msg_after", type: "send_message", label: "Freeform nudge", text: "Quick freeform check-in!" },
        { id: "tpl_after", type: "send_template", label: "Approved reminder", templateName: "refill_reminder", bodyParams: ["{name}"] },
        { id: "h_end", type: "handoff", label: "Done", replyText: "Wait sequence finished." },
      ],
      edges: [
        { id: "w_res", sourceNodeId: "w1", sourceHandle: "resumed", targetNodeId: "msg_after" },
        { id: "m_next", sourceNodeId: "msg_after", sourceHandle: "next", targetNodeId: "tpl_after" },
        { id: "t_next", sourceNodeId: "tpl_after", sourceHandle: "next", targetNodeId: "h_end" },
      ],
    };
    assert.equal(validateBotGraph(waitGraph, { requirePublished: true }).ok, true);

    const waitFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Wait Delay Test",
        triggerType: "KEYWORD",
        keywords: ["waitcheck"],
        status: "DRAFT",
        draftGraph: waitGraph as unknown as Prisma.InputJsonValue,
      },
    });
    const pub = await publishBotFlow({ flowId: waitFlow.id, clientId: clientAId, expectedVersion: 1, publishedById: "unit-tester" });
    assert.equal(pub.ok, true);

    const custWait = await db.customer.create({
      data: { clientId: clientAId, phone: "919900112244", name: "Wait Tester" },
    });
    const baseNow = new Date("2026-12-16T10:00:00Z");

    // 1. Trigger flow -> enters wait node & schedules BotScheduledJob
    const entered = await runBotEngine(
      { id: custWait.id, clientId: clientAId, phone: custWait.phone, name: custWait.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_wait_1_${ts}`, providerTimestamp: Math.floor(baseNow.getTime() / 1000), kind: "text", text: "waitcheck" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: baseNow },
    );
    assert.equal(entered, true);

    const scheduled = await db.botScheduledJob.findMany({ where: { clientId: clientAId, customerId: custWait.id } });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].status, "PENDING");

    // 2. Customer replies BEFORE timer fires -> pending job is cancelled cleanly
    const tReply = new Date(baseNow.getTime() + 60_000);
    await runBotEngine(
      { id: custWait.id, clientId: clientAId, phone: custWait.phone, name: custWait.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_wait_early_${ts}`, providerTimestamp: Math.floor(tReply.getTime() / 1000), kind: "text", text: "actually help me now" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: tReply },
    );
    const cancelledJob = await db.botScheduledJob.findUniqueOrThrow({ where: { id: scheduled[0].id } });
    assert.equal(cancelledJob.status, "CANCELLED");

    // 3. Re-trigger wait & simulate stale reply (> 25 hours ago = outside 24h Meta window) when job wakes up
    const t2 = new Date(baseNow.getTime() + 120_000);
    await runBotEngine(
      { id: custWait.id, clientId: clientAId, phone: custWait.phone, name: custWait.name, optedOut: false, tags: [] },
      { providerMessageId: `wamid_wait_2_${ts}`, providerTimestamp: Math.floor(t2.getTime() / 1000), kind: "text", text: "waitcheck" },
      { signed: true, phoneNumberId: phoneNumberIdA, now: t2 },
    );
    // Old inbound reply placed 30h ago so 24h service window is closed at wake time
    await db.reply.create({
      data: {
        customerId: custWait.id,
        text: "waitcheck",
        kind: "text",
        receivedAt: new Date(t2.getTime() - 30 * 3_600_000),
      },
    });
    const pending2 = await db.botScheduledJob.findFirstOrThrow({
      where: { clientId: clientAId, customerId: custWait.id, status: "PENDING" },
    });
    await db.botScheduledJob.update({ where: { id: pending2.id }, data: { runAt: new Date(t2.getTime() - 10_000) } });

    // Ensure test tenant has an active connection token for the duration of Test 24 so live outbound policy passes
    await db.client.update({ where: { id: clientAId }, data: { waToken: `mock-wa-token-${ts}` } });
    const jobRun = await processScheduledBotJobs(new Date(t2.getTime() + 1000), 10);
    await db.client.update({ where: { id: clientAId }, data: { waToken: null } });
    assert.ok(jobRun.completed >= 1);

    const finishedJob = await db.botScheduledJob.findUniqueOrThrow({ where: { id: pending2.id } });
    assert.equal(finishedJob.status, "COMPLETED");

    const auditDecision = await db.engineDecision.findFirst({
      where: { clientId: clientAId, customerId: custWait.id, action: "wait_resumed_outside_window_template_only" },
    });
    assert.ok(auditDecision, "Outside 24h window MUST enforce template-only delivery and audit blocked freeform messages");
    await db.botFlow.delete({ where: { id: waitFlow.id } }).catch(() => {});
  });

  await t.test("25. P0-A Atomic Customer.extra merge under concurrent staff CRM save & webhook capture + CAS conflict UI resolution", async () => {
    // 1. Reserve 'automation' & system keys out of Customer custom field definitions
    const filteredDefs = readFields([
      { key: "automation", label: "Automation", type: "text", on: "customer" },
      { key: "gst_number", label: "GSTIN", type: "text", on: "customer" },
    ]);
    assert.equal(filteredDefs.length, 1);
    assert.equal(filteredDefs[0].key, "gst_number");

    const cust = await db.customer.create({
      data: { clientId: clientAId, phone: `91990022${ts.toString().slice(-4)}`, name: "CRM Concurrent Buyer" },
    });

    // 2. Concurrent execution: webhook writes delivery_pincode + delivery_location while staff writes gst_number
    const initialExtra = mergeCustomerExtraAutomation({
      currentExtra: cust.extra,
      captures: [
        { key: "delivery_pincode", label: "Delivery Pincode", type: "PINCODE", value: "600040", overwritePolicy: "REQUIRE_CONFIRMATION", nodeId: "c1" },
        { key: "delivery_location", label: "Delivery GPS Location", type: "TEXT", value: "Madurai (9.92520, 78.11980)", overwritePolicy: "REQUIRE_CONFIRMATION", nodeId: "l1" },
      ],
      tenantCustomFields: filteredDefs,
      flowId: "f_crm",
      flowVersion: 1,
      now: new Date(300_000),
    });
    await db.customer.update({ where: { id: cust.id }, data: { extra: initialExtra as unknown as Prisma.InputJsonValue } });

    await Promise.all([
      atomicMergeCustomerExtra({
        clientId: clientAId,
        customerId: cust.id,
        definedFieldKeys: ["gst_number"],
        flatPatch: { gst_number: "33AABCU9603R1ZM" },
        removeUnsetDefinedKeys: true,
      }),
      db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string; extra: unknown }[]>`SELECT "id", "extra" FROM "Customer" WHERE "id" = ${cust.id} FOR UPDATE`;
        const next = mergeCustomerExtraAutomation({
          currentExtra: rows[0].extra,
          captures: [{ key: "delivery_pincode", label: "Delivery Pincode", type: "PINCODE", value: "560001", overwritePolicy: "REQUIRE_CONFIRMATION", nodeId: "c2" }],
          tenantCustomFields: filteredDefs,
          flowId: "f_crm",
          flowVersion: 1,
          now: new Date(301_000),
        });
        await tx.customer.update({ where: { id: cust.id }, data: { extra: next as unknown as Prisma.InputJsonValue } });
      }),
    ]);

    const after = await db.customer.findUniqueOrThrow({ where: { id: cust.id }, select: { extra: true } });
    const flatAfter = after.extra as Record<string, unknown>;
    assert.equal(flatAfter.gst_number, "33AABCU9603R1ZM", "Staff flat custom field must survive");
    const autoList = extractAutomationFields(after.extra);
    const pinRec = autoList.find((f) => f.key === "delivery_pincode");
    const locRec = autoList.find((f) => f.key === "delivery_location");
    assert.equal(pinRec?.value, "600040");
    assert.equal(pinRec?.pendingValue, "560001", "Concurrent pending conflict must NOT be wiped");
    assert.ok(locRec?.value.includes("9.92520"), "delivery_location must persist cleanly");

    // 3. Compare-and-swap conflict resolution
    const casConfirm = await atomicResolveAutomationCapture({
      clientId: clientAId,
      customerId: cust.id,
      fieldKey: "delivery_pincode",
      decision: "CONFIRM_PENDING",
      expectedPendingValue: "560001",
      expectedValue: "600040",
      tenantCustomFields: filteredDefs,
    });
    assert.equal(casConfirm.ok, true);

    const casStale = await atomicResolveAutomationCapture({
      clientId: clientAId,
      customerId: cust.id,
      fieldKey: "delivery_pincode",
      decision: "KEEP_EXISTING",
      expectedValue: "600040",
      tenantCustomFields: filteredDefs,
    });
    assert.equal(casStale.ok, false);
    if (!casStale.ok) assert.equal(casStale.reason, "STALE_CONFLICT");

    const casDismiss = await atomicResolveAutomationCapture({
      clientId: clientAId,
      customerId: cust.id,
      fieldKey: "delivery_pincode",
      decision: "DISMISS_PENDING",
      tenantCustomFields: filteredDefs,
    });
    assert.equal(casDismiss.ok, true);
    if (casDismiss.ok) assert.equal(casDismiss.status, "IDEMPOTENT");

    // Blank CSV merge preserves gst_number & automation
    await atomicMergeCustomerExtra({
      clientId: clientAId,
      customerId: cust.id,
      definedFieldKeys: ["gst_number"],
      flatPatch: {},
      removeUnsetDefinedKeys: false,
    });
    const finalCust = await db.customer.findUniqueOrThrow({ where: { id: cust.id }, select: { extra: true } });
    assert.equal((finalCust.extra as Record<string, unknown>).gst_number, "33AABCU9603R1ZM");
    assert.equal(extractAutomationFields(finalCust.extra).find((f) => f.key === "delivery_pincode")?.value, "560001");
    await db.customer.delete({ where: { id: cust.id } }).catch(() => {});
  });

  await t.test("26. P0-B/C/D/E Schema editors parity, delivery_location built-in, condition tag validation, & flowName propagation", async () => {
    // 1. delivery_location in AUTOMATION_BUILTIN_FIELDS without synthesizing pincode
    const locSpec = resolveCapturableField("delivery_location", []);
    assert.ok(locSpec && locSpec.overwritePolicy === "REQUIRE_CONFIRMATION");

    // 2. condition 'has_tag' missing checkValue fails validation; with checkValue passes
    const badCondGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "cond1",
      nodes: [
        { id: "cond1", type: "condition", label: "Check Tag", check: "has_tag", checkValue: "" },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Handed off." },
      ],
      edges: [
        { id: "ec1", sourceNodeId: "cond1", sourceHandle: "true", targetNodeId: "h1" },
        { id: "ec2", sourceNodeId: "cond1", sourceHandle: "false", targetNodeId: "h1" },
      ],
    };
    const badRes = validateBotGraph(badCondGraph, { requirePublished: true });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some((e) => e.includes("tag name")));

    const goodCondGraph: BotGraphV1 = {
      ...badCondGraph,
      nodes: [{ id: "cond1", type: "condition", label: "Check Tag", check: "has_tag", checkValue: "vip" }, badCondGraph.nodes[1]],
    };
    assert.equal(validateBotGraph(goodCondGraph, { requirePublished: true }).ok, true);

    // 3. flowName propagates cleanly inside handleWaitingNodeReply handoffs
    const locHandoffGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "loc",
      nodes: [
        { id: "loc", type: "request_location", label: "Pin", promptText: "Send pin", saveField: "delivery_location" },
        { id: "h1", type: "handoff", label: "Got Loc", replyText: "Pin saved!" },
      ],
      edges: [
        { id: "el1", sourceNodeId: "loc", sourceHandle: "success", targetNodeId: "h1" },
        { id: "el2", sourceNodeId: "loc", sourceHandle: "cancel", targetNodeId: "h1" },
      ],
    };
    const s1 = stepFlowGraph({
      flow: { id: "f_name", version: 2, name: "Location Pin E2E", graph: locHandoffGraph },
      activeSession: null,
      inbound: { providerMessageId: "fn_1", providerTimestamp: 100, kind: "text", text: "hi" },
      vars: { name: "Kavi", shop: "Thenan Oils", shopOpen: true, hasOpenOrder: false, customerTags: [] },
      now: new Date(100_000),
    });
    const s2 = stepFlowGraph({
      flow: { id: "f_name", version: 2, name: "Location Pin E2E", graph: locHandoffGraph },
      activeSession: s1.nextSession,
      inbound: { providerMessageId: "fn_2", providerTimestamp: 110, kind: "media", text: "loc", location: { latitude: 9.9, longitude: 78.1 } },
      vars: { name: "Kavi", shop: "Thenan Oils", shopOpen: true, hasOpenOrder: false, customerTags: [] },
      now: new Date(110_000),
    });
    assert.equal(s2.handoffContext?.flowName, "Location Pin E2E");
    assert.ok(s2.handoffContext?.summaryText.includes("Location Pin E2E"), "Must NEVER fall back to 'Chatbot Flow'");
  });

  await t.test("27. P0-F Clock injection in replyWindowEnd & P0-G/P1-C WAHA capability + PendingPrompt expiry guard", async () => {
    const replyAt = new Date("2026-12-01T10:00:00Z");
    assert.ok(replyWindowEnd(replyAt, new Date("2026-12-02T09:59:59Z")) !== null);
    assert.equal(replyWindowEnd(replyAt, new Date("2026-12-02T10:00:01Z")), null);

    // WAHA payload normalization ignores fromMe & parses message.any cleanly
    assert.equal(normalizeWahaInboundPayload("message.any", { session: "qa", payload: { from: "919876543210@c.us", fromMe: true, body: "echo" } })?.fromMe, true);
    const normIn = normalizeWahaInboundPayload("message", { session: "qa", payload: { id: "w_1", from: "919876543210@c.us", body: "1", timestamp: 1700000000 } });
    assert.equal(normIn?.phone, "919876543210");

    // Formatted fallback text
    const txt = formatActionForWahaText({
      kind: "interactive_buttons",
      body: "Pick an option",
      buttons: [
        { id: "a", title: "Order" },
        { id: "b", title: "Staff" },
      ],
    });
    assert.ok(txt.includes("1. Order") && txt.includes("2. Staff"));

    // Expired PendingPrompt rejects stale "1" reply
    const menuGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "m1",
      nodes: [
        { id: "m1", type: "interactive_buttons", label: "Menu", body: "Choose", buttons: [{ id: "a", title: "Yes" }, { id: "b", title: "No" }] },
        { id: "h1", type: "handoff", label: "Done", replyText: "Handed off" },
      ],
      edges: [
        { id: "e1", sourceNodeId: "m1", sourceHandle: "btn:a", targetNodeId: "h1" },
        { id: "e2", sourceNodeId: "m1", sourceHandle: "btn:b", targetNodeId: "h1" },
      ],
    };
    const r1 = stepFlowGraph({
      flow: { id: "f_waha", version: 1, name: "WAHA Menu", graph: menuGraph },
      activeSession: null,
      inbound: { providerMessageId: "wm1", providerTimestamp: 100, kind: "text", text: "hi" },
      vars: { name: "K", shop: "Shop", shopOpen: true, hasOpenOrder: false, customerTags: [], provider: "LOCAL" },
      now: new Date(100_000),
    });
    assert.ok(r1.nextSession?.pendingPrompt, "Should attach scoped PendingPrompt on interactive node");
    assert.equal(
      matchPendingPromptReply("1", r1.nextSession?.pendingPrompt, { sessionId: r1.nextSession!.sessionId, publishedVersion: 1, nodeId: "m1" }, new Date(100_000 + 2 * 3_600_000)).status,
      "expired",
    );
    const stale = stepFlowGraph({
      flow: { id: "f_waha", version: 1, name: "WAHA Menu", graph: menuGraph },
      activeSession: r1.nextSession,
      inbound: { providerMessageId: "wm2", providerTimestamp: 8000, kind: "text", text: "1" },
      vars: { name: "K", shop: "Shop", shopOpen: true, hasOpenOrder: false, customerTags: [], provider: "LOCAL" },
      now: new Date(100_000 + 2 * 3_600_000),
    });
    assert.equal(stale.nextSession, null);
    assert.ok(stale.outbound[0]?.kind === "text" && stale.outbound[0].text.toLowerCase().includes("timed out"));

    // LOCAL provider validation blocks Meta whatsapp_flow & send_template
    const metaOnlyGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "tpl",
      nodes: [
        { id: "tpl", type: "send_template", label: "Tpl", templateName: "order_alert" },
        { id: "h", type: "handoff", label: "H", replyText: "Done" },
      ],
      edges: [{ id: "e", sourceNodeId: "tpl", sourceHandle: "next", targetNodeId: "h" }],
    };
    assert.equal(validateBotGraph(metaOnlyGraph, { requirePublished: true, provider: "LOCAL" }).ok, false);
  });

  await t.test("28. P2-D1 Sticky ab_split, P2-D2 Cycle-Safe call_flow subflows & P2-D0/P1-B Rollback + Public Key Safety", async () => {
    // 1. Sticky ab_split never flips even when weights invert on later turn
    const abGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ab1",
      nodes: [
        {
          id: "ab1",
          type: "ab_split",
          label: "Copy Test",
          experimentId: "exp_greeting",
          variants: [
            { id: "a", label: "Variant A", weight: 100 },
            { id: "b", label: "Variant B", weight: 1 },
          ],
        },
        { id: "menu_a", type: "interactive_buttons", label: "Menu A", body: "Variant A menu", buttons: [{ id: "ok", title: "OK" }] },
        { id: "menu_b", type: "interactive_buttons", label: "Menu B", body: "Variant B menu", buttons: [{ id: "ok", title: "OK" }] },
        { id: "h1", type: "handoff", label: "Staff", replyText: "Done" },
      ],
      edges: [
        { id: "ea", sourceNodeId: "ab1", sourceHandle: "var:a", targetNodeId: "menu_a" },
        { id: "eb", sourceNodeId: "ab1", sourceHandle: "var:b", targetNodeId: "menu_b" },
        { id: "ema", sourceNodeId: "menu_a", sourceHandle: "btn:ok", targetNodeId: "ab1" },
        { id: "emb", sourceNodeId: "menu_b", sourceHandle: "btn:ok", targetNodeId: "h1" },
      ],
    };
    assert.equal(validateBotGraph(abGraph, { requirePublished: true }).ok, true);

    const abStep1 = stepFlowGraph({
      flow: { id: "f_ab", version: 1, name: "AB Flow", graph: abGraph },
      activeSession: null,
      inbound: { providerMessageId: "ab_1", providerTimestamp: 10, kind: "text", text: "hi" },
      vars: { name: "A", shop: "S", shopOpen: true, hasOpenOrder: false, customerTags: [], experimentSeed: "cust_1" },
      now: new Date(10_000),
    });
    const firstPicked = abStep1.nextSession?.experimentAssignments?.exp_greeting;
    assert.ok(firstPicked === "a" || firstPicked === "b");
    // Force persisted variant 'b' in session snapshot while weights heavily favor 'a' -> MUST stay 'b'!
    const pinnedSess = {
      ...abStep1.nextSession!,
      currentNodeId: "menu_a",
      experimentAssignments: { exp_greeting: "b" },
    };
    const abStep2 = stepFlowGraph({
      flow: { id: "f_ab", version: 1, name: "AB Flow", graph: abGraph },
      activeSession: pinnedSess,
      inbound: { providerMessageId: "ab_2", providerTimestamp: 20, kind: "text", text: "OK" },
      vars: { name: "A", shop: "S", shopOpen: true, hasOpenOrder: false, customerTags: [], experimentSeed: "cust_1" },
      now: new Date(20_000),
    });
    assert.equal(abStep2.nextSession?.currentNodeId, "menu_b");

    // Ban A/B split directly pointing at opt_out_all
    const unsafeAb: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "ab_bad",
      nodes: [
        { id: "ab_bad", type: "ab_split", label: "Bad AB", experimentId: "bad_exp", variants: [{ id: "a", label: "A", weight: 50 }, { id: "b", label: "B", weight: 50 }] },
        { id: "opt", type: "action", label: "OptOut", actionKind: "opt_out_all" },
        { id: "h", type: "handoff", label: "H", replyText: "Done" },
      ],
      edges: [
        { id: "ea", sourceNodeId: "ab_bad", sourceHandle: "var:a", targetNodeId: "opt" },
        { id: "eb", sourceNodeId: "ab_bad", sourceHandle: "var:b", targetNodeId: "h" },
        { id: "eo", sourceNodeId: "opt", sourceHandle: "next", targetNodeId: "h" },
      ],
    };
    assert.equal(validateBotGraph(unsafeAb, { requirePublished: true }).ok, false);

    // 2. Cycle-safe call_flow validation & parent->child->returned execution
    const childGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "c_msg",
      nodes: [{ id: "c_msg", type: "send_message", label: "Child Step", text: "Subflow verified!" }],
      edges: [],
    };
    const parentGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "cf1",
      nodes: [
        { id: "cf1", type: "call_flow", label: "Run Child", targetFlowId: "child_id" },
        { id: "p_done", type: "handoff", label: "Parent Done", replyText: "Returned from child cleanly!" },
      ],
      edges: [
        { id: "r1", sourceNodeId: "cf1", sourceHandle: "returned", targetNodeId: "p_done" },
        { id: "r2", sourceNodeId: "cf1", sourceHandle: "handoff", targetNodeId: "p_done" },
      ],
    };
    const cyclicChildGraph: BotGraphV1 = {
      schemaVersion: 1,
      startNodeId: "cf_back",
      nodes: [
        { id: "cf_back", type: "call_flow", label: "Cycle Back", targetFlowId: "parent_id" },
        { id: "ch_h", type: "handoff", label: "End", replyText: "End" },
      ],
      edges: [
        { id: "cb1", sourceNodeId: "cf_back", sourceHandle: "returned", targetNodeId: "ch_h" },
      ],
    };
    const badReg = new Map([
      ["child_id", { id: "child_id", name: "Child", status: "PUBLISHED", version: 1, graph: cyclicChildGraph }],
    ]);
    const cycVal = validateBotGraph(parentGraph, { selfFlowId: "parent_id", requirePublished: true, flowRegistry: badReg });
    assert.equal(cycVal.ok, false);
    assert.ok(cycVal.errors.some((e) => e.toLowerCase().includes("circular")));

    // Valid execution: parent invokes child -> returns seamlessly back to parent handoff
    const simSub = simulateFlowSequence({
      flowId: "parent_id",
      flowName: "Parent Flow",
      graph: parentGraph,
      vars: {
        name: "Kavi",
        shop: "Thenan Oils",
        shopOpen: true,
        hasOpenOrder: false,
        customerTags: [],
        subflowLookup: (fid) =>
          fid === "child_id" ? { id: "child_id", version: 2, name: "Child Flow", graph: childGraph } : null,
      },
      inputs: [{ kind: "text", text: "go" }],
    });
    assert.ok(simSub[0].outbound.some((a) => a.kind === "text" && a.text.includes("Subflow verified!")));
    assert.ok(simSub[0].outbound.some((a) => a.kind === "handoff"));

    // 3. Flow RSA public-key fingerprint extraction exposes ZERO private key text
    const kp = generateWhatsAppFlowKeyPair();
    const pubInfo = deriveFlowPublicKeyInfo(kp.privateKeyEnc);
    assert.ok(pubInfo?.publicKeyPem.includes("BEGIN PUBLIC KEY"));
    assert.equal(pubInfo?.publicKeyPem.includes("PRIVATE KEY"), false);
    assert.equal(pubInfo?.fingerprint.length, 16);

    // 4. Immutable rollback creates new version without mutating v1 snapshot
    const rbFlow = await db.botFlow.create({
      data: {
        clientId: clientAId,
        name: "Rollback Audit Flow",
        triggerType: "KEYWORD",
        keywords: ["rbtest"],
        status: "DRAFT",
        draftGraph: abGraph as unknown as Prisma.InputJsonValue,
      },
    });
    const p1 = await publishBotFlow({ flowId: rbFlow.id, clientId: clientAId, expectedVersion: 1, publishedById: "unit" });
    assert.equal(p1.ok, true);
    if (p1.ok) {
      const p2 = await publishBotFlow({ flowId: rbFlow.id, clientId: clientAId, expectedVersion: p1.version, publishedById: "unit" });
      assert.equal(p2.ok, true);
      if (p2.ok) {
        const rb = await rollbackBotFlowVersion({ flowId: rbFlow.id, clientId: clientAId, targetVersion: p1.version, publishedById: "unit" });
        assert.equal(rb.ok, true);
        if (rb.ok) {
          assert.equal(rb.version, p2.version + 1);
          assert.equal(rb.restoredFromVersion, p1.version);
        }
      }
    }
    await db.botFlow.delete({ where: { id: rbFlow.id } }).catch(() => {});
  });
});
