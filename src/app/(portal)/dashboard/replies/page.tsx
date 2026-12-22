import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ConversationEntry } from "@/components/conversation";
import { db } from "@/lib/db";
import { readFields, readValues } from "@/lib/custom-fields";
import { homeCityOf, regionsFor } from "@/lib/regions";
import { formatPhone } from "@/lib/phone";
import { otherNumbers } from "@/lib/linked-numbers";
import { normalizeNumberName, sendableTemplates } from "@/lib/senders";
import { META_SAMPLES } from "@/lib/template";
import { getScope } from "@/lib/session";
import { InboxTabs, CHATS_SUB, CHATS_SUB_TA } from "./inbox-tabs";
import { AutoReplyToggle } from "./auto-reply-toggle";
import { isAutoReplyOff } from "@/lib/engine/buttons";
import { PortalPage } from "../portal-ui";
import { ReplyInbox, type ChatProfile } from "./reply-inbox";
import type { ChatNumberOption, ChatTemplateOption } from "./template-picker-modal";
import "./chats.css";
import { templateLabel } from "@/lib/plain-error";
import { planGate } from "@/app/dashboard/plan-lock";
import { chatAutomation } from "@/lib/engine/conversation";
import { extractAutomationFields } from "@/lib/engine/field-registry";
import { groupKey } from "@/lib/engagement-segments";
import { buildChatArchiveState } from "@/lib/chat-archive";
import { chatNumberCounts, getChatThreadByPick, listQualifyingChatThreads, type ChatThreadView } from "@/lib/chat-threads";
import { resolveHistoricalTemplate, type TemplateRenderSnapshotV1 } from "@/lib/whatsapp/template-snapshot";
import {
  buildQuotedPreviewMap,
  classifyOutboundMessage,
  isTemplateMessageRecord,
  mediaFilenameFromUrl,
  parseLocationReply,
  parseSharedContactsReply,
  resolveLinkedOrder,
  stripInboundMediaPrefix,
  type PaymentCardData,
} from "@/lib/conversation/normalize";

export const metadata: Metadata = { title: "Chats" };
export const dynamic = "force-dynamic";

function isMissingSentTemplateSnapshotsTable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; meta?: { table?: unknown } };
  const table = candidate.meta?.table;
  return (
    candidate.code === "P2021" &&
    (table === "public.sent_template_snapshots" || table === "sent_template_snapshots")
  );
}

// Historical outbound & inbound chats are permanently visible (no rolling SENT_DAYS = 7 cutoff), per Turn 8 & owner decision.

export default async function RepliesPage({ searchParams }: PageProps<"/dashboard/replies">) {
  const locked = await planGate();
  if (locked) return locked;
  const {
    r: rawPicked,
    group: rawGroup = "",
    q: rawQ = "",
    sender: rawSender = "",
    view: rawView = "",
    tag: rawTag = "",
  } = await searchParams;
  const picked = typeof rawPicked === "string" ? rawPicked : Array.isArray(rawPicked) ? rawPicked[0] : undefined;
  const explicitView = typeof rawView === "string" ? rawView : (rawView[0] ?? "");
  const rawArchiveTag = typeof rawTag === "string" ? rawTag.trim() : (rawTag[0] ?? "").trim();
  const initialSearch = typeof rawQ === "string" ? rawQ.trim() : "";
  const reqSender = (typeof rawSender === "string" ? rawSender : (rawSender[0] ?? "")).trim();
  const scope = await getScope();

  const [numberCounts, deepLinkedInitial, clientAuto] = await Promise.all([
    chatNumberCounts(scope.clientId),
    picked ? getChatThreadByPick(scope.clientId, picked, reqSender || null) : Promise.resolve(null),
    scope.clientId
      ? db.client.findUnique({ where: { id: scope.clientId }, select: { automationMode: true } })
      : Promise.resolve(null),
  ]);
  const autoReplyEnabled = !isAutoReplyOff(clientAuto?.automationMode);
  const senderFilter = reqSender && numberCounts.some((n) => n.id === reqSender) ? reqSender : "";
  const deepLinked =
    deepLinkedInitial ??
    (picked && !senderFilter ? await getChatThreadByPick(scope.clientId, picked, null) : null);

  const view: ChatThreadView =
    explicitView === "archived"
      ? "archived"
      : explicitView === "active"
        ? "active"
        : deepLinked?.customer.chatArchive
          ? "archived"
          : "active";
  const group = view === "active" ? groupKey(typeof rawGroup === "string" ? rawGroup : (rawGroup[0] ?? "")) : "";
  const archiveLabel = view === "archived" ? rawArchiveTag : "";

  const page = await listQualifyingChatThreads({
    clientId: scope.clientId,
    view,
    archiveLabel,
    senderId: senderFilter || null,
    group,
    q: initialSearch,
  });

  const replies = [...page.items];
  let selected = replies.find((x) => x.id === picked || x.customer.id === picked);
  if (!selected && deepLinked) {
    const matchesCurrentView =
      view === "archived" ? Boolean(deepLinked.customer.chatArchive) : !deepLinked.customer.chatArchive;
    if (matchesCurrentView) {
      selected = deepLinked;
      if (!replies.some((r) => r.customer.id === deepLinked.customer.id)) {
        replies.unshift(deepLinked);
      }
    }
  }
  if (!selected) {
    selected = replies[0];
  }
  const groups = page.groups;
  const openThreadsCount = page.openCount;
  const thread: ConversationEntry[] = [];
  let profile: ChatProfile | null = null;
  let templates: ChatTemplateOption[] = [];
  let numbers: ChatNumberOption[] = [];
  let regions: string[] = [];
  let customFields = readFields(null, "customer");
  let defaultImageUrl: string | null = null;
  let tenantTimezone = "Asia/Kolkata";

  if (selected) {
    if (scope.clientId) {
      const authorizedCustomer = await db.customer.findFirst({
        where: {
          id: selected.customer.id,
          clientId: scope.clientId,
        },
        select: { id: true },
      });
      if (!authorizedCustomer) {
        notFound();
      }
    }

    const messageWhere = {
      customerId: selected.customer.id,
      ...(scope.clientId ? { customer: { clientId: scope.clientId } } : {}),
      ...(senderFilter ? { senderId: senderFilter } : {}),
      status: { not: "QUEUED" as const },
    };
    const commonMessageInclude = {
      run: { select: { campaign: { select: { name: true } } } },
      sender: { select: { label: true } },
    };

    const fetchMsgs = async () => {
      try {
        return await db.message.findMany({
          where: messageWhere,
          include: {
            ...commonMessageInclude,
            sentTemplateSnapshot: {
              select: {
                clientId: true,
                messageId: true,
                schemaVersion: true,
                renderSnapshot: true,
                renderSha256: true,
              },
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 50,
        });
      } catch (error) {
        if (!isMissingSentTemplateSnapshotsTable(error)) {
          throw error;
        }
        console.error("[dashboard/replies] Snapshot table missing; using compatibility read.");
        const fallbackRows = await db.message.findMany({
          where: messageWhere,
          include: commonMessageInclude,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 50,
        });
        return fallbackRows.map((message) => ({
          ...message,
          sentTemplateSnapshot: null,
        }));
      }
    };

    const [msgs, reps, info, automation, clientOrders] = await Promise.all([
      fetchMsgs(),
      db.reply.findMany({
        where: { customerId: selected.customer.id, ...(senderFilter ? { senderId: senderFilter } : {}) },
        include: { sender: { select: { label: true } } },
        orderBy: { receivedAt: "desc" },
        take: 50,
      }),
      db.customer.findUnique({
        where: { id: selected.customer.id },
        select: {
          id: true,
          clientId: true,
          name: true,
          phone: true,
          personId: true,
          tags: true,
          purchases: true,
          location: true,
          region: true,
          extra: true,
          optInSource: true,
          createdAt: true,
          updatedAt: true,
          optedOut: true,
          unreachable: true,
          deletedAt: true,
          chatArchivedAt: true,
          chatArchivedBy: true,
          chatArchiveLabel: true,
          chatArchiveKeepArchived: true,
          chatArchiveExcludeAnalytics: true,
          chatArchiveExcludeCampaigns: true,
          client: { select: { name: true, homeCity: true, customFields: true, defaultImageUrl: true, timezone: true } },
          _count: { select: { orders: true } },
          orders: { orderBy: { createdAt: "desc" }, take: 5, select: { id: true, number: true, ref: true, total: true, currency: true, status: true, createdAt: true } },
        },
      }),
      chatAutomation(selected.customer.id),
      db.order.findMany({
        where: { customerId: selected.customer.id, ...(scope.clientId ? { clientId: scope.clientId } : {}) },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: { id: true, number: true, ref: true, waMessageId: true, total: true, currency: true, status: true, items: true, paidAt: true, paymentClaimedAt: true, paymentMethod: true },
      }),
    ]);

    if (info) {
      const [others, sendableFilter, clientNumbers] = await Promise.all([
        otherNumbers(info.clientId, info),
        sendableTemplates(info.clientId),
        db.whatsAppNumber.findMany({
          where: { clientId: info.clientId },
          orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
          select: { id: true, label: true, displayPhone: true, businessAccountId: true, isDefault: true },
        }),
      ]);
      numbers = clientNumbers.map((n, index) => ({
        id: n.id,
        label: normalizeNumberName(n.label, { index, isDefault: n.isDefault }),
        displayPhone: n.displayPhone,
        businessAccountId: n.businessAccountId,
      }));
      const approved = await db.template.findMany({
        where: {
          clientId: info.clientId,
          status: "APPROVED",
          name: { notIn: META_SAMPLES },
          ...sendableFilter,
        },
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          language: true,
          category: true,
          headerType: true,
          headerText: true,
          headerMediaUrl: true,
          body: true,
          footer: true,
          variables: true,
          buttons: true,
          codeExpiryMins: true,
          securityNote: true,
          businessAccountId: true,
        },
      });
      templates = approved;
      regions = regionsFor(homeCityOf(info.client));
      customFields = readFields(info.client.customFields, "customer");
      defaultImageUrl = info.client.defaultImageUrl ?? null;
      tenantTimezone = info.client.timezone || "Asia/Kolkata";

      profile = {
        id: info.id,
        name: info.name,
        phone: info.phone,
        otherPhones: others.map((o) => formatPhone(o.phone)).join(", "),
        location: info.location ?? "",
        region: info.region ?? "",
        purchases: info.purchases ?? "",
        tags: info.tags,
        extra: readValues(info.extra),
        capturedAutomation: extractAutomationFields(info.extra),
        optInSource: info.optInSource ?? null,
        since: info.createdAt,
        updatedAt: info.updatedAt.toISOString(),
        optedOut: info.optedOut,
        unreachable: info.unreachable,
        isArchived: info.deletedAt != null,
        chatArchive: buildChatArchiveState(info),
        orderCount: info._count.orders,
        orders: info.orders,
        automation: {
          paused: automation.paused,
          until: automation.until,
          reason: automation.reason,
          handoffContext: automation.handoffContext,
        },
      };
    }

    function buildLegacyTemplateCapture(m: {
      templateName: string;
      body: string | null;
    }): TemplateRenderSnapshotV1 | null {
      if (m.body === null) return null;
      return {
        schemaVersion: 1,
        template: { name: m.templateName, language: "und", category: null },
        header: undefined,
        body: { text: m.body, parameters: [] },
        footer: undefined,
        buttons: [],
      };
    }

    const quoteMap = buildQuotedPreviewMap([
      ...msgs.map((m) => ({
        id: m.id,
        direction: "OUTBOUND" as const,
        waMessageId: m.waMessageId,
        kind: isTemplateMessageRecord(m) ? "TEMPLATE" : "TEXT",
        text: m.body ?? templateLabel(m.templateName),
      })),
      ...reps.map((r) => ({
        id: r.id,
        direction: "INBOUND" as const,
        waMessageId: r.waMessageId,
        kind: r.kind,
        text: r.text,
        mediaType: r.mediaType,
      })),
    ]);

    thread.push(
      ...msgs.map((m) => {
        const isTemplate = isTemplateMessageRecord(m);
        const isSkippedNull = m.status === "SKIPPED" && m.body === null;
        const stored = !isSkippedNull && m.sentTemplateSnapshot && (!scope.clientId || m.sentTemplateSnapshot.clientId === scope.clientId)
          ? {
              schemaVersion: m.sentTemplateSnapshot.schemaVersion,
              renderSnapshot: m.sentTemplateSnapshot.renderSnapshot as any,
              renderSha256: m.sentTemplateSnapshot.renderSha256,
            }
          : null;
        const legacyCapture = isTemplate && !isSkippedNull ? buildLegacyTemplateCapture({ templateName: m.templateName, body: m.body }) : null;
        const historicalTemplate = isSkippedNull
          ? undefined
          : isTemplate
            ? resolveHistoricalTemplate(stored, legacyCapture)
            : stored
              ? resolveHistoricalTemplate(stored, null)
              : undefined;
        const classified = classifyOutboundMessage({
          status: m.status,
          templateId: m.templateId,
          templateName: m.templateName,
          body: m.body,
          historicalTemplate,
        });

        return {
          at: m.sentAt ?? m.createdAt,
          type: "out" as const,
          id: m.id,
          conversationId: selected.customer.id,
          actorKey: m.senderId ? `biz:${m.senderId}` : `biz:unknown:${m.id}`,
          waMessageId: m.waMessageId,
          template: m.templateName,
          campaign: m.run?.campaign.name ?? null,
          status: m.status,
          body: m.body,
          readAt: m.readAt,
          error: m.error,
          via: m.sender?.label ?? null,
          isSkippedNotice: classified.isSkippedNotice,
          displayKind: classified.displayKind,
          documentName: classified.documentName,
          historicalTemplate: classified.historicalTemplate,
          interactivePresentationSource: classified.interactivePresentationSource,
          interactiveSnapshot: classified.interactiveSnapshot,
        };
      }),
      ...reps.map((r) => {
        const quotedMessage = r.contextId ? (quoteMap.get(r.contextId) ?? null) : null;
        const referral =
          r.referralSourceType || r.referralHeadline || r.ctwaClid
            ? {
                sourceType: r.referralSourceType,
                sourceId: r.referralSourceId,
                headline: r.referralHeadline,
                ctwaClid: r.ctwaClid,
              }
            : null;
        const locationDetails = !r.mediaId ? parseLocationReply(r.text) : null;
        const contactDetails = !r.mediaId ? parseSharedContactsReply(r.text) : null;
        const linkedOrder = r.kind === "order" ? resolveLinkedOrder({ waMessageId: r.waMessageId, text: r.text }, clientOrders) : null;
        const isGenericUnsupported = /^\[UPI payment \/ WhatsApp card\]$/i.test(r.text.trim()) && !linkedOrder;
        const paymentDetails: PaymentCardData | null =
          r.kind === "order" && /upi payment|payment completed/i.test(r.text)
            ? {
                status: "PAID",
                label: "WhatsApp UPI Payment Completed",
                amount: linkedOrder?.total,
                currency: linkedOrder?.currency,
                orderRef: linkedOrder?.ref,
                method: "WhatsApp Pay / UPI",
              }
            : null;
        const caption = r.mediaId ? stripInboundMediaPrefix(r.text, r.mediaType) : null;
        const docName =
          r.mediaType === "document"
            ? (r.text.replace(/^Document:\s*/i, "").replace(/^\[Document\]$/i, "").trim() || mediaFilenameFromUrl(r.text, "Document"))
            : null;

        return {
          at: r.receivedAt,
          type: "in" as const,
          id: r.id,
          conversationId: selected.customer.id,
          actorKey: `cust:${selected.customer.phone}`,
          waMessageId: r.waMessageId,
          text: r.text,
          kind: r.kind,
          mediaId: r.mediaId,
          mediaType: r.mediaType,
          via: r.sender?.label ?? null,
          displayKind: isGenericUnsupported
            ? ("UNSUPPORTED" as const)
            : locationDetails
              ? ("LOCATION" as const)
              : contactDetails
                ? ("CONTACT" as const)
                : paymentDetails
                  ? ("PAYMENT" as const)
                  : linkedOrder
                    ? ("ORDER" as const)
                    : undefined,
          unsupportedReason: isGenericUnsupported ? "WhatsApp interactive card / payment notice" : null,
          caption,
          documentName: docName,
          quotedMessage,
          referral,
          locationDetails,
          contactDetails,
          orderDetails: paymentDetails ? null : linkedOrder,
          paymentDetails,
        };
      }),
    );
    thread.sort((a, b) => b.at.getTime() - a.at.getTime() || b.id.localeCompare(a.id));
  }
  return (
    <PortalPage
      title="Chats"
      titleTa="உரையாடல்கள்"
      sub={CHATS_SUB}
      subTa={CHATS_SUB_TA}
      wide
      actions={
        scope.clientId ? (
          <AutoReplyToggle initialEnabled={autoReplyEnabled} canManage={scope.canManage} />
        ) : undefined
      }
    >
      <InboxTabs active="inbox" />
      <ReplyInbox
        replies={replies}
        selectedId={selected?.id}
        thread={thread}
        profile={profile}
        total={page.totalAll}
        totalFiltered={page.totalFiltered}
        nextCursor={page.nextCursor}
        initialSearch={initialSearch}
        view={view}
        archiveLabel={archiveLabel}
        archivedCount={page.archivedCount}
        archivedOpenCount={page.archivedOpenCount}
        archivedLabels={page.archivedLabels}
        group={groups ? group : ""}
        groups={groups}
        openCount={openThreadsCount}
        opened={Boolean(picked)}
        canOperate={scope.canOperate}
        canManage={scope.canManage}
        showClient={!scope.clientId}
        templates={templates}
        numbers={numbers}
        initialSender={senderFilter}
        initialNumberCounts={numberCounts}
        regions={regions}
        customFields={customFields}
        defaultImageUrl={defaultImageUrl}
        tenantTimezone={tenantTimezone}
      />
    </PortalPage>
  );
}
