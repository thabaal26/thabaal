import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ConversationEntry } from "@/components/conversation";
import { db } from "@/lib/db";
import { daysAgo } from "@/lib/format";
import { readFields, readValues } from "@/lib/custom-fields";
import { homeCityOf, regionsFor } from "@/lib/regions";
import { formatPhone } from "@/lib/phone";
import { otherNumbers } from "@/lib/linked-numbers";
import { sendableTemplates } from "@/lib/senders";
import { META_SAMPLES } from "@/lib/template";
import { getScope, ownedMessages } from "@/lib/session";
import { CHATS_SUB, CHATS_SUB_TA, InboxTabs } from "./inbox-tabs";
import { PortalPage } from "../portal-ui";
import { ReplyInbox, type ChatProfile } from "./reply-inbox";
import type { ChatNumberOption, ChatTemplateOption } from "./template-picker-modal";
import "./chats.css";
import { templateLabel } from "@/lib/plain-error";
import { planGate } from "@/app/dashboard/plan-lock";
import { chatAutomation } from "@/lib/engine/conversation";
import { ENGAGEMENT_GROUPS, engagementRows, groupKey, hasCampaignHistory, SEGMENT_LABEL } from "@/lib/engagement-segments";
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

/** Customers we messaged (a campaign, an order update) who haven't written back show as chats this many days. */
const SENT_DAYS = 7;

export default async function RepliesPage({ searchParams }: PageProps<"/dashboard/replies">) {
  const locked = await planGate();
  if (locked) return locked;
  const { r: picked, group: rawGroup = "" } = await searchParams;
  const group = groupKey(rawGroup);
  const scope = await getScope();
  const mine = ownedMessages(scope);

  const historyRead = scope.clientId ? hasCampaignHistory(scope.clientId) : Promise.resolve(false);
  historyRead.catch(() => {});
  const rawReplies = await db.reply.findMany({
    where: mine,
    include: {
      customer: {
        select: {
          id: true,
          clientId: true,
          name: true,
          phone: true,
          purchases: true,
          deletedAt: true,
          client: { select: { name: true } },
          orders: {
            where: { paidAt: null, status: { in: ["NEW", "CONFIRMED"] } },
            orderBy: [{ paymentRequestedAt: "desc" }, { createdAt: "desc" }],
            take: 1,
            select: { id: true, number: true, ref: true, total: true, currency: true, paymentClaimedAt: true, paidAmount: true, paymentMethod: true, paymentTxnId: true },
          },
        },
      },
      sender: { select: { label: true } },
    },
    orderBy: { receivedAt: "desc" },
    take: 500,
  });

  const ORDER_RE = /(order|buy|need|want|send|price|rate|available|venum|vendum)|வேண்டும்|ஆர்டர்/i;

  const threadMap = new Map<
    string,
    (typeof rawReplies)[number] & {
      openCount: number;
      totalCount: number;
      hasButtonTap: boolean;
      hasOrderInquiry: boolean;
    }
  >();

  for (const r of rawReplies) {
    const cid = r.customer.id;
    const isOrderTap = r.kind === "button" || r.kind === "order" || ORDER_RE.test(r.text);
    const existing = threadMap.get(cid);
    if (!existing) {
      threadMap.set(cid, {
        ...r,
        openCount: r.handled ? 0 : 1,
        totalCount: 1,
        hasButtonTap: r.kind === "button",
        hasOrderInquiry: isOrderTap,
      });
    } else {
      existing.totalCount += 1;
      if (!r.handled) existing.openCount += 1;
      if (r.kind === "button") existing.hasButtonTap = true;
      if (isOrderTap) existing.hasOrderInquiry = true;
    }
  }

  const replyThreads = [...threadMap.values()].map((t) => ({
    ...t,
    handled: t.openCount === 0,
  }));

  const sentMessages = await db.message.findMany({
    where: {
      ...mine,
      status: { notIn: ["QUEUED", "SKIPPED"] },
      createdAt: { gte: daysAgo(SENT_DAYS) },
      customerId: { notIn: [...threadMap.keys()] },
    },
    distinct: ["customerId"],
    orderBy: { createdAt: "desc" },
    take: 500,
    select: {
      id: true,
      templateName: true,
      status: true,
      sentAt: true,
      createdAt: true,
      customerId: true,
      customer: {
        select: {
          id: true,
          clientId: true,
          name: true,
          phone: true,
          purchases: true,
          deletedAt: true,
          client: { select: { name: true } },
          orders: {
            where: { paidAt: null, status: { in: ["NEW", "CONFIRMED"] } },
            orderBy: [{ paymentRequestedAt: "desc" }, { createdAt: "desc" }],
            take: 1,
            select: { id: true, number: true, ref: true, total: true, currency: true, paymentClaimedAt: true, paidAmount: true, paymentMethod: true, paymentTxnId: true },
          },
        },
      },
    },
  });
  const sentThreads = sentMessages.flatMap((m) => {
    const customer = m.customer;
    if (!customer) return [];
    return [
      {
        id: m.id,
        text: templateLabel(m.templateName ?? "Message"),
        kind: "sent",
        sentStatus: m.status,
        handled: true,
        receivedAt: m.sentAt ?? m.createdAt,
        mediaId: null,
        mediaType: null,
        openCount: 0,
        totalCount: 0,
        hasButtonTap: false,
        hasOrderInquiry: false,
        customer,
        sender: null,
      },
    ];
  });

  const allThreads = [...replyThreads, ...sentThreads].sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
  const openThreadsCount = replyThreads.filter((t) => !t.handled).length;

  const groupOf = new Map<string, string>();
  const readGroups = async () => {
    if (scope.clientId && (await historyRead)) {
      const ids = [...new Set(allThreads.map((t) => t.customer.id))];
      for (const e of await engagementRows(scope.clientId, { customerIds: ids })) groupOf.set(e.id, e.segment);
    }
  };
  const groupsRead = group ? null : readGroups();
  groupsRead?.catch(() => {});
  if (group) await readGroups();
  const pick = () => {
    const groups = groupOf.size
      ? ENGAGEMENT_GROUPS.map((key) => ({ key, label: SEGMENT_LABEL[key].en, labelTa: SEGMENT_LABEL[key].ta, count: allThreads.filter((t) => groupOf.get(t.customer.id) === key).length }))
      : null;
    const replies = group && groups ? allThreads.filter((t) => groupOf.get(t.customer.id) === group) : [...allThreads];

    let selected = replies.find((x) => x.id === picked || x.customer.id === picked);
    if (!selected && picked) {
      selected = allThreads.find((x) => x.id === picked || x.customer.id === picked);
      if (selected && !replies.some((r) => r.customer.id === selected!.customer.id)) {
        replies.unshift(selected);
      }
    }
    if (!selected) {
      selected = replies[0];
    }
    return { groups, replies, selected };
  };
  const { selected } = pick();
  const thread: ConversationEntry[] = [];
  let profile: ChatProfile | null = null;
  let templates: ChatTemplateOption[] = [];
  let numbers: ChatNumberOption[] = [];
  let regions: string[] = [];
  let customFields = readFields(null, "customer");
  let defaultImageUrl: string | null = null;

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
        where: { customerId: selected.customer.id },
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
          client: { select: { name: true, homeCity: true, customFields: true, defaultImageUrl: true } },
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
          select: { id: true, label: true, displayPhone: true, businessAccountId: true },
        }),
      ]);
      numbers = clientNumbers;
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
        optInSource: info.optInSource ?? null,
        since: info.createdAt,
        updatedAt: info.updatedAt.toISOString(),
        optedOut: info.optedOut,
        unreachable: info.unreachable,
        isArchived: info.deletedAt != null,
        orderCount: info._count.orders,
        orders: info.orders,
        automation: { paused: automation.paused, until: automation.until, reason: automation.reason },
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
        const stored = isTemplate && m.sentTemplateSnapshot && (!scope.clientId || m.sentTemplateSnapshot.clientId === scope.clientId)
          ? {
              schemaVersion: m.sentTemplateSnapshot.schemaVersion,
              renderSnapshot: m.sentTemplateSnapshot.renderSnapshot as any,
              renderSha256: m.sentTemplateSnapshot.renderSha256,
            }
          : null;
        const legacyCapture = isTemplate ? buildLegacyTemplateCapture({ templateName: m.templateName, body: m.body }) : null;
        const historicalTemplate = isTemplate ? resolveHistoricalTemplate(stored, legacyCapture) : undefined;
        const classified = classifyOutboundMessage({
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
          displayKind: classified.displayKind,
          documentName: classified.documentName,
          historicalTemplate: classified.historicalTemplate,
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
  await groupsRead;
  const { groups, replies } = pick();

  return (
    <PortalPage title="Chats" titleTa="உரையாடல்கள்" sub={CHATS_SUB} subTa={CHATS_SUB_TA} wide>
      <InboxTabs active="inbox" />
      <ReplyInbox
        replies={replies}
        selectedId={selected?.id}
        thread={thread}
        profile={profile}
        total={allThreads.length}
        group={groups ? group : ""}
        groups={groups}
        openCount={openThreadsCount}
        opened={Boolean(picked)}
        canOperate={scope.canOperate}
        canManage={scope.canManage}
        showClient={!scope.clientId}
        templates={templates}
        numbers={numbers}
        regions={regions}
        customFields={customFields}
        defaultImageUrl={defaultImageUrl}
      />
    </PortalPage>
  );
}
