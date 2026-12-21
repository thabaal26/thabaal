"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  BellRing,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  Info,
  MessageCircle,
  MoreVertical,
  PauseCircle,
  Phone,
  Play,
  ReceiptText,
  RotateCcw,
  RotateCw,
  ShoppingBag,
  SlidersHorizontal,
  Trash2,
  User,
} from "@/components/icons";
import Link from "@/components/intent-link";
import { Conversation, type ConversationEntry } from "@/components/conversation";
import { toastResult } from "@/components/toast";
import type { ChatArchiveState } from "@/lib/chat-archive-shared";
import type { ChatArchiveLabelCount, ChatNumberSummary, ChatThreadView } from "@/lib/chat-threads";
import { cn } from "@/lib/cn";
import type { CustomField } from "@/lib/custom-fields";
import { fmtDate, fmtNumber } from "@/lib/format";
import { formatPhone } from "@/lib/phone";
import { unarchiveChatAction } from "./actions/archive-chat";
import { sendCatalogue } from "../actions/catalog";
import { handleAllReplies, setReplyHandled } from "../actions/replies";
import { pauseChatReplies, resumeBotFromHandoffAction, resumeChatReplies } from "../actions/automation";
import { ArchiveChatModal, ArchiveTrayIcon } from "./archive-chat-modal";
import { InlineReplyBox, type QuoteReplyTarget } from "./inline-reply-box";
import { Avatar, ChatList, type ChatListItem } from "./chat-list";
import { ChatDetailsPanel, type EditableCustomerProfile } from "./chat-details-panel";
import { TemplatePickerModal, type ChatNumberOption, type ChatTemplateOption } from "./template-picker-modal";
import { PAction } from "../portal-ui";
import { RecordPaymentSheet } from "../orders/payment-ui";
import { paymentRef } from "@/lib/plain-error";
import { useLanguage } from "@/lib/i18n/context";

export type InboxReply = {
  id: string;
  customerId?: string;
  text: string;
  kind: string;
  handled: boolean;
  receivedAt: Date | string;
  mediaId: string | null;
  mediaType: string | null;
  /** Our message's status, on a chat we started (kind "sent"). */
  sentStatus?: string | null;
  openCount?: number;
  totalCount?: number;
  hasButtonTap?: boolean;
  hasOrderInquiry?: boolean;
  customer: {
    id: string;
    name: string;
    phone: string;
    purchases: string | null;
    deletedAt?: Date | string | null;
    chatArchive?: ChatArchiveState | null;
    client: { name: string };
    orders?: {
      id: string;
      number: number;
      ref: string | null;
      total: number;
      currency: string;
      paymentClaimedAt?: Date | string | null;
      paidAmount?: number | null;
      paymentMethod?: string | null;
      paymentTxnId?: string | null;
    }[];
  };
  senderId?: string | null;
  sender: { label: string } | null;
};

/** What the contact info panel shows and allows editing for the open chat's customer. */
export type ChatProfile = EditableCustomerProfile;

export type ChatFilter = { key: string; label: string; labelTa: string; count: number };

const money = (n: number, currency = "INR") =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: 2 }).format(n);

const orderRef = (o: { number: number; ref?: string | null }) => o.ref ?? `RG-${o.number}`;

function replyWindowEnd(lastReplyAt: Date | string | undefined) {
  if (!lastReplyAt) return null;
  const end = new Date(new Date(lastReplyAt).getTime() + 24 * 3_600_000);
  return end.getTime() > Date.now() ? end : null;
}

/** Formats preview text cleanly for message snippets in the chat list. */
const preview = (r: InboxReply, isTamil = false) => {
  const t = r.text.trim();
  if (/^\[UPI payment \/ WhatsApp card\]$/i.test(t)) {
    return isTamil ? "💬 WhatsApp அட்டை" : "WhatsApp interactive card";
  }
  if (/^Location:\s*/i.test(t)) {
    return isTamil ? "📍 இருப்பிடம்" : "📍 Shared location";
  }
  if (/^Shared contact:\s*/i.test(t)) {
    return isTamil ? "👤 தொடர்பு பகிர்வு" : "👤 Shared contact";
  }
  return (
    t ||
    (r.mediaType === "image"
      ? isTamil ? "📷 புகைப்படம்" : "📷 Photo"
      : r.mediaType === "audio"
        ? isTamil ? "🎤 குரல் பதிவு" : "🎤 Voice note"
        : r.mediaType === "video"
          ? isTamil ? "📹 வீடியோ" : "📹 Video"
          : r.mediaType === "sticker"
            ? isTamil ? "ஸ்டிக்கர்" : "Sticker"
            : r.mediaType
              ? isTamil ? "📄 கோப்பு" : "📄 File"
              : isTamil ? "செய்தி" : "Message")
  );
};

/** Formats window remaining hours and minutes for WhatsApp 24h pill. */
function formatWindowPill(lastReplyAt: Date | string | undefined, isTamil = false) {
  const end = replyWindowEnd(lastReplyAt);
  if (!end) return null;
  const diffMs = end.getTime() - Date.now();
  if (diffMs <= 0) return null;
  const hours = Math.floor(diffMs / 3600000);
  const mins = Math.floor((diffMs % 3600000) / 60000);
  if (isTamil) {
    return hours > 0 ? `${hours} மணி ${mins} நிமிடம்` : `${mins} நிமிடம்`;
  }
  return hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
}

/** Live countdown hook that ticks every 30 seconds for accurate WhatsApp window display. */
function useWindowCountdown(lastInboundAt: Date | string | undefined, isTamil = false) {
  const [pill, setPill] = useState<string | null>(null);
  useEffect(() => {
    const tick = () => setPill(formatWindowPill(lastInboundAt, isTamil));
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 30000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [lastInboundAt, isTamil]);
  return pill;
}

/** Formats purchase frequency (e.g., "bought 3 times"). */
function formatPurchasesCount(p: string | null | undefined, isTamil = false): string {
  if (!p) return isTamil ? "புதிய வாடிக்கையாளர்" : "New customer";
  const count = (p.match(/,/g) || []).length + 1;
  return isTamil ? `${count} முறை வாங்கியுள்ளார்` : `bought ${count} time${count === 1 ? "" : "s"}`;
}

/** Closes a popup menu on Escape or a click outside it. */
function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open, close, ref]);
}

const ic = { width: 17, height: 17 };

/**
 * Chats in WhatsApp's own layout: the chat list on the left, the open chat beside it (header, bubbles on the
 * wallpaper, composer at the bottom), and the editable contact info panel on the right.
 */
export function ReplyInbox({
  replies,
  selectedId,
  thread,
  profile,
  total,
  totalFiltered,
  nextCursor: initialNextCursor = null,
  initialSearch = "",
  view = "active",
  archiveLabel = "",
  archivedCount: initialArchivedCount = 0,
  archivedOpenCount = 0,
  archivedLabels = [],
  group = "",
  groups = null,
  openCount,
  opened,
  canOperate,
  canManage = false,
  templates = [],
  numbers = [],
  initialSender = "",
  initialNumberCounts = [],
  regions = [],
  customFields = [],
  defaultImageUrl = null,
  tenantTimezone,
}: {
  replies: InboxReply[];
  selectedId?: string;
  thread: ConversationEntry[];
  profile?: ChatProfile | null;
  total: number;
  totalFiltered?: number;
  nextCursor?: { lastActivityAt: string; customerId: string } | null;
  initialSearch?: string;
  view?: ChatThreadView;
  archiveLabel?: string;
  archivedCount?: number;
  archivedOpenCount?: number;
  archivedLabels?: ChatArchiveLabelCount[];
  group?: string;
  groups?: ChatFilter[] | null;
  openCount: number;
  opened?: boolean;
  canOperate: boolean;
  canManage?: boolean;
  showClient?: boolean;
  templates?: ChatTemplateOption[];
  numbers?: ChatNumberOption[];
  initialSender?: string;
  initialNumberCounts?: ChatNumberSummary[];
  regions?: string[];
  customFields?: CustomField[];
  defaultImageUrl?: string | null;
  tenantTimezone?: string;
}) {
  const router = useRouter();
  const { isTamil } = useLanguage();
  const [isSyncing, setIsSyncing] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [mobileView, setMobileView] = useState<"list" | "chat">(opened ? "chat" : "list");
  const [paying, setPaying] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [quoteTarget, setQuoteTarget] = useState<QuoteReplyTarget | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [listMenuOpen, setListMenuOpen] = useState(false);
  const [numMenuOpen, setNumMenuOpen] = useState(false);
  const [senderFilter, setSenderFilter] = useState(initialSender);
  const [numberCounts, setNumberCounts] = useState<ChatNumberSummary[]>(initialNumberCounts);
  const [items, setItems] = useState<InboxReply[]>(replies);
  const [cursor, setCursor] = useState<{ lastActivityAt: string; customerId: string } | null>(initialNextCursor);
  const [totalAllState, setTotalAllState] = useState(total);
  const [groupsState, setGroupsState] = useState<ChatFilter[] | null>(groups);
  const [openCountState, setOpenCountState] = useState(openCount);
  const [totalMatching, setTotalMatching] = useState<number>(totalFiltered ?? replies.length);
  const [archivedCountState, setArchivedCountState] = useState<number>(initialArchivedCount);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchQuery, setSearchQuery] = useState(initialSearch);
  const [archiveModal, setArchiveModal] = useState<{
    mode: "archive" | "edit";
    customer: { id: string; name: string; phone: string; updatedAt?: string };
    initialState?: ChatArchiveState | null;
  } | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const groupRowRef = useRef<HTMLDivElement>(null);
  const listMenuRef = useRef<HTMLDivElement>(null);
  const numMenuRef = useRef<HTMLDivElement>(null);
  const searchReqRef = useRef(0);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closeListMenu = useCallback(() => setListMenuOpen(false), []);
  const closeNumMenu = useCallback(() => setNumMenuOpen(false), []);
  useDismiss(menuOpen, closeMenu, menuRef);
  useDismiss(listMenuOpen, closeListMenu, listMenuRef);
  useDismiss(numMenuOpen, closeNumMenu, numMenuRef);

  useEffect(() => {
    setItems(replies);
    setCursor(initialNextCursor ?? null);
    setTotalMatching(totalFiltered ?? replies.length);
    setArchivedCountState(initialArchivedCount);
    setTotalAllState(total);
    setGroupsState(groups);
    setOpenCountState(openCount);
    setSenderFilter(initialSender);
    setNumberCounts(initialNumberCounts);
  }, [replies, initialNextCursor, totalFiltered, total, groups, openCount, initialArchivedCount, initialSender, initialNumberCounts]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const initialTrimmed = initialSearch.trim();
    if (!cursor && items.length >= totalMatching && trimmed === initialTrimmed && senderFilter === initialSender) return;
    if (trimmed === initialTrimmed && senderFilter === initialSender && items === replies) return;
    const reqId = ++searchReqRef.current;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams();
        if (view === "archived") {
          params.set("view", "archived");
          if (archiveLabel) params.set("archiveLabel", archiveLabel);
        } else if (group) {
          params.set("group", group);
        }
        if (trimmed) params.set("q", trimmed);
        if (senderFilter) params.set("sender", senderFilter);
        const res = await fetch(`/api/chats-threads?${params.toString()}`, { cache: "no-store" });
        if (!res.ok || reqId !== searchReqRef.current) return;
        const data = (await res.json()) as {
          items: InboxReply[];
          nextCursor: { lastActivityAt: string; customerId: string } | null;
          totalFiltered: number;
          totalAll: number;
          openCount: number;
          groups: ChatFilter[] | null;
          numberCounts?: ChatNumberSummary[];
        };
        if (reqId !== searchReqRef.current) return;
        setItems(data.items);
        setCursor(data.nextCursor);
        setTotalMatching(data.totalFiltered);
        if (typeof data.totalAll === "number") setTotalAllState(data.totalAll);
        if (typeof data.openCount === "number") setOpenCountState(data.openCount);
        if (data.groups !== undefined) setGroupsState(data.groups);
        if (data.numberCounts) setNumberCounts(data.numberCounts);
      } catch {
        // Keep currently loaded rows on transient failure
      }
    }, 220);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, group, view, archiveLabel, senderFilter]);

  const handleLoadMore = useCallback(async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({
        cursorLastActivityAt: cursor.lastActivityAt,
        cursorCustomerId: cursor.customerId,
      });
      if (view === "archived") {
        params.set("view", "archived");
        if (archiveLabel) params.set("archiveLabel", archiveLabel);
      } else if (group) {
        params.set("group", group);
      }
      if (searchQuery.trim()) params.set("q", searchQuery.trim());
      if (senderFilter) params.set("sender", senderFilter);
      const res = await fetch(`/api/chats-threads?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        items: InboxReply[];
        nextCursor: { lastActivityAt: string; customerId: string } | null;
        totalFiltered: number;
      };
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.customer.id));
        const next = [...prev];
        for (const item of data.items) {
          if (!seen.has(item.customer.id)) {
            seen.add(item.customer.id);
            next.push(item);
          }
        }
        return next;
      });
      setCursor(data.nextCursor);
      setTotalMatching(data.totalFiltered);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, group, view, archiveLabel, searchQuery, senderFilter]);

  const selected =
    items.find((x) => x.id === selectedId || x.customer.id === selectedId) ??
    replies.find((x) => x.id === selectedId || x.customer.id === selectedId) ??
    items[0] ??
    replies[0];
  // Clear quote target when switching chats
  useEffect(() => {
    setQuoteTarget(null);
  }, [selected?.customer.id]);

  // A chat we started (a campaign) has no message from them: no 24-hour window until they write.
  const latestInboundAt = thread.find((e) => e.type === "in")?.at ?? (selected?.kind === "sent" ? undefined : selected?.receivedAt);
  const windowTimeRemaining = useWindowCountdown(latestInboundAt, isTamil);
  const windowOpen = Boolean(replyWindowEnd(latestInboundAt));
  const buildReplyUrl = useCallback(
    (opts: { group?: string; tag?: string; viewMode?: ChatThreadView; customerId?: string; sender?: string }) => {
      const targetView = opts.viewMode ?? view;
      const sp = new URLSearchParams();
      if (targetView === "archived") {
        sp.set("view", "archived");
        if (opts.tag) sp.set("tag", opts.tag);
      } else if (opts.group) {
        sp.set("group", opts.group);
      }
      if (opts.sender) sp.set("sender", opts.sender);
      if (searchQuery.trim()) sp.set("q", searchQuery.trim());
      if (opts.customerId) sp.set("r", opts.customerId);
      const qs = sp.toString();
      return qs ? `/dashboard/replies?${qs}` : "/dashboard/replies";
    },
    [view, searchQuery],
  );
  const listHref = (g: string) =>
    view === "archived"
      ? buildReplyUrl({ viewMode: "archived", tag: g, sender: senderFilter })
      : buildReplyUrl({ viewMode: "active", group: g, sender: senderFilter });
  const hrefFor = useCallback(
    (customerId: string) =>
      buildReplyUrl({
        group: view === "active" ? group : "",
        tag: view === "archived" ? archiveLabel : "",
        customerId,
        sender: senderFilter,
      }),
    [buildReplyUrl, view, group, archiveLabel, senderFilter],
  );
  const handleSelectNumber = (nextSenderId: string) => {
    setNumMenuOpen(false);
    if (nextSenderId === senderFilter) return;
    setSenderFilter(nextSenderId);
    router.push(
      buildReplyUrl({
        group: view === "active" ? group : "",
        tag: view === "archived" ? archiveLabel : "",
        sender: nextSenderId,
      }),
      { scroll: false },
    );
  };

  const numberChoices = numberCounts.length > 0
    ? numberCounts
    : numbers.map((n) => ({
        id: n.id,
        label: n.label,
        displayPhone: n.displayPhone ?? null,
        openReplies: 0,
        openThreads: 0,
        threadCount: 0,
        lastInboundAt: null,
      }));
  const activeNumberSummary = senderFilter ? numberChoices.find((n) => n.id === senderFilter) ?? null : null;
  const otherUnread = senderFilter ? numberChoices.filter((n) => n.id !== senderFilter && n.openReplies > 0) : [];
  const totalOpenAcrossNumbers = numberChoices.reduce((s, n) => s + n.openReplies, 0);
  const selectedSenderSummary = selected
    ? numberChoices.find((n) => n.id === (senderFilter || selected.senderId || numberChoices[0]?.id)) ?? null
    : null;
  const activeSenderId = selectedSenderSummary?.id ?? (senderFilter || null);
  const activeSenderLabel = numberChoices.length > 1 && selectedSenderSummary
    ? `${selectedSenderSummary.label}${selectedSenderSummary.displayPhone ? ` · ${selectedSenderSummary.displayPhone}` : ""}`
    : null;
  const unpaidOrder = (r: InboxReply) => r.customer.orders?.[0] ?? null;

  const currentUnpaid = selected ? unpaidOrder(selected) : null;
  const claimed = Boolean(currentUnpaid?.paymentClaimedAt);
  const currentPurchasesSubtitle = selected
    ? currentUnpaid && claimed
      ? isTamil
        ? `பணம் செலுத்தியதாகக் கூறுகிறார் ₹${Math.round(currentUnpaid.total).toLocaleString("en-IN")} · UPI-ல் சரிபார்க்கவும்`
        : `Says paid ₹${Math.round(currentUnpaid.total).toLocaleString("en-IN")} · check your UPI app, then confirm`
      : currentUnpaid
        ? isTamil
          ? `நிலுவை ₹${Math.round(currentUnpaid.total).toLocaleString("en-IN")} · ${formatPurchasesCount(selected.customer.purchases, isTamil)}`
          : `Unpaid ₹${Math.round(currentUnpaid.total).toLocaleString("en-IN")} · ${formatPurchasesCount(selected.customer.purchases)}`
        : `${formatPhone(selected.customer.phone)} · ${formatPurchasesCount(selected.customer.purchases, isTamil)}`
    : "";

  const refreshChats = useCallback(() => {
    setIsSyncing(true);
    router.refresh();
    setTimeout(() => setIsSyncing(false), 800);
  }, [router]);

  const openArchiveModalFor = useCallback(
    (customerId: string, mode: "archive" | "edit" = "archive") => {
      const target = items.find((x) => x.customer.id === customerId) ?? (selected?.customer.id === customerId ? selected : null);
      if (!target) return;
      const isSelectedProfile = profile?.id === customerId;
      const archiveState = target.customer.chatArchive ?? (isSelectedProfile ? profile.chatArchive ?? null : null);
      setArchiveModal({
        mode: archiveState ? "edit" : mode,
        customer: {
          id: target.customer.id,
          name: target.customer.name,
          phone: target.customer.phone,
          updatedAt: isSelectedProfile ? profile.updatedAt : undefined,
        },
        initialState: archiveState,
      });
    },
    [items, selected, profile],
  );

  const handleQuickRestore = useCallback(
    async (customerId: string) => {
      if (restoringId) return;
      setRestoringId(customerId);
      try {
        const res = await unarchiveChatAction({
          customerId,
          expectedUpdatedAt: profile?.id === customerId ? profile.updatedAt : undefined,
        });
        toastResult({ ok: res.ok, message: res.message });
        if (res.ok) {
          const remaining = items.filter((x) => x.customer.id !== customerId);
          setItems(remaining);
          setTotalMatching((c) => Math.max(0, c - 1));
          setArchivedCountState((c) => Math.max(0, c - 1));
          if (selected?.customer.id === customerId) {
            const next = remaining[0];
            router.replace(next ? hrefFor(next.customer.id) : "/dashboard/replies");
          }
          router.refresh();
        }
      } finally {
        setRestoringId(null);
      }
    },
    [restoringId, profile, items, selected?.customer.id, router, hrefFor],
  );

  const handleArchiveModalCompleted = useCallback(
    (result: {
      action: "archived" | "updated" | "restored";
      customerId: string;
      archive: ChatArchiveState | null;
    }) => {
      if (result.action === "archived") {
        const remaining = view === "active" ? items.filter((x) => x.customer.id !== result.customerId) : items;
        if (view === "active") {
          setItems(remaining);
          setTotalMatching((c) => Math.max(0, c - 1));
        }
        setArchivedCountState((c) => c + 1);
        if (view === "active" && selected?.customer.id === result.customerId) {
          const next = remaining[0];
          router.replace(next ? hrefFor(next.customer.id) : "/dashboard/replies");
        }
        router.refresh();
        return;
      }
      if (result.action === "restored") {
        const remaining = view === "archived" ? items.filter((x) => x.customer.id !== result.customerId) : items;
        if (view === "archived") {
          setItems(remaining);
          setTotalMatching((c) => Math.max(0, c - 1));
        }
        setArchivedCountState((c) => Math.max(0, c - 1));
        if (view === "archived" && selected?.customer.id === result.customerId) {
          const next = remaining[0];
          router.replace(next ? hrefFor(next.customer.id) : "/dashboard/replies");
        }
        router.refresh();
        return;
      }
      setItems((prev) =>
        prev.map((x) =>
          x.customer.id === result.customerId
            ? { ...x, customer: { ...x.customer, chatArchive: result.archive } }
            : x,
        ),
      );
      router.refresh();
    },
    [view, items, selected?.customer.id, router, hrefFor],
  );

  const stampRef = useRef<string | null>(null);
  useEffect(() => {
    let stop = false;
    const check = async () => {
      if (document.visibilityState === "hidden" || isTyping) return;
      try {
        const res = await fetch("/api/chats-live", { cache: "no-store" });
        if (!res.ok || stop) return;
        const { v } = (await res.json()) as { v: string };
        if (stop || isTyping) return;
        if (stampRef.current !== null && v !== stampRef.current) refreshChats();
        stampRef.current = v;
      } catch {
        // retry on next tick
      }
    };
    void check();
    const interval = setInterval(check, 6000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isTyping, refreshChats]);

  useEffect(() => {
    if (mobileView !== "chat" || !window.matchMedia("(max-width: 900px)").matches) return;
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = before;
    };
  }, [mobileView]);

  useEffect(() => {
    if (!infoOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !menuOpen && setInfoOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [infoOpen, menuOpen]);

  const chatListItems: ChatListItem[] = items.map((r) => {
    const uo = unpaidOrder(r);
    return {
      id: r.id,
      customerId: r.customer.id,
      name: r.customer.name,
      phone: r.customer.phone,
      timeStr: fmtDate(new Date(r.receivedAt), "h:mm a"),
      previewText: preview(r, isTamil),
      isButton: r.kind === "button",
      isSent: r.kind === "sent",
      sentStatus: r.sentStatus ?? null,
      openCount: r.openCount ?? (r.handled ? 0 : 1),
      handled: r.handled,
      unpaidLabel: uo ? (isTamil ? `நிலுவை ${money(uo.total, uo.currency)}` : `Unpaid ${money(uo.total, uo.currency)}`) : null,
      archiveLabel: view === "archived" ? (r.customer.chatArchive?.label ?? null) : null,
      senderLabel: r.sender?.label ?? null,
      href: hrefFor(r.customer.id),
    };
  });

  useEffect(() => {
    const row = groupRowRef.current;
    if (!row) return;
    const mark = () => {
      const more = row.scrollWidth - row.clientWidth;
      const start = row.scrollLeft > 2;
      const end = more - row.scrollLeft > 2;
      row.dataset.fade = start && end ? "both" : start ? "start" : end ? "end" : "";
    };
    const picked = row.querySelector<HTMLElement>("[aria-current=true]");
    if (picked) {
      const at = picked.getBoundingClientRect().left - row.getBoundingClientRect().left + row.scrollLeft;
      row.scrollLeft = Math.max(0, at - (row.clientWidth - picked.offsetWidth) / 2);
    }
    mark();
    row.addEventListener("scroll", mark, { passive: true });
    const ro = new ResizeObserver(mark);
    ro.observe(row);
    return () => {
      row.removeEventListener("scroll", mark);
      ro.disconnect();
    };
  }, [group, groupsState, view, archiveLabel, archivedLabels]);

  const groupChips =
    view === "archived" ? (
      archivedLabels.length > 0 ? (
        <div ref={groupRowRef} className="wa-filters wa-groups" role="group" aria-label={isTamil ? "காப்பக டேக்குகள்" : "Archive labels"} data-testid="archive-label-filters">
          <Link href={listHref("")} className="wa-f" data-group="all" aria-current={!archiveLabel ? "true" : undefined} scroll={false}>
            {isTamil ? "அனைத்தும்" : "All"} <small>{fmtNumber(archivedCountState)}</small>
          </Link>
          {archivedLabels.map((lbl) => {
            const activeTag = archiveLabel.toLowerCase() === lbl.label.toLowerCase();
            return (
              <Link
                key={lbl.label}
                href={listHref(activeTag ? "" : lbl.label)}
                className="wa-f"
                aria-current={activeTag ? "true" : undefined}
                scroll={false}
              >
                {lbl.label} <small>{fmtNumber(lbl.count)}</small>
              </Link>
            );
          })}
        </div>
      ) : null
    ) : groupsState ? (
      <div ref={groupRowRef} className="wa-filters wa-groups" role="group" aria-label={isTamil ? "குழு வாரியாக" : "By group"} data-testid="chat-groups">
        <Link href={listHref("")} className="wa-f" data-group="all" aria-current={!group ? "true" : undefined} scroll={false}>
          {isTamil ? "அனைத்தும்" : "All"} <small>{fmtNumber(totalAllState)}</small>
        </Link>
        {groupsState.map((g) => (
          <Link
            key={g.key}
            href={listHref(group === g.key ? "" : g.key)}
            className="wa-f"
            data-group={g.key}
            aria-current={group === g.key ? "true" : undefined}
            scroll={false}
          >
            {isTamil ? g.labelTa : g.label} <small>{fmtNumber(g.count)}</small>
          </Link>
        ))}
      </div>
    ) : null;

  const archivedTopRow =
    view === "active" && archivedCountState > 0 ? (
      <Link
        href={buildReplyUrl({ viewMode: "archived", sender: senderFilter })}
        className="wa-arch-entry"
        data-testid="archived-chats-entry"
        scroll={false}
      >
        <span className="wa-arch-av">
          <ArchiveTrayIcon className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-[15px] font-semibold text-ink">
              {isTamil ? "காப்பகம்" : "Archived"}
            </span>
            {archivedOpenCount > 0 && (
              <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                {archivedOpenCount} {isTamil ? "புதியது" : "unread"}
              </span>
            )}
          </span>
          <span className="block truncate text-xs text-muted">
            {isTamil ? "செயலில் இருந்து மறைக்கப்பட்டது" : "Removed from Active Chats"}
          </span>
        </span>
        <span className="wa-arch-count" data-testid="archived-chats-count">
          {fmtNumber(archivedCountState)}
        </span>
      </Link>
    ) : view === "archived" ? (
      <div className="wa-arch-note" data-testid="archived-view-banner">
        {isTamil
          ? "இந்த உரையாடல்கள் Active Chats-ல் வராது. நீங்கள் தொடர்ந்து மெசேஜ் அனுப்பலாம்; பகுப்பாய்வு விலக்கு ஆன் செய்யப்பட்டுள்ளதால் கணக்குகள் பாதிக்கப்படாது."
          : "You can still message archived contacts here. Chats stay out of Active Chats, Reports & Campaigns unless restored or toggled off."}
      </div>
    ) : null;

  const createOrderHref = selected ? `/dashboard/orders?${new URLSearchParams({ new: "1", phone: selected.customer.phone })}` : "/dashboard/orders?new=1";
  const handledAction = selected ? (
    <PAction action={setReplyHandled.bind(null, selected.id, !selected.handled)} className="wa-qc">
      {selected.handled ? (
        <>
          <RotateCcw aria-hidden className="ic" style={ic} /> {isTamil ? "மீண்டும் திற" : "Reopen chat"}
        </>
      ) : (
        <>
          <CheckCheck aria-hidden className="ic" style={ic} /> {isTamil ? "பார்த்ததாகக் குறி" : "Mark handled"}
        </>
      )}
    </PAction>
  ) : null;
  const paidButton =
    currentUnpaid && canOperate ? (
      <button type="button" className={cn("wa-qc", claimed && "on")} onClick={() => setPaying(true)} title={`${orderRef(currentUnpaid)} · ${money(currentUnpaid.total, currentUnpaid.currency)}`}>
        <CheckCircle2 aria-hidden className="ic" style={ic} />{" "}
        {claimed ? (isTamil ? "பணம் வந்தது, உறுதிசெய்" : "Payment received: confirm") : isTamil ? "ஆர்டருக்கு பணம் வந்தது" : "Mark order paid"}
      </button>
    ) : null;

  return (
    <div className={cn("wa-app", infoOpen && selected && "info")} data-view={mobileView}>
      {/* Left: the chat list */}
      <aside className="wa-list" aria-label={isTamil ? "உரையாடல் பட்டியல்" : "Chat list"}>
        <div className="wa-lh">
          {view === "archived" && (
            <Link
              href={buildReplyUrl({ viewMode: "active", sender: senderFilter })}
              className="wa-ib"
              data-testid="back-to-active-chats"
              aria-label={isTamil ? "செயலில் உள்ள உரையாடல்களுக்குத் திரும்பு" : "Back to Active Chats"}
              title={isTamil ? "Active Chats-க்கு திரும்பு" : "Back to Active Chats"}
            >
              <ArrowLeft aria-hidden className="ic" />
            </Link>
          )}
          <h2>
            {view === "archived"
              ? isTamil
                ? "காப்பகம்"
                : "Archived"
              : isTamil
                ? "உரையாடல்கள்"
                : "Chats"}{" "}
            <small className="muted" style={{ fontSize: 13, fontWeight: 600 }}>({fmtNumber(totalMatching)})</small>
          </h2>
          <span className="wa-live" data-busy={isSyncing} title={isTamil ? "பட்டியல் சில வினாடிகளுக்கு ஒருமுறை தானாக புதுப்பிக்கப்படும்" : "The list refreshes on its own every few seconds"}>
            <i aria-hidden /> {isSyncing ? (isTamil ? "இணைக்கிறது…" : "Syncing…") : isTamil ? "நேரலை" : "Live"}
          </span>
          <button type="button" className="wa-ib" onClick={refreshChats} disabled={isSyncing} aria-label={isTamil ? "புதுப்பிக்க" : "Refresh chats"} title={isTamil ? "புதுப்பிக்க" : "Refresh chats"}>
            <RotateCw aria-hidden className="ic" />
          </button>
          {((canOperate && openCountState > 0) || archivedCountState > 0) && (
            <div ref={listMenuRef} style={{ position: "relative" }}>
              <button type="button" className="wa-ib" aria-label={isTamil ? "மேலும்" : "More chat list options"} aria-haspopup="menu" aria-expanded={listMenuOpen} onClick={() => setListMenuOpen((v) => !v)}>
                <MoreVertical aria-hidden className="ic" />
              </button>
              <div className="wa-menu" role="menu" hidden={!listMenuOpen} style={{ right: 0, top: "calc(100% + 4px)" }} onClick={() => setListMenuOpen(false)}>
                {view === "active" && archivedCountState > 0 && (
                  <Link role="menuitem" href={buildReplyUrl({ viewMode: "archived", sender: senderFilter })}>
                    <ArchiveTrayIcon className="ic size-4" />{" "}
                    {isTamil ? `காப்பக உரையாடல்கள் (${archivedCountState})` : `Archived chats (${archivedCountState})`}
                  </Link>
                )}
                {view === "archived" && (
                  <Link role="menuitem" href={buildReplyUrl({ viewMode: "active", sender: senderFilter })}>
                    <ArrowLeft aria-hidden className="ic" /> {isTamil ? "Active Chats-க்கு செல்" : "Back to Active Chats"}
                  </Link>
                )}
                {canOperate && openCountState > 0 && (
                  <PAction action={handleAllReplies} className="wa-mi" confirm="Mark every open customer conversation as handled?">
                    <CheckCheck aria-hidden className="ic" /> {isTamil ? "அனைத்தையும் முடிந்ததாகக் குறி" : "Mark all handled"}
                  </PAction>
                )}
              </div>
            </div>
          )}
        </div>
        {numberChoices.length > 1 && (
          <div className="wa-numbar" data-testid="chat-number-bar">
            <div ref={numMenuRef} className="wa-numdd">
              <button
                type="button"
                className="wa-numbtn"
                data-testid="chat-number-dropdown"
                aria-haspopup="listbox"
                aria-expanded={numMenuOpen}
                aria-label={isTamil ? "WhatsApp எண்ணை தேர்வு செய்க" : "Filter chats by WhatsApp number"}
                onClick={() => setNumMenuOpen((v) => !v)}
              >
                <Phone aria-hidden className="ic" style={{ width: 15, height: 15, color: "var(--muted)", flex: "none" }} />
                <span className="wa-numbtn-label">
                  {activeNumberSummary
                    ? `${activeNumberSummary.label}${activeNumberSummary.displayPhone ? ` · ${activeNumberSummary.displayPhone}` : ""}`
                    : isTamil
                      ? `அனைத்து எண்களும் (${numberChoices.length})`
                      : `All numbers (${numberChoices.length})`}
                </span>
                {(activeNumberSummary ? activeNumberSummary.openReplies : totalOpenAcrossNumbers) > 0 && (
                  <span className="wa-badge" title={isTamil ? "படிக்காத செய்திகள்" : "Unread replies"}>
                    {activeNumberSummary ? activeNumberSummary.openReplies : totalOpenAcrossNumbers}
                  </span>
                )}
                <ChevronDown aria-hidden className="ic" style={{ width: 15, height: 15, color: "var(--muted)", flex: "none" }} />
              </button>
              <div className="wa-num-pop" role="listbox" hidden={!numMenuOpen} aria-label={isTamil ? "WhatsApp எண்கள்" : "WhatsApp numbers"}>
                <button
                  type="button"
                  role="option"
                  aria-selected={!senderFilter}
                  data-sender-opt="all"
                  className="wa-num-opt"
                  onClick={() => handleSelectNumber("")}
                >
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <div>{isTamil ? "அனைத்து எண்களும்" : "All numbers"}</div>
                    <div className="wa-num-opt-meta">
                      {numberChoices.length} {isTamil ? "எண்கள் இணைக்கப்பட்டுள்ளன" : "numbers connected"}
                    </div>
                  </span>
                  {totalOpenAcrossNumbers > 0 && <span className="wa-badge">{totalOpenAcrossNumbers}</span>}
                  {!senderFilter && <Check aria-hidden className="ic" style={{ width: 15, height: 15, color: "var(--brand)" }} />}
                </button>
                {numberChoices.map((n) => {
                  const chosen = senderFilter === n.id;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      role="option"
                      aria-selected={chosen}
                      data-sender-opt={n.id}
                      className="wa-num-opt"
                      onClick={() => handleSelectNumber(n.id)}
                    >
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <div>{n.label}</div>
                        <div className="wa-num-opt-meta">
                          {n.displayPhone || "—"} · {n.threadCount} {isTamil ? "உரையாடல்கள்" : n.threadCount === 1 ? "chat" : "chats"}
                        </div>
                      </span>
                      {n.openReplies > 0 && (
                        <span className="wa-badge" aria-label={`${n.openReplies} unread`}>
                          {n.openReplies}
                        </span>
                      )}
                      {chosen && <Check aria-hidden className="ic" style={{ width: 15, height: 15, color: "var(--brand)" }} />}
                    </button>
                  );
                })}
              </div>
            </div>
            {otherUnread.length > 0 && (
              <button
                type="button"
                className="wa-num-alert"
                data-testid="other-number-alert"
                title={isTamil ? `${otherUnread[0].label}-ல் படிக்காத செய்தி உள்ளது — மாற கிளிக் செய்க` : `Unread message on ${otherUnread[0].label} — click to switch`}
                onClick={() => handleSelectNumber(otherUnread[0].id)}
              >
                <BellRing aria-hidden className="ic" style={{ width: 13, height: 13 }} />
                <span>
                  {otherUnread[0].label}: {otherUnread[0].openReplies}
                </span>
              </button>
            )}
          </div>
        )}
        <ChatList
          items={chatListItems}
          selectedCustomerId={selected?.customer.id}
          onSelectCustomer={() => setMobileView("chat")}
          filters={groupChips || undefined}
          topRow={archivedTopRow}
          view={view}
          canOperate={canOperate}
          onRequestArchive={(customerId) => openArchiveModalFor(customerId, "archive")}
          onRequestUnarchive={(customerId) => void handleQuickRestore(customerId)}
          searchValue={searchQuery}
          onSearchChange={setSearchQuery}
          hasMore={Boolean(cursor)}
          loadingMore={loadingMore}
          remainingCount={Math.max(0, totalMatching - items.length)}
          onLoadMore={handleLoadMore}
          showSenderBadge={numberChoices.length > 1 && !senderFilter}
        />
      </aside>

      {/* Middle: the open chat */}
      {selected ? (
        <section className="wa-chat" aria-label={isTamil ? `${selected.customer.name} உடனான உரையாடல்` : `Conversation with ${selected.customer.name}`}>
          <header className="wa-ch">
            <button type="button" className="wa-ib wa-back" onClick={() => setMobileView("list")} aria-label={isTamil ? "அனைத்து உரையாடல்கள்" : "All chats"}>
              <ArrowLeft aria-hidden className="ic" />
            </button>
            <button type="button" className="wa-who" onClick={() => setInfoOpen((v) => !v)} aria-expanded={infoOpen} title={isTamil ? "வாடிக்கையாளர் விவரம்" : "Contact info"}>
              <Avatar name={selected.customer.name} seed={selected.customer.id} size="sm" />
              <span>
                <h2 data-data>{selected.customer.name}</h2>
                <p className={claimed ? "claim" : undefined}>{currentPurchasesSubtitle}</p>
              </span>
            </button>
            {(selected.customer.chatArchive ?? (profile?.id === selected.customer.id ? profile.chatArchive : null)) ? (
              (() => {
                const activeArch = selected.customer.chatArchive ?? (profile?.id === selected.customer.id ? profile.chatArchive : null)!;
                return (
                  <>
                    <button
                      type="button"
                      className="wa-arch-pill cursor-pointer"
                      data-testid="edit-archive-settings"
                      onClick={() => canOperate && openArchiveModalFor(selected.customer.id, "edit")}
                      aria-label={isTamil ? "காப்பக அமைப்புகள்" : "Archive settings"}
                      title={
                        activeArch.excludeFromAnalytics
                          ? "Archived chat · Click to edit label or exclusion settings"
                          : "Archived chat · Click to edit settings"
                      }
                    >
                      <ArchiveTrayIcon className="size-3.5 shrink-0" />
                      <span className="max-w-[104px] truncate" data-testid="archived-chat-pill">{activeArch.label}</span>
                      {canOperate && <SlidersHorizontal className="size-3 shrink-0 opacity-75" aria-hidden />}
                    </button>
                    {canOperate && (
                      <button
                        type="button"
                        className="wa-ch-act restore"
                        data-testid="header-restore-chat"
                        disabled={restoringId === selected.customer.id}
                        onClick={() => void handleQuickRestore(selected.customer.id)}
                        title={isTamil ? "மீண்டும் Active Chats-க்கு மீட்டெடு" : "Restore chat to Active Chats"}
                      >
                        <RotateCcw className="size-3.5 shrink-0" aria-hidden />
                        <span className="wa-ch-act-lbl">{isTamil ? "மீட்டெடு" : "Restore"}</span>
                      </button>
                    )}
                  </>
                );
              })()
            ) : (profile?.isArchived || selected.customer.deletedAt) ? (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900 border border-amber-300"
                title={isTamil ? "நீக்கப்பட்ட வாடிக்கையாளர் தொடர்பு" : "Removed Customer Contact — Replies permitted within 24h service window"}
              >
                {isTamil ? "நீக்கப்பட்ட தொடர்பு" : "Removed Customer Contact"}
              </span>
            ) : null}
            {numberChoices.length > 1 && selectedSenderSummary && (
              <span
                className="wa-via-chip wa-win"
                data-testid="active-chat-via"
                style={{ background: "var(--wa-in)", color: "var(--fg)", border: "1px solid var(--line)" }}
                title={isTamil ? `இந்த உரையாடல் ${selectedSenderSummary.label} எண் வழியாக நடக்கிறது` : `Conversation active on ${selectedSenderSummary.label}${selectedSenderSummary.displayPhone ? ` (${selectedSenderSummary.displayPhone})` : ""}`}
              >
                <Phone aria-hidden className="ic" style={{ width: 12, height: 12, color: "var(--muted)" }} />
                {selectedSenderSummary.label}
              </span>
            )}
            {windowOpen ? (
              <span className="wa-win" title={isTamil ? "வாடிக்கையாளர் எழுதியதிலிருந்து 24 மணி நேரம் இலவசமாக பதிலளிக்கலாம்" : "You can reply free for 24 hours after the customer writes"}>
                {isTamil ? "இலவச பதில்" : "Free replies"}
                {windowTimeRemaining ? ` · ${windowTimeRemaining}` : ""}
              </span>
            ) : (
              <span className="wa-win closed">{isTamil ? "இலவச பதில் நேரம் முடிந்தது" : "Free replies closed"}</span>
            )}
            {profile?.automation.paused && (
              <span
                className="wa-auto"
                data-testid="auto-paused"
                title={
                  profile.automation.until
                    ? `${isTamil ? "தானியங்கி பதில்கள் நிறுத்தம்" : "Automatic replies off"} · ${fmtDate(profile.automation.until, "d MMM, h:mm a", tenantTimezone)}`
                    : isTamil ? "நீங்கள் மீண்டும் தொடங்கும் வரை" : "Until you resume them"
                }
              >
                {isTamil ? "தானியங்கி பதில் நிறுத்தம்" : "Auto replies paused"}
              </span>
            )}
            <Link className="wa-ib" href={`/dashboard/customers/${selected.customer.id}#call`} aria-label={isTamil ? "அழைக்க" : "Call"} title={isTamil ? "அழைக்க" : "Call"}>
              <Phone aria-hidden className="ic" />
            </Link>
            {canOperate && !(selected.customer.chatArchive ?? (profile?.id === selected.customer.id ? profile.chatArchive : null)) && (
              <button
                type="button"
                className="wa-ib"
                data-testid="header-archive-chat"
                aria-label={isTamil ? "சாட்டை நீக்கு / காப்பகப்படுத்து" : "Archive / remove chat"}
                title={isTamil ? "சாட்டை நீக்கு / காப்பகப்படுத்து" : "Archive / remove chat"}
                onClick={() => openArchiveModalFor(selected.customer.id, "archive")}
              >
                <Trash2 aria-hidden className="ic" />
              </button>
            )}
            <div ref={menuRef} style={{ position: "static" }}>
              <button type="button" className="wa-ib" aria-label={isTamil ? "மேலும்" : "More chat options"} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
                <MoreVertical aria-hidden className="ic" />
              </button>
              <div className="wa-menu" role="menu" hidden={!menuOpen} onClick={() => setMenuOpen(false)}>
                <button type="button" role="menuitem" onClick={() => setInfoOpen(true)}>
                  <Info aria-hidden className="ic" /> {isTamil ? "வாடிக்கையாளர் விவரம்" : "Contact info"}
                </button>
                <Link role="menuitem" href={`/dashboard/customers/${selected.customer.id}`}>
                  <User aria-hidden className="ic" /> {isTamil ? "விவரக்குறிப்பு" : "Profile"}
                </Link>
                {canOperate && (
                  <>
                    <hr />
                    <PAction action={setReplyHandled.bind(null, selected.id, !selected.handled)} className="wa-mi">
                      {selected.handled ? <RotateCcw aria-hidden className="ic" /> : <CheckCheck aria-hidden className="ic" />}{" "}
                      {selected.handled ? (isTamil ? "மீண்டும் திற" : "Reopen chat") : isTamil ? "பார்த்ததாகக் குறி" : "Mark handled"}
                    </PAction>
                    {profile?.automation.paused ? (
                      <PAction action={resumeChatReplies.bind(null, selected.customer.id)} className="wa-mi">
                        <Play aria-hidden className="ic" /> {isTamil ? "தானியங்கி பதில்களைத் தொடங்கு" : "Resume automatic replies"}
                      </PAction>
                    ) : (
                      <PAction action={pauseChatReplies.bind(null, selected.customer.id)} className="wa-mi">
                        <PauseCircle aria-hidden className="ic" /> {isTamil ? "தானியங்கி பதில்களை நிறுத்து" : "Pause automatic replies"}
                      </PAction>
                    )}
                    {windowOpen && (
                      <PAction action={sendCatalogue.bind(null, selected.customer.id, activeSenderId)} className="wa-mi">
                        <ShoppingBag aria-hidden className="ic" /> {isTamil ? "பொருட்கள் பட்டியல் அனுப்பு" : "Send catalogue"}
                      </PAction>
                    )}
                    <Link
                      role="menuitem"
                      href={`/dashboard/customers/${selected.customer.id}#reply`}
                      onClick={(e) => {
                        e.preventDefault();
                        setTemplatePickerOpen(true);
                      }}
                    >
                      <MessageCircle aria-hidden className="ic" /> {isTamil ? "டெம்ப்ளேட் அனுப்பு" : "Send template"}
                    </Link>
                    <Link role="menuitem" href={createOrderHref}>
                      <ReceiptText aria-hidden className="ic" /> {isTamil ? "ஆர்டர் உருவாக்கு" : "Create order"}
                    </Link>
                    {(selected.customer.chatArchive ?? (profile?.id === selected.customer.id ? profile.chatArchive : null)) ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="menu-edit-archive"
                          onClick={() => openArchiveModalFor(selected.customer.id, "edit")}
                        >
                          <SlidersHorizontal aria-hidden className="ic" />{" "}
                          {isTamil ? "காப்பக அமைப்புகள்" : "Archive settings"}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          data-testid="menu-restore-chat"
                          onClick={() => void handleQuickRestore(selected.customer.id)}
                        >
                          <RotateCcw aria-hidden className="ic" />{" "}
                          {isTamil ? "Active Chats-க்கு மீட்டெடு" : "Restore chat"}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="menu-archive-chat"
                        onClick={() => openArchiveModalFor(selected.customer.id, "archive")}
                      >
                        <Trash2 aria-hidden className="ic" />{" "}
                        {isTamil ? "சாட்டை நீக்கு / காப்பகப்படுத்து" : "Archive / Delete chat"}
                      </button>
                    )}
                  </>
                )}
                <hr />
                <button type="button" role="menuitem" onClick={refreshChats}>
                  <RotateCw aria-hidden className="ic" /> {isTamil ? "புதுப்பிக்க" : "Refresh"}
                </button>
              </div>
            </div>
          </header>

          <div className="wa-body">
            <Conversation
              entries={thread}
              plain
              skin="wa"
              className="min-h-0 flex-1"
              onReplySelect={canOperate && windowOpen ? (target) => setQuoteTarget(target) : undefined}
            />
          </div>

          {profile?.automation.handoffContext && (profile.automation.paused || profile.automation.handoffContext.resumable) && (
            <div
              role="region"
              aria-label="Automation handoff context"
              className="border-t border-line bg-sunken/70 px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="pill warn">
                    {isTamil ? "பாட் ஒப்படைத்தது" : "Bot handed off"} · {profile.automation.handoffContext.flowName}
                  </span>
                  {profile.automation.handoffContext.attachmentCount > 0 && (
                    <span className="pill info">
                      {profile.automation.handoffContext.attachmentCount}{" "}
                      {isTamil ? "கோப்பு(கள்) பெறப்பட்டன" : "file(s) received"}
                    </span>
                  )}
                </div>
                {Object.keys(profile.automation.handoffContext.collectedFields).length > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-ink">
                    {Object.entries(profile.automation.handoffContext.collectedFields).map(([k, f]) => (
                      <span key={k} className="rounded bg-card px-2 py-0.5 border border-line">
                        <b>{f.label}:</b> {f.value}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {canOperate && !selected.customer.deletedAt && !profile.optedOut && (
                <PAction action={resumeBotFromHandoffAction.bind(null, selected.customer.id)} className="sm primary">
                  <Play aria-hidden className="ic" /> {isTamil ? "பாட்டை மீண்டும் இயக்கு" : "Resume Bot"}
                </PAction>
              )}
            </div>
          )}

          {canOperate ? (
            <InlineReplyBox
              key={`${selected.customer.id}:${activeSenderId ?? "default"}`}
              customerId={selected.customer.id}
              replyId={selected.id}
              replyHandled={selected.handled}
              windowOpen={windowOpen}
              windowLeft={windowTimeRemaining}
              createOrderHref={createOrderHref}
              onTypingChange={setIsTyping}
              onOpenTemplatePicker={() => setTemplatePickerOpen(true)}
              quoteTarget={quoteTarget}
              onClearQuote={() => setQuoteTarget(null)}
              activeSenderId={activeSenderId}
              activeSenderLabel={activeSenderLabel}
              actions={
                <>
                  {windowOpen && (
                    <PAction action={sendCatalogue.bind(null, selected.customer.id, activeSenderId)} className="wa-qc" title={isTamil ? "பொருட்கள் பட்டியலை வாடிக்கையாளருக்கு அனுப்பும்" : "Sends your product list to the customer"}>
                      <ShoppingBag aria-hidden className="ic" style={ic} /> {isTamil ? "பொருட்கள் அனுப்பு" : "Send products"}
                    </PAction>
                  )}
                  {handledAction}
                </>
              }
            />
          ) : null}
        </section>
      ) : (
        <section className="wa-chat" aria-label={isTamil ? "உரையாடல்" : "Conversation"}>
          <div className="wa-body">
            <div className="wa-pick">
              <div>
                {view === "archived" ? (
                  <>
                    <b>{isTamil ? "காப்பகப்படுத்தப்பட்ட உரையாடல்கள் இல்லை" : "No archived chats"}</b>
                    <p>
                      {isTamil
                        ? "தேவையற்ற அல்லது டெஸ்ட் உரையாடல்களை Active Chats-ல் இருந்து காப்பகப்படுத்தும்போது அவை இங்கே வரும்."
                        : "When you archive test or completed conversations from Active Chats, they appear here."}
                    </p>
                    <Link href="/dashboard/replies" className="btn sm mt-3 inline-flex items-center gap-1.5">
                      <ArrowLeft className="size-3.5" aria-hidden /> {isTamil ? "Active Chats-க்கு செல்" : "Back to Active Chats"}
                    </Link>
                  </>
                ) : (
                  <>
                    <b>{group ? (isTamil ? "இந்தக் குழுவில் உரையாடல் இல்லை" : "No chats in this group") : isTamil ? "இன்னும் பதில்கள் இல்லை" : "No replies yet"}</b>
                    {isTamil
                      ? "வாடிக்கையாளர்கள் பதில் எழுதும்போது அல்லது பட்டனைத் தட்டும்போது, அவர்களின் உரையாடல் இங்கே வரும்."
                      : "When customers tap “Order now” or write back after a campaign, each customer’s conversation appears here."}
                  </>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Right: contact info + inline profile editor */}
      {infoOpen && selected && profile && (
        <ChatDetailsPanel
          key={selected.customer.id + profile.updatedAt}
          customer={profile}
          clientName={selected.customer.client.name}
          regions={regions}
          customFields={customFields}
          canOperate={canOperate}
          canManage={canManage}
          createOrderHref={createOrderHref}
          onClose={() => setInfoOpen(false)}
          unpaidOrderCard={
            currentUnpaid ? (
              <div className="wa-sec">
                <h4>{isTamil ? "நிலுவை ஆர்டர்" : "Unpaid order"}</h4>
                <ul>
                  <li>
                    <span>{orderRef(currentUnpaid)}</span>
                    <b>{money(Math.max(0, currentUnpaid.total - (currentUnpaid.paidAmount ?? 0)), currentUnpaid.currency)}</b>
                  </li>
                </ul>
                {paidButton && <div style={{ marginTop: 10 }}>{paidButton}</div>}
              </div>
            ) : null
          }
          recentOffersSummary={<CampaignSummary thread={thread} isTamil={isTamil} />}
        />
      )}

      {selected && (
        <TemplatePickerModal
          open={templatePickerOpen}
          onClose={() => setTemplatePickerOpen(false)}
          customer={{
            id: selected.customer.id,
            name: selected.customer.name,
            phone: selected.customer.phone,
            location: profile?.location ?? null,
            region: profile?.region ?? null,
            purchases: selected.customer.purchases ?? null,
            extra: profile?.extra,
          }}
          templates={templates}
          numbers={numbers}
          defaultSenderId={activeSenderId}
          canSend={canManage}
          blockedReason={
            profile?.optedOut
              ? "This customer opted out of messages."
              : profile?.unreachable
                ? "WhatsApp says this number can't receive messages."
                : null
          }
          defaultImageUrl={defaultImageUrl}
        />
      )}

      {paying && currentUnpaid && selected && (
        <RecordPaymentSheet
          open
          onClose={() => setPaying(false)}
          id={currentUnpaid.id}
          who={selected.customer.name}
          due={Math.max(0, currentUnpaid.total - (currentUnpaid.paidAmount ?? 0))}
          received={currentUnpaid.paidAmount ?? 0}
          cod={currentUnpaid.paymentMethod === "cod"}
          reference={paymentRef(currentUnpaid.paymentTxnId)}
        />
      )}

      <ArchiveChatModal
        open={Boolean(archiveModal)}
        mode={archiveModal?.mode ?? "archive"}
        customer={archiveModal?.customer ?? null}
        initialState={archiveModal?.initialState ?? null}
        onClose={() => setArchiveModal(null)}
        onCompleted={handleArchiveModalCompleted}
      />
    </div>
  );
}

/** Offers this customer got lately (from the messages shown), and how many they read. */
function CampaignSummary({ thread, isTamil }: { thread: ConversationEntry[]; isTamil: boolean }) {
  const offers = thread.filter((e): e is Extract<ConversationEntry, { type: "out" }> => e.type === "out" && Boolean(e.campaign));
  if (!offers.length) return null;
  const read = offers.filter((e) => e.status === "READ").length;
  const latest = [...new Set(offers.map((e) => e.campaign as string))].slice(0, 3);
  return (
    <div className="wa-sec">
      <h4>{isTamil ? "சமீபத்திய ஆஃபர்கள்" : "Recent offers"}</h4>
      <p style={{ fontSize: 14, marginBottom: 8 }}>
        {isTamil ? `${offers.length} அனுப்பப்பட்டது · ${read} படித்தார்` : `${offers.length} sent · ${read} read`}
      </p>
      <ul>
        {latest.map((c) => (
          <li key={c}>
            <span>{c}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
