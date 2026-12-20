import type { Metadata } from "next";
import Link from "@/components/intent-link";
import { planGate } from "@/app/dashboard/plan-lock";
import { db } from "@/lib/db";
import { readFields } from "@/lib/custom-fields";
import { listTenantKnowledgeDocs } from "@/lib/engine/knowledge-chunks";
import { deriveFlowPublicKeyInfo } from "@/lib/engine/wa-flows-crypto";
import { getSettings } from "@/lib/provider";
import { getScope } from "@/lib/session";
import { PortalPage, T } from "../portal-ui";
import { FlowBuilder } from "./flow-builder";

export const metadata: Metadata = { title: "Chatbot Builder" };
export const dynamic = "force-dynamic";

export default async function AutomationsPage() {
  const locked = await planGate();
  if (locked) return locked;

  const scope = await getScope();
  if (!scope.clientId) {
    return (
      <PortalPage
        title="Chatbot Builder"
        titleTa="சாட்பாட் உருவாக்கி"
        sub="Pick a business in the left switcher to configure flows, starter blueprints, and FAQs."
        subTa="பாய்வுகள் மற்றும் கேள்வி-பதில்களை அமைக்க இடதுபுறத்தில் ஒரு வணிகத்தைத் தேர்ந்தெடுக்கவும்."
      >
        <section className="card">
          <div className="hd">
            <div>
              <h2><T ta="வணிகத்தைத் தேர்ந்தெடுக்கவும்">Select a business workspace</T></h2>
              <p className="muted small">
                <T ta="ஒவ்வொரு வணிகத்திற்கும் தனித்தனி சாட்பாட் பாய்வுகளும் கோப்புகளும் உள்ளன.">
                  Each business keeps its own isolated flows, PDFs, and FAQ knowledge items.
                </T>
              </p>
            </div>
            <Link className="btn primary sm" href="/admin">
              <T ta="நிர்வாகம்">Open Admin Panel</T>
            </Link>
          </div>
        </section>
      </PortalPage>
    );
  }

  const [settings, client, flows, knowledge, knowledgeDocs, uploadedAssets, decisions, buttonActionsCount, missedGrouped, nodeGrouped, versionMetricRows, flowVersions, targetClients, approvedTemplates, httpConnections, whatsAppNumbers] =
    await Promise.all([
    getSettings(),
    db.client.findUnique({
      where: { id: scope.clientId },
      select: {
        id: true,
        name: true,
        businessType: true,
        automationMode: true,
        automationLocale: true,
        countryCode: true,
        defaultLocale: true,
        defaultCurrency: true,
        timezone: true,
        enabledLocales: true,
        staffPauseMinutes: true,
        tenantLlmEnabled: true,
        voiceTranscriptionEnabled: true,
        voiceDailyMinutesLimit: true,
        voicePolicyVersion: true,
        aiDailyTokenLimit: true,
        aiRpmLimit: true,
        customFields: true,
        website: true,
        enabledBlueprints: true,
      },
    }),
    db.botFlow.findMany({
      where: { clientId: scope.clientId },
      orderBy: [{ priority: "asc" }, { createdAt: "desc" }],
    }),
    db.botKnowledgeItem.findMany({
      where: { clientId: scope.clientId },
      orderBy: { updatedAt: "desc" },
    }),
    listTenantKnowledgeDocs(scope.clientId),
    db.portalUploadedImage.findMany({
      where: { clientId: scope.clientId },
      orderBy: { createdAt: "desc" },
      take: 40,
      select: { id: true, mimeType: true, createdAt: true },
    }),
    db.engineDecision.findMany({
      where: { clientId: scope.clientId },
      orderBy: { createdAt: "desc" },
      take: 30,
      select: {
        id: true,
        createdAt: true,
        customerId: true,
        action: true,
        mode: true,
        executed: true,
        detail: true,
        flowId: true,
        nodeId: true,
      },
    }),
    db.buttonAction.count({ where: { clientId: scope.clientId, enabled: true } }),
    db.engineDecision.groupBy({
      by: ["detail"],
      where: { clientId: scope.clientId, action: "unmatched_question", detail: { not: null } },
      _count: { detail: true },
      orderBy: { _count: { detail: "desc" } },
      take: 10,
    }),
    db.engineDecision.groupBy({
      by: ["flowId", "nodeId"],
      where: { clientId: scope.clientId, flowId: { not: null }, nodeId: { not: null } },
      _count: { _all: true },
    }),
    db.$queryRaw<{ flowId: string; flowVersion: number; nodeId: string; uniqueSessions: number; visits: number }[]>`
      SELECT "flowId", "flowVersion", "nodeId",
             COUNT(DISTINCT "sessionId")::int AS "uniqueSessions",
             COUNT(*)::int AS "visits"
      FROM "BotNodeMetric"
      WHERE "clientId" = ${scope.clientId} AND "event" = 'NODE_ENTERED'
      GROUP BY "flowId", "flowVersion", "nodeId"
    `,
    db.botFlowVersion.findMany({
      where: { clientId: scope.clientId },
      orderBy: [{ version: "desc" }],
      take: 60,
      select: { id: true, flowId: true, version: true, graphHash: true, createdAt: true },
    }),
    scope.isAdmin && !scope.viewOnly
      ? db.client.findMany({
          where: { id: { not: scope.clientId } },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
          take: 50,
        })
      : Promise.resolve([] as { id: string; name: string }[]),
    db.template.findMany({
      where: { clientId: scope.clientId, status: "APPROVED" },
      orderBy: { name: "asc" },
      select: { id: true, name: true, language: true, body: true, variables: true },
    }),
    db.tenantHttpConnection.findMany({
      where: { clientId: scope.clientId },
      orderBy: { createdAt: "desc" },
      select: { id: true, name: true, allowedHosts: true, allowedMethods: true, encryptedSecret: true, active: true },
    }),
    db.whatsAppNumber.findMany({
      where: { clientId: scope.clientId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: { id: true, label: true, displayPhone: true, flowPrivateKeyEnc: true },
    }),
  ]);

  if (!client) {
    return (
      <PortalPage title="Chatbot Builder" titleTa="சாட்பாட் உருவாக்கி">
        <section className="card">
          <p className="muted"><T ta="வணிகம் கிடைக்கவில்லை.">Workspace not found.</T></p>
        </section>
      </PortalPage>
    );
  }

  const decisionCustIds = [...new Set(decisions.map((d) => d.customerId).filter(Boolean))];
  const decisionCustomers = decisionCustIds.length
    ? await db.customer.findMany({
        where: { id: { in: decisionCustIds }, clientId: scope.clientId },
        select: { id: true, name: true, phone: true },
      })
    : [];
  const customerNameMap = new Map(decisionCustomers.map((c) => [c.id, c.name || c.phone || "Customer"]));

  const metricHitMap = new Map<string, { flowId: string; nodeId: string; hits: number }>();
  for (const m of versionMetricRows) {
    if (m.flowId && m.nodeId) {
      const key = `${m.flowId}:${m.nodeId}`;
      const prev = metricHitMap.get(key);
      metricHitMap.set(key, {
        flowId: m.flowId,
        nodeId: m.nodeId,
        hits: (prev?.hits ?? 0) + Number(m.uniqueSessions || 0),
      });
    }
  }
  for (const n of nodeGrouped) {
    if (n.flowId && n.nodeId) {
      const key = `${n.flowId}:${n.nodeId}`;
      if (!metricHitMap.has(key)) metricHitMap.set(key, { flowId: n.flowId, nodeId: n.nodeId, hits: n._count._all });
    }
  }

  return (
    <PortalPage
      title="Chatbot Builder"
      titleTa="சாட்பாட் உருவாக்கி"
      sub={`Visual welcome menus, multi-page document intake, verified FAQs, and live simulator for ${client.name}.`}
      subTa={`${client.name}-க்கான தானியங்கி வரவேற்பு மெனு, ஆவணம் பெறுதல், FAQ மற்றும் நேரலை சோதனை.`}
      actions={
        <Link className="btn ghost sm" href="/dashboard/campaigns#auto">
          <T ta="பிரச்சாரங்களுக்குத் திரும்பு">Campaign Automations</T>
        </Link>
      }
    >
      <FlowBuilder
        client={{
          id: client.id,
          name: client.name,
          businessType: client.businessType ?? "other",
          automationMode: client.automationMode,
          automationLocale: client.automationLocale,
          countryCode: client.countryCode,
          defaultLocale: client.defaultLocale,
          defaultCurrency: client.defaultCurrency,
          timezone: client.timezone,
          enabledLocales: client.enabledLocales,
          staffPauseMinutes: client.staffPauseMinutes,
          tenantLlmEnabled: client.tenantLlmEnabled,
          voiceTranscriptionEnabled: client.voiceTranscriptionEnabled,
          voiceDailyMinutesLimit: client.voiceDailyMinutesLimit,
          voicePolicyVersion: client.voicePolicyVersion ?? undefined,
          aiDailyTokenLimit: client.aiDailyTokenLimit,
          aiRpmLimit: client.aiRpmLimit,
          website: client.website,
          enabledBlueprints: client.enabledBlueprints,
        }}
        customFields={readFields(client.customFields, "customer")}
        canManage={scope.canManage}
        isAdmin={scope.isAdmin && !scope.viewOnly}
        targetClients={targetClients}
        missedQuestions={missedGrouped
          .filter((m): m is { detail: string; _count: { detail: number } } => typeof m.detail === "string" && m.detail.length > 0)
          .map((m) => ({ question: m.detail, count: m._count.detail }))}
        nodeStats={[...metricHitMap.values()]}
        versionMetricStats={versionMetricRows.map((m) => ({
          flowId: m.flowId,
          flowVersion: Number(m.flowVersion),
          nodeId: m.nodeId,
          uniqueSessions: Number(m.uniqueSessions),
          visits: Number(m.visits),
        }))}
        flowVersions={flowVersions.map((v) => ({
          id: v.id,
          flowId: v.flowId,
          version: v.version,
          graphHash: v.graphHash,
          createdAt: v.createdAt.toISOString(),
        }))}
        initialFlows={flows.map((f) => ({
          id: f.id,
          name: f.name,
          triggerType: f.triggerType,
          keywords: f.keywords,
          matchMode: f.matchMode,
          status: f.status,
          priority: f.priority,
          version: f.version,
          draftGraph: f.draftGraph as unknown,
          hasPublishedGraph: Boolean(f.publishedGraph),
          publishedAt: f.publishedAt ? f.publishedAt.toISOString() : null,
        }))}
        initialKnowledge={knowledge.map((k) => ({
          id: k.id,
          question: k.question,
          keywords: k.keywords,
          answer: k.answer,
          mediaAssetId: k.mediaAssetId,
          locale: k.locale,
          enabled: k.enabled,
        }))}
        knowledgeDocs={knowledgeDocs.map((d) => ({
          title: d.title,
          languageTag: d.languageTag,
          classification: d.classification,
          chunks: d.chunks,
          updatedAt: d.updatedAt.toISOString(),
        }))}
        assets={uploadedAssets.map((a) => ({
          id: a.id,
          mimeType: a.mimeType,
        }))}
        decisions={decisions.map((d) => ({
          id: d.id,
          createdAt: d.createdAt.toISOString(),
          action: d.action,
          mode: d.mode,
          executed: d.executed,
          detail: d.detail,
          customerName: customerNameMap.get(d.customerId) ?? "Customer",
        }))}
        buttonActionsCount={buttonActionsCount}
        approvedTemplates={approvedTemplates.map((t) => ({
          id: t.id,
          name: t.name,
          language: t.language,
          body: t.body,
          paramCount: Array.isArray(t.variables) ? t.variables.length : 0,
        }))}
        httpConnections={httpConnections.map((c) => ({
          id: c.id,
          name: c.name,
          allowedHosts: c.allowedHosts,
          allowedMethods: c.allowedMethods,
          hasSecret: Boolean(c.encryptedSecret),
          active: c.active,
        }))}
        whatsAppNumbers={whatsAppNumbers.map((n) => {
          const info = deriveFlowPublicKeyInfo(n.flowPrivateKeyEnc);
          return {
            id: n.id,
            label: n.label,
            displayPhone: n.displayPhone,
            hasFlowKey: Boolean(n.flowPrivateKeyEnc),
            publicKeyFingerprint: info?.fingerprint ?? null,
            publicKeyPem: info?.publicKeyPem ?? null,
          };
        })}
        provider={settings.provider}
      />
    </PortalPage>
  );
}
