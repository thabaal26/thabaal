import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ENGAGEMENT_GROUPS, engagementRows, groupKey, hasCampaignHistory, SEGMENT_LABEL, type Segment } from "@/lib/engagement-segments";
import { templateLabel } from "@/lib/plain-error";

export const CHAT_THREADS_DEFAULT_LIMIT = 75;
export const CHAT_THREADS_MAX_LIMIT = 100;

export type ChatThreadCursor = {
  lastActivityAt: string;
  customerId: string;
};

export type ChatThreadQuery = {
  clientId: string | null;
  senderId?: string | null;
  group?: string;
  q?: string;
  cursor?: ChatThreadCursor | null;
  limit?: number;
};

export type ChatThreadOrderPreview = {
  id: string;
  number: number;
  ref: string | null;
  total: number;
  currency: string;
  paymentClaimedAt: Date | null;
  paidAmount: number | null;
  paymentMethod: string | null;
  paymentTxnId: string | null;
};

export type ChatThreadItem = {
  id: string;
  customerId: string;
  text: string;
  kind: string;
  handled: boolean;
  receivedAt: Date;
  lastActivityAt: Date;
  mediaId: string | null;
  mediaType: string | null;
  sentStatus?: string | null;
  openCount: number;
  totalCount: number;
  hasButtonTap: boolean;
  hasOrderInquiry: boolean;
  customer: {
    id: string;
    clientId: string;
    name: string;
    phone: string;
    purchases: string | null;
    deletedAt: Date | null;
    client: { name: string };
    orders: ChatThreadOrderPreview[];
  };
  senderId: string | null;
  sender: { label: string } | null;
};

export type ChatThreadGroupCount = {
  key: string;
  label: string;
  labelTa: string;
  count: number;
};

export type ChatThreadPage = {
  items: ChatThreadItem[];
  nextCursor: ChatThreadCursor | null;
  totalAll: number;
  totalFiltered: number;
  openCount: number;
  groups: ChatThreadGroupCount[] | null;
};

type SummaryRow = {
  customer_id: string;
  open_count: number;
};

type RawThreadRow = {
  customer_id: string;
  client_id: string;
  customer_name: string;
  customer_phone: string;
  customer_purchases: string | null;
  customer_deleted_at: Date | null;
  client_name: string;
  last_activity_at: Date;
  last_activity_iso: string;
  open_count: number;
  total_count: number;
  has_button_tap: boolean;
  has_order_inquiry: boolean;
  reply_id: string | null;
  reply_text: string | null;
  reply_kind: string | null;
  reply_at: Date | null;
  media_id: string | null;
  media_type: string | null;
  reply_sender_id: string | null;
  reply_sender_label: string | null;
  msg_id: string | null;
  template_name: string | null;
  msg_status: string | null;
  outbound_at: Date | null;
  msg_sender_id: string | null;
  msg_sender_label: string | null;
  filtered_count: number;
};

export type ChatNumberSummary = {
  id: string;
  label: string;
  displayPhone: string | null;
  openReplies: number;
  openThreads: number;
  threadCount: number;
  lastInboundAt: string | null;
};

/** Per-number thread and unread notification counts for multi-number clients. */
export async function chatNumberCounts(clientId: string | null): Promise<ChatNumberSummary[]> {
  if (!clientId) return [];
  const numbers = await db.whatsAppNumber.findMany({
    where: { clientId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true, label: true, displayPhone: true },
  });
  if (!numbers.length) return [];

  const [replyStats, threadStats] = await Promise.all([
    db.$queryRaw<{ sender_id: string; open_replies: number; open_threads: number; last_inbound_at: Date | null }[]>`
      SELECT
        r."senderId" AS sender_id,
        COUNT(*) FILTER (WHERE r.handled = false)::int AS open_replies,
        COUNT(DISTINCT r."customerId") FILTER (WHERE r.handled = false)::int AS open_threads,
        MAX(r."receivedAt") AS last_inbound_at
      FROM "Reply" r
      JOIN "Customer" c ON c.id = r."customerId"
      WHERE c."clientId" = ${clientId} AND r."senderId" IS NOT NULL
      GROUP BY r."senderId"
    `,
    db.$queryRaw<{ sender_id: string; thread_count: number }[]>`
      SELECT sender_id, COUNT(DISTINCT customer_id)::int AS thread_count
      FROM (
        SELECT r."senderId" AS sender_id, r."customerId" AS customer_id
        FROM "Reply" r
        JOIN "Customer" c ON c.id = r."customerId"
        WHERE c."clientId" = ${clientId} AND r."senderId" IS NOT NULL
        UNION
        SELECT m."senderId" AS sender_id, m."customerId" AS customer_id
        FROM "Message" m
        JOIN "Customer" c ON c.id = m."customerId"
        WHERE c."clientId" = ${clientId} AND m."senderId" IS NOT NULL AND m.status NOT IN ('QUEUED', 'SKIPPED')
      ) pairs
      GROUP BY sender_id
    `,
  ]);

  const replyMap = new Map(replyStats.map((r) => [r.sender_id, r]));
  const threadMap = new Map(threadStats.map((t) => [t.sender_id, t.thread_count]));
  return numbers.map((n) => {
    const r = replyMap.get(n.id);
    return {
      id: n.id,
      label: n.label,
      displayPhone: n.displayPhone,
      openReplies: Number(r?.open_replies ?? 0),
      openThreads: Number(r?.open_threads ?? 0),
      threadCount: Number(threadMap.get(n.id) ?? 0),
      lastInboundAt: r?.last_inbound_at ? new Date(r.last_inbound_at).toISOString() : null,
    };
  });
}

export function clampChatThreadsLimit(limit?: number | null): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return CHAT_THREADS_DEFAULT_LIMIT;
  return Math.min(CHAT_THREADS_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

export function parseChatThreadCursor(
  lastActivityAt: string | null | undefined,
  customerId: string | null | undefined,
): ChatThreadCursor | null {
  if (!lastActivityAt || !customerId) return null;
  const trimmedAt = lastActivityAt.trim();
  const trimmedId = customerId.trim();
  if (!trimmedAt || !trimmedId || trimmedId.length > 128) return null;
  const parsed = Date.parse(trimmedAt);
  if (!Number.isFinite(parsed)) return null;
  return { lastActivityAt: trimmedAt, customerId: trimmedId };
}

function threadQualifyingCte(clientId: string | null, senderId?: string | null): Prisma.Sql {
  const clientFilter = clientId ? Prisma.sql`WHERE c."clientId" = ${clientId}` : Prisma.empty;
  const replySenderCond = senderId ? Prisma.sql`WHERE r."senderId" = ${senderId}` : Prisma.empty;
  const msgSenderCond = senderId ? Prisma.sql`AND m."senderId" = ${senderId}` : Prisma.empty;
  return Prisma.sql`
    WITH scoped_customers AS (
      SELECT c.id, c."clientId"
      FROM "Customer" c
      ${clientFilter}
    ),
    inbound_agg AS (
      SELECT
        r."customerId" AS customer_id,
        MAX(r."receivedAt") AS last_reply_at,
        COUNT(*)::int AS total_count,
        COUNT(*) FILTER (WHERE r.handled = false)::int AS open_count,
        BOOL_OR(r.kind = 'button') AS has_button_tap,
        BOOL_OR(r.kind IN ('button', 'order') OR r.text ~* '(order|buy|need|want|send|price|rate|available|venum|vendum)|வேண்டும்|ஆர்டர்') AS has_order_inquiry
      FROM "Reply" r
      JOIN scoped_customers sc ON sc.id = r."customerId"
      ${replySenderCond}
      GROUP BY r."customerId"
    ),
    latest_inbound AS (
      SELECT DISTINCT ON (r."customerId")
        r."customerId" AS customer_id,
        r.id AS reply_id,
        r.text AS reply_text,
        r.kind AS reply_kind,
        r."receivedAt" AS reply_at,
        r."mediaId" AS media_id,
        r."mediaType" AS media_type,
        r."senderId" AS reply_sender_id,
        wn.label AS reply_sender_label
      FROM "Reply" r
      JOIN scoped_customers sc ON sc.id = r."customerId"
      LEFT JOIN "WhatsAppNumber" wn ON wn.id = r."senderId"
      ${replySenderCond}
      ORDER BY r."customerId", r."receivedAt" DESC, r.id DESC
    ),
    outbound_agg AS (
      SELECT
        m."customerId" AS customer_id,
        MAX(COALESCE(m."sentAt", m."createdAt")) AS last_outbound_at
      FROM "Message" m
      JOIN scoped_customers sc ON sc.id = m."customerId"
      WHERE m.status NOT IN ('QUEUED', 'SKIPPED')
      ${msgSenderCond}
      GROUP BY m."customerId"
    ),
    latest_outbound AS (
      SELECT DISTINCT ON (m."customerId")
        m."customerId" AS customer_id,
        m.id AS msg_id,
        m."templateName" AS template_name,
        m.status::text AS msg_status,
        COALESCE(m."sentAt", m."createdAt") AS outbound_at,
        m."senderId" AS msg_sender_id,
        wn.label AS msg_sender_label
      FROM "Message" m
      JOIN scoped_customers sc ON sc.id = m."customerId"
      LEFT JOIN "WhatsAppNumber" wn ON wn.id = m."senderId"
      WHERE m.status NOT IN ('QUEUED', 'SKIPPED')
      ${msgSenderCond}
      ORDER BY m."customerId", COALESCE(m."sentAt", m."createdAt") DESC, m.id DESC
    ),
    qualifying AS (
      SELECT
        c.id AS customer_id,
        c."clientId" AS client_id,
        c.name AS customer_name,
        c.phone AS customer_phone,
        c.purchases AS customer_purchases,
        c."deletedAt" AS customer_deleted_at,
        cl.name AS client_name,
        GREATEST(
          COALESCE(ia.last_reply_at, '-infinity'::timestamptz),
          COALESCE(oa.last_outbound_at, '-infinity'::timestamptz)
        ) AS last_activity_at,
        COALESCE(ia.open_count, 0)::int AS open_count,
        COALESCE(ia.total_count, 0)::int AS total_count,
        COALESCE(ia.has_button_tap, false) AS has_button_tap,
        COALESCE(ia.has_order_inquiry, false) AS has_order_inquiry,
        li.reply_id,
        li.reply_text,
        li.reply_kind,
        li.reply_at,
        li.media_id,
        li.media_type,
        li.reply_sender_id,
        li.reply_sender_label,
        lo.msg_id,
        lo.template_name,
        lo.msg_status,
        lo.outbound_at,
        lo.msg_sender_id,
        lo.msg_sender_label
      FROM scoped_customers sc
      JOIN "Customer" c ON c.id = sc.id
      JOIN "Client" cl ON cl.id = c."clientId"
      LEFT JOIN inbound_agg ia ON ia.customer_id = c.id
      LEFT JOIN latest_inbound li ON li.customer_id = c.id
      LEFT JOIN outbound_agg oa ON oa.customer_id = c.id
      LEFT JOIN latest_outbound lo ON lo.customer_id = c.id
      WHERE ia.customer_id IS NOT NULL OR oa.customer_id IS NOT NULL
    )
  `;
}

function toChatThreadItem(row: RawThreadRow, ordersByCustomer: Map<string, ChatThreadOrderPreview>): ChatThreadItem {
  const hasReply = Boolean(row.reply_id);
  const openCount = Number(row.open_count ?? 0);
  const replyAt = row.reply_at ? new Date(row.reply_at) : null;
  const outboundAt = row.outbound_at ? new Date(row.outbound_at) : null;
  const lastActivityAt = new Date(row.last_activity_at);

  const showOutboundPreview =
    !hasReply ||
    (openCount === 0 && outboundAt !== null && replyAt !== null && outboundAt.getTime() > replyAt.getTime());

  const unpaid = ordersByCustomer.get(row.customer_id);
  const threadId = row.reply_id ?? row.msg_id ?? row.customer_id;

  return {
    id: threadId,
    customerId: row.customer_id,
    text: showOutboundPreview ? templateLabel(row.template_name ?? "Message") : (row.reply_text ?? ""),
    kind: showOutboundPreview ? "sent" : (row.reply_kind ?? "text"),
    handled: showOutboundPreview ? true : openCount === 0,
    receivedAt: showOutboundPreview ? (outboundAt ?? lastActivityAt) : (replyAt ?? lastActivityAt),
    lastActivityAt,
    mediaId: showOutboundPreview ? null : row.media_id,
    mediaType: showOutboundPreview ? null : row.media_type,
    sentStatus: showOutboundPreview ? row.msg_status : null,
    openCount,
    totalCount: Number(row.total_count ?? 0),
    hasButtonTap: Boolean(row.has_button_tap),
    hasOrderInquiry: Boolean(row.has_order_inquiry),
    customer: {
      id: row.customer_id,
      clientId: row.client_id,
      name: row.customer_name,
      phone: row.customer_phone,
      purchases: row.customer_purchases,
      deletedAt: row.customer_deleted_at ? new Date(row.customer_deleted_at) : null,
      client: { name: row.client_name },
      orders: unpaid ? [unpaid] : [],
    },
    senderId: (showOutboundPreview ? row.msg_sender_id : row.reply_sender_id) ?? null,
    sender: showOutboundPreview
      ? row.msg_sender_label
        ? { label: row.msg_sender_label }
        : null
      : row.reply_sender_label
        ? { label: row.reply_sender_label }
        : null,
  };
}

async function fetchOrdersMap(clientId: string | null, customerIds: string[]): Promise<Map<string, ChatThreadOrderPreview>> {
  const map = new Map<string, ChatThreadOrderPreview>();
  if (!customerIds.length) return map;
  const orders = await db.order.findMany({
    where: {
      customerId: { in: customerIds },
      ...(clientId ? { clientId } : {}),
      paidAt: null,
      status: { in: ["NEW", "CONFIRMED"] },
    },
    orderBy: [{ paymentRequestedAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      customerId: true,
      number: true,
      ref: true,
      total: true,
      currency: true,
      paymentClaimedAt: true,
      paidAmount: true,
      paymentMethod: true,
      paymentTxnId: true,
    },
  });
  for (const order of orders) {
    if (!map.has(order.customerId)) {
      map.set(order.customerId, {
        id: order.id,
        number: order.number,
        ref: order.ref,
        total: order.total,
        currency: order.currency,
        paymentClaimedAt: order.paymentClaimedAt,
        paidAmount: order.paidAmount,
        paymentMethod: order.paymentMethod,
        paymentTxnId: order.paymentTxnId,
      });
    }
  }
  return map;
}

/**
 * Canonical tenant-scoped customer conversation query shared by `/dashboard/replies` and `/api/chats-threads`.
 * Pipeline: Tenant scope -> All qualifying unique customer threads (inbound + non-skipped/non-queued outbound)
 * -> Selected engagement segment filter -> Server search (?q=) -> Keyset cursor (lastActivityAt DESC, customerId DESC)
 * -> LIMIT (default 75, max 100).
 */
export async function listQualifyingChatThreads(query: ChatThreadQuery): Promise<ChatThreadPage> {
  const limit = clampChatThreadsLimit(query.limit);
  const normalizedGroup = groupKey(query.group ?? "");
  const search = (query.q ?? "").trim();
  const digits = /^[\d\s+()-]+$/.test(search) ? search.replace(/\D/g, "") : "";
  const cte = threadQualifyingCte(query.clientId, query.senderId);

  const [historyRead, summaryRows] = await Promise.all([
    query.clientId ? hasCampaignHistory(query.clientId).catch(() => false) : Promise.resolve(false),
    db.$queryRaw<SummaryRow[]>`
      ${cte}
      SELECT customer_id, open_count
      FROM qualifying
    `,
  ]);

  const totalAll = summaryRows.length;
  let openCount = 0;
  const allQualifyingIds: string[] = [];
  for (const row of summaryRows) {
    allQualifyingIds.push(row.customer_id);
    if (Number(row.open_count) > 0) openCount += 1;
  }

  const groupOf = new Map<string, Segment>();
  if (query.clientId && historyRead && allQualifyingIds.length > 0) {
    const rows = await engagementRows(query.clientId, { customerIds: allQualifyingIds });
    for (const row of rows) groupOf.set(row.id, row.segment);
  }

  const groups: ChatThreadGroupCount[] | null =
    groupOf.size > 0
      ? ENGAGEMENT_GROUPS.map((key) => ({
          key,
          label: SEGMENT_LABEL[key].en,
          labelTa: SEGMENT_LABEL[key].ta,
          count: allQualifyingIds.reduce((acc, id) => (groupOf.get(id) === key ? acc + 1 : acc), 0),
        }))
      : null;

  let segmentCustomerIds: string[] | null = null;
  if (normalizedGroup && groups) {
    segmentCustomerIds = allQualifyingIds.filter((id) => groupOf.get(id) === normalizedGroup);
    if (segmentCustomerIds.length === 0) {
      return {
        items: [],
        nextCursor: null,
        totalAll,
        totalFiltered: 0,
        openCount,
        groups,
      };
    }
  }

  const segmentClause =
    segmentCustomerIds !== null ? Prisma.sql`AND q.customer_id = ANY(${segmentCustomerIds}::text[])` : Prisma.empty;

  const searchClause = search
    ? Prisma.sql`AND (
        q.customer_name ILIKE ${`%${search}%`}
        OR COALESCE(q.reply_text, '') ILIKE ${`%${search}%`}
        OR COALESCE(q.template_name, '') ILIKE ${`%${search}%`}
        OR REPLACE(COALESCE(q.template_name, ''), '_', ' ') ILIKE ${`%${search}%`}
        ${digits.length >= 2 ? Prisma.sql`OR q.customer_phone LIKE ${`%${digits}%`}` : Prisma.empty}
      )`
    : Prisma.empty;

  const cursorClause = query.cursor
    ? Prisma.sql`AND (
        f.last_activity_at < ${query.cursor.lastActivityAt}::timestamptz
        OR (
          f.last_activity_at = ${query.cursor.lastActivityAt}::timestamptz
          AND f.customer_id < ${query.cursor.customerId}
        )
      )`
    : Prisma.empty;

  const rows = await db.$queryRaw<RawThreadRow[]>`
    ${cte},
    filtered AS (
      SELECT
        q.*,
        TO_CHAR(q.last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_activity_iso
      FROM qualifying q
      WHERE 1 = 1
      ${segmentClause}
      ${searchClause}
    ),
    counted AS (
      SELECT f.*, COUNT(*) OVER()::int AS filtered_count
      FROM filtered f
    )
    SELECT *
    FROM counted f
    WHERE 1 = 1
    ${cursorClause}
    ORDER BY f.last_activity_at DESC, f.customer_id DESC
    LIMIT ${limit + 1}
  `;

  let totalFiltered = rows.length > 0 ? Number(rows[0].filtered_count) : 0;
  if (rows.length === 0 && query.cursor) {
    const countRows = await db.$queryRaw<{ cnt: number }[]>`
      ${cte},
      filtered AS (
        SELECT q.customer_id
        FROM qualifying q
        WHERE 1 = 1
        ${segmentClause}
        ${searchClause}
      )
      SELECT COUNT(*)::int AS cnt FROM filtered
    `;
    totalFiltered = Number(countRows[0]?.cnt ?? 0);
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const ordersMap = await fetchOrdersMap(
    query.clientId,
    pageRows.map((r) => r.customer_id),
  );
  const items = pageRows.map((r) => toChatThreadItem(r, ordersMap));
  const lastRow = pageRows[pageRows.length - 1];

  return {
    items,
    nextCursor: hasMore && lastRow ? { lastActivityAt: lastRow.last_activity_iso, customerId: lastRow.customer_id } : null,
    totalAll,
    totalFiltered,
    openCount,
    groups,
  };
}

/**
 * Resolves a deep-linked customer (`?r=<customerId | replyId | messageId>`) even when older than page 1.
 * Strictly tenant-scoped to `clientId` when non-null.
 */
export async function getChatThreadByPick(clientId: string | null, pick: string, senderId?: string | null): Promise<ChatThreadItem | null> {
  const trimmed = pick.trim();
  if (!trimmed) return null;

  let customerId = trimmed;
  const customerHit = await db.customer.findFirst({
    where: { id: trimmed, ...(clientId ? { clientId } : {}) },
    select: { id: true },
  });
  if (!customerHit) {
    const [replyHit, messageHit] = await Promise.all([
      db.reply.findFirst({
        where: { id: trimmed, ...(clientId ? { customer: { clientId } } : {}) },
        select: { customerId: true },
      }),
      db.message.findFirst({
        where: { id: trimmed, ...(clientId ? { customer: { clientId } } : {}), status: { notIn: ["QUEUED", "SKIPPED"] } },
        select: { customerId: true },
      }),
    ]);
    const resolved = replyHit?.customerId ?? messageHit?.customerId;
    if (!resolved) return null;
    customerId = resolved;
  }

  const cte = threadQualifyingCte(clientId, senderId);
  const rows = await db.$queryRaw<RawThreadRow[]>`
    ${cte}
    SELECT
      q.*,
      TO_CHAR(q.last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_activity_iso,
      1::int AS filtered_count
    FROM qualifying q
    WHERE q.customer_id = ${customerId}
    LIMIT 1
  `;
  if (!rows.length) return null;
  const ordersMap = await fetchOrdersMap(clientId, [customerId]);
  return toChatThreadItem(rows[0], ordersMap);
}
