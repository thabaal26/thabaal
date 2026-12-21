import { orderRef } from "@/lib/order-ref";
import { T } from "../portal-ui";
import { ChevronRight } from "@/components/icons";
import type { Metadata } from "next";
import Link from "@/components/intent-link";
import { Alert3D, Bell3D, Inbox3D, Phone3D, ShoppingBag3D } from "@/components/icons-3d";
import { ScrollReveal, StaggerGroup, StaggerItem } from "@/components/motion";
import { Badge, Card, EmptyState, FilterChips, type HeaderTone, IconCube, PageHeader, Stat } from "@/components/ui";
import { cn } from "@/lib/cn";
import { db } from "@/lib/db";
import { daysAgo, fmtDate, fmtNumber } from "@/lib/format";
import { formatPhone } from "@/lib/phone";
import { getScope, owned, ownedMessages } from "@/lib/session";
import { plainError } from "@/lib/plain-error";
import { codesOf, PAUSING_KINDS } from "@/lib/meta-errors";
import { getActiveMetaPaymentPauses, type ActiveMetaPaymentPause } from "@/lib/meta-payment";
import { HELD_CODES } from "@/lib/held";
import { planGate } from "@/app/dashboard/plan-lock";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

type NotificationRow = {
  id: string;
  type: "reply" | "order" | "call" | "alert" | "payment";
  title: string;
  customerName?: string;
  phone?: string;
  description: string;
  date: Date;
  href: string;
  unread: boolean;
  urgent?: boolean;
};

const TABS = [
  { key: "", label: "All" },
  { key: "unread", label: "Unread" },
  { key: "orders", label: "Orders" },
  { key: "replies", label: "Replies" },
  { key: "calls", label: "Calls" },
  { key: "alerts", label: "Alerts" },
] as const;

/** One 3D icon cube, tone and action word per kind, so the list can be scanned before it's read. */
const KIND: Record<NotificationRow["type"], { icon: typeof ShoppingBag3D; tone: HeaderTone; action: string }> = {
  order: { icon: ShoppingBag3D, tone: "info", action: "View order" },
  reply: { icon: Inbox3D, tone: "brand", action: "Reply" },
  call: { icon: Phone3D, tone: "violet", action: "View call" },
  alert: { icon: Alert3D, tone: "rose", action: "View log" },
  payment: { icon: ShoppingBag3D, tone: "amber", action: "Check payment" },
};

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<{ show?: string }>;
}) {
  const locked = await planGate();
  if (locked) return locked;
  const sp = await searchParams;
  const show = typeof sp.show === "string" ? sp.show : "";

  const scope = await getScope();
  const mine = owned(scope);
  const myMessages = ownedMessages(scope);
  const oneDayAgo = daysAgo(1);

  // Everything that needs someone lives here (Home no longer repeats these as banners).
  const [claims, refundsDue, heldToday, paused, blocked, settings, metaPaymentPauses] = await Promise.all([
    // A customer says they paid (or WhatsApp showed a payment bubble Meta can't read): check the money, then confirm.
    db.order.findMany({
      where: { ...mine, paidAt: null, paymentClaimedAt: { not: null }, status: { not: "CANCELLED" } },
      include: { customer: { select: { name: true, phone: true } } },
      orderBy: { paymentClaimedAt: "desc" },
      take: 20,
    }).catch(() => []),
    db.order.count({ where: { ...mine, status: "CANCELLED", refundedAt: null, OR: [{ paidAt: { not: null } }, { paidAmount: { gt: 0 } }] } }).catch(() => 0),
    db.message.count({ where: { ...myMessages, status: "FAILED", failedAt: { gte: oneDayAgo }, errorCode: { in: HELD_CODES } } }).catch(() => 0),
    db.message.findFirst({
      where: { ...myMessages, status: "QUEUED", OR: [{ errorCode: { in: codesOf(PAUSING_KINDS) } }, { errorCode: { gte: 200, lte: 299 } }] },
      orderBy: { createdAt: "desc" },
      select: { error: true, createdAt: true, run: { select: { campaign: { select: { id: true, name: true } } } } },
    }).catch(() => null),
    db.campaign.findMany({
      where: { ...mine, active: true, template: { status: { in: ["PAUSED", "DISABLED", "REJECTED"] } } },
      select: { id: true, name: true, updatedAt: true, template: { select: { status: true } } },
    }).catch(() => []),
    scope.isAdmin ? db.setting.findUnique({ where: { id: 1 }, select: { lastDispatchAt: true } }).catch(() => null) : null,
    scope.clientId ? getActiveMetaPaymentPauses(scope.clientId).catch(() => [] as ActiveMetaPaymentPause[]) : Promise.resolve([] as ActiveMetaPaymentPause[]),
  ]);

  const [replies, orders, calls, failures] = await Promise.all([
    db.reply.findMany({
      where: { customer: { ...mine, chatArchivedAt: null } },
      include: { customer: { select: { id: true, name: true, phone: true } } },
      orderBy: { receivedAt: "desc" },
      take: 40,
    }),
    db.order.findMany({
      where: mine,
      include: { customer: { select: { id: true, name: true, phone: true, location: true } } },
      orderBy: { createdAt: "desc" },
      take: 40,
    }).catch(() => []),
    db.call.findMany({
      where: { ...mine, startedAt: { gte: oneDayAgo } },
      include: { customer: { select: { id: true, name: true } } },
      orderBy: { startedAt: "desc" },
      take: 20,
    }).catch(() => []),
    db.message.findMany({
      where: { status: "FAILED", failedAt: { gte: oneDayAgo }, customer: { ...mine, chatArchivedAt: null } },
      include: { customer: { select: { id: true, name: true } } },
      orderBy: { failedAt: "desc" },
      take: 10,
    }),
  ]);

  const items: NotificationRow[] = [];

  for (const r of replies) {
    items.push({
      id: `reply-${r.id}`,
      type: "reply",
      title: `Customer reply from ${r.customer.name}`,
      customerName: r.customer.name,
      phone: r.customer.phone,
      description: r.text || (r.kind ? `Sent a ${r.kind}` : "Customer responded to WhatsApp message"),
      date: r.receivedAt,
      href: `/dashboard/replies?r=${r.customerId}`,
      unread: !r.handled,
    });
  }

  for (const o of orders) {
    const isNew = o.status === "NEW";
    const isPaid = o.status === "PAID";
    items.push({
      id: `order-${o.id}`,
      type: "order",
      title: `Order #${orderRef(o)} (${o.status.toLowerCase()}): ${o.customer.name}`,
      customerName: o.customer.name,
      phone: o.customer.phone,
      description: `₹${fmtNumber(o.total)} · ${o.customer.location || formatPhone(o.customer.phone)}`,
      date: o.createdAt,
      href: `/dashboard/orders?q=${orderRef(o)}`,
      unread: isNew || isPaid || o.status === "CONFIRMED",
    });
  }

  for (const c of calls) {
    const isRinging = c.status === "RINGING";
    const isMissed = c.status === "MISSED" || c.status === "REJECTED";
    const caller = c.customer?.name || c.callerName || formatPhone(c.fromPhone);
    items.push({
      id: `call-${c.id}`,
      type: "call",
      title: isRinging
        ? `Incoming WhatsApp call from ${caller}`
        : `${c.direction === "INCOMING" ? "Incoming" : "Outgoing"} call: ${caller}`,
      customerName: caller,
      phone: c.fromPhone,
      description: `Status: ${c.status.toLowerCase()}${c.duration ? ` · ${c.duration}s` : ""} · ${formatPhone(c.fromPhone)}`,
      date: c.startedAt,
      href: "/dashboard/calls",
      unread: isRinging || isMissed,
      urgent: isRinging,
    });
  }

  for (const o of claims)
    items.push({
      id: `claim-${o.id}`,
      type: "payment",
      title: `Check payment for #${orderRef(o)}: ${o.customer.name}`,
      customerName: o.customer.name,
      phone: o.customer.phone,
      description: `${o.paymentClaimNote || "Customer says they paid"} · ₹${fmtNumber(o.total)}`,
      date: o.paymentClaimedAt ?? o.createdAt,
      href: `/dashboard/orders?q=${orderRef(o)}`,
      unread: true,
      urgent: true,
    });
  if (refundsDue > 0)
    items.push({
      id: "refunds-due",
      type: "payment",
      title: `${refundsDue} cancelled order${refundsDue === 1 ? "" : "s"} still ${refundsDue === 1 ? "owes" : "owe"} a refund`,
      description: "Record the refund on the order once the money is sent back.",
      date: new Date(),
      href: "/dashboard/orders?show=refund",
      unread: true,
    });
  for (const p of metaPaymentPauses) {
    items.push({
      id: `meta-pay-${p.runId}`,
      type: "alert",
      title: `Campaign "${p.campaignName}" paused: Meta WhatsApp billing or eligibility issue`,
      description: `${p.pausedError} Check Meta Billing Hub, then open the campaign and click Resume.`,
      date: new Date(p.pausedAt),
      href: `/dashboard/campaigns/${p.campaignId}`,
      unread: true,
      urgent: true,
    });
  }
  if (paused)
    items.push({
      id: "sending-paused",
      type: "alert",
      title: "Campaigns are paused: WhatsApp can't send right now",
      description: `${scope.isAdmin ? plainError(paused.error) : "There's a problem with the WhatsApp account setup"}. Queued messages are kept and go out once it's fixed.`,
      date: paused.createdAt,
      href: paused.run ? `/dashboard/campaigns/${paused.run.campaign.id}` : "/dashboard/campaigns",
      unread: true,
      urgent: true,
    });
  for (const c of blocked)
    items.push({
      id: `blocked-${c.id}`,
      type: "alert",
      title: `Campaign "${c.name}" can't send: Meta ${c.template.status === "PAUSED" ? "paused" : c.template.status === "DISABLED" ? "disabled" : "rejected"} its template`,
      description: "Edit the template so it's more useful to customers, or switch the campaign to another approved template.",
      date: c.updatedAt,
      href: `/dashboard/campaigns/${c.id}`,
      unread: true,
      urgent: true,
    });
  if (scope.isAdmin && (!settings?.lastDispatchAt || settings.lastDispatchAt < daysAgo(20 / (24 * 60))))
    items.push({
      id: "scheduler-quiet",
      type: "alert",
      title: `The scheduler hasn't run ${settings?.lastDispatchAt ? `since ${fmtDate(settings.lastDispatchAt, "d MMM, h:mm a")}` : "yet"}`,
      description: 'Scheduled campaigns won\'t start until it does. Check the "Campaign scheduler" workflow in GitHub → Actions.',
      date: settings?.lastDispatchAt ?? new Date(),
      href: "/dashboard/campaigns",
      unread: true,
      urgent: true,
    });
  if (heldToday > 0)
    items.push({
      id: "held-today",
      type: "alert",
      title: `Meta held back ${heldToday} marketing message${heldToday === 1 ? "" : "s"} in the last 24 hours.`,
      description: "Those customers recently got a lot of offers on WhatsApp. Held messages aren't charged. After 24 hours you can send them once more from the campaign page.",
      date: new Date(),
      href: "/dashboard/campaigns",
      unread: false,
    });

  // One failure: one row naming the customer. Several: one summary row (no repeat rows for the same failures).
  if (failures.length > 1) {
    const errorCounts = new Map<string, number>();
    for (const f of failures) {
      const err = plainError(f.error) || "Delivery failed";
      errorCounts.set(err, (errorCounts.get(err) || 0) + 1);
    }
    const errSummary = Array.from(errorCounts.entries())
      .map(([err, count]) => (count > 1 ? `${err} (${count})` : err))
      .join("; ");
    const names = [...new Set(failures.map((f) => f.customer.name))];

    items.push({
      id: `fail-summary-${failures[0].id}`,
      type: "alert",
      title: `${failures.length} message${failures.length === 1 ? "" : "s"} failed in the last 24 hours`,
      description: `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} · ${errSummary}`,
      date: failures[0].failedAt ?? failures[0].createdAt,
      href: "/dashboard/messages?status=FAILED",
      unread: true,
      urgent: true,
    });
  }

  if (failures.length === 1) for (const f of failures) {
    items.push({
      id: `fail-${f.id}`,
      type: "alert",
      title: `Message delivery failed to ${f.customer.name}`,
      customerName: f.customer.name,
      description: plainError(f.error) || "Message send failed",
      date: f.failedAt ?? f.createdAt,
      href: "/dashboard/messages?status=FAILED",
      unread: true,
      urgent: true,
    });
  }

  // Sort descending by date
  items.sort((a, b) => b.date.getTime() - a.date.getTime());

  const unreadCount = items.filter((i) => i.unread).length;
  const orderCount = items.filter((i) => i.type === "order" || i.type === "payment").length;
  const replyCount = items.filter((i) => i.type === "reply").length;
  const callCount = items.filter((i) => i.type === "call").length;
  const alertCount = items.filter((i) => i.type === "alert").length;

  const tabCounts: Record<string, number> = {
    "": items.length,
    unread: unreadCount,
    orders: orderCount,
    replies: replyCount,
    calls: callCount,
    alerts: alertCount,
  };

  const filtered = items.filter((i) => {
    if (show === "unread") return i.unread;
    if (show === "orders") return i.type === "order" || i.type === "payment";
    if (show === "replies") return i.type === "reply";
    if (show === "calls") return i.type === "call";
    if (show === "alerts") return i.type === "alert";
    return true;
  });

  // Grouped by day in the app's time zone, newest first (the list is already sorted).
  const today = fmtDate(new Date(), "yyyy-MM-dd");
  const yesterday = fmtDate(daysAgo(1), "yyyy-MM-dd");
  const days: { key: string; label: string; items: NotificationRow[] }[] = [];
  for (const item of filtered) {
    const key = fmtDate(item.date, "yyyy-MM-dd");
    let group = days.find((d) => d.key === key);
    if (!group) {
      group = { key, label: key === today ? "Today" : key === yesterday ? "Yesterday" : fmtDate(item.date, "EEEE d MMMM"), items: [] };
      days.push(group);
    }
    group.items.push(item);
  }

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Customer replies, orders, WhatsApp calls and delivery problems in one place. Unread items still need someone to act on them."
        tabs={
          <FilterChips
            label="Filter notifications"
            items={TABS.map((t) => ({
              href: t.key ? `/dashboard/notifications?show=${t.key}` : "/dashboard/notifications",
              label: t.label,
              count: fmtNumber(tabCounts[t.key] ?? 0),
              active: (show || "") === t.key,
            }))}
          />
        }
      />

      <StaggerGroup aria-label="Activity summary" className="mb-4 grid grid-cols-2 gap-2.5 sm:mb-5 sm:gap-3.5 min-[1200px]:grid-cols-4">
        <StaggerItem>
          <Stat
            label="Unread items"
            value={fmtNumber(unreadCount)}
            sub={unreadCount > 0 ? "Needs staff action" : "All caught up"}
            icon={<Bell3D className="size-4" />}
            tone={unreadCount > 0 ? "amber" : "brand"}
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Order events"
            value={fmtNumber(orderCount)}
            sub="Recent order activity"
            icon={<ShoppingBag3D className="size-4" />}
            tone="info"
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Customer replies"
            value={fmtNumber(replyCount)}
            sub="Recent WhatsApp messages"
            icon={<Inbox3D className="size-4" />}
            tone="brand"
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Calls & alerts"
            value={fmtNumber(callCount + alertCount)}
            sub={alertCount > 0 ? `${fmtNumber(alertCount)} delivery alerts` : "Last 24 hours"}
            icon={<Phone3D className="size-4" />}
            tone={alertCount > 0 ? "amber" : "violet"}
          />
        </StaggerItem>
      </StaggerGroup>

      {filtered.length > 0 ? (
        <div className="space-y-5">
          {days.map((day) => (
            <ScrollReveal key={day.key}>
              <section aria-labelledby={`day-${day.key}`}>
                <h2 id={`day-${day.key}`} className="mb-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted">
                  <T>{day.label}</T>
                </h2>
                <Card className="card-3d overflow-hidden">
                  <ul className="divide-y divide-line">
                    {day.items.map((item) => {
                      const k = KIND[item.type];
                      return (
                        <li key={item.id} className="group relative flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-subtle sm:items-center sm:px-5">
                          {item.unread && <span aria-hidden className="absolute inset-y-3 left-0 w-[3px] rounded-r-full bg-brand" />}
                          <IconCube tone={k.tone} size="md">
                            <k.icon className="size-[18px]" />
                          </IconCube>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <p className={cn("min-w-0 truncate text-sm", item.unread ? "font-semibold text-ink" : "font-medium text-ink-2")}>
                                <Link href={item.href} className="-my-2.5 inline-block py-2.5 outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-brand sm:my-0 sm:py-0">
                                  {item.title}
                                </Link>
                              </p>
                              {item.urgent && <Badge tone="amber" dot>{item.type === "call" ? "Ringing" : "Needs attention"}</Badge>}
                              {item.unread && <span className="sr-only">(unread)</span>}
                            </div>
                            <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted sm:line-clamp-1">{item.description}</p>
                            <p className="tabular mt-1 text-xs text-muted sm:hidden">
                              {fmtDate(item.date, "h:mm a")}
                              {item.phone && ` · ${formatPhone(item.phone)}`}
                            </p>
                          </div>

                          <div className="hidden shrink-0 text-right sm:block">
                            <p className="tabular text-xs text-muted">{fmtDate(item.date, "h:mm a")}</p>
                            {item.phone && <p className="tabular text-xs text-muted">{formatPhone(item.phone)}</p>}
                          </div>
                          <span className="hidden w-24 shrink-0 items-center justify-end gap-1 text-xs font-medium text-brand-deep md:flex">
                            {k.action} <ChevronRight aria-hidden className="size-3.5 transition-transform group-hover:translate-x-0.5" />
                          </span>
                          <ChevronRight aria-hidden className="mt-2 size-4 shrink-0 text-faint md:hidden" />
                        </li>
                      );
                    })}
                  </ul>
                </Card>
              </section>
            </ScrollReveal>
          ))}
        </div>
      ) : (
        <Card className="card-3d">
          <EmptyState icon={<Bell3D />} title={show === "unread" ? "You're all caught up" : "Nothing here yet"}>
            {show === "unread" ? "Every reply, order and alert has been handled." : "New replies, orders, calls and delivery problems will show up here."}
          </EmptyState>
        </Card>
      )}
    </>
  );
}
