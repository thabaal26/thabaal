import type { Metadata } from "next";
import { campaignResults, type CampaignResult } from "@/lib/business-reports";
import { db } from "@/lib/db";
import { fmtDate } from "@/lib/format";
import { templateLabel } from "@/lib/plain-error";
import { computeNextRun, DAYS } from "@/lib/schedule";
import { getScope, owned } from "@/lib/session";
import { INDIA_GST_RATE, RATES, spendSummary } from "@/lib/spend";
import { resolveEffectiveSender } from "@/lib/senders";
import { buildMarketingGapPolicy } from "@/lib/marketing-gap";
import { alreadyReachedWhere, campaignAudienceWhere, offerSkipWhere } from "@/lib/audiences";
import { readPaySettings, waPayOn } from "@/lib/pay-settings";
import { Automations } from "./automations";
import { CampaignsDashboard, type CampaignItem } from "./campaigns-dashboard";
import { planGate } from "@/app/dashboard/plan-lock";
import { limitSummary } from "@/lib/limit-summary";
import { getMetaAccountInfo } from "@/lib/meta-balance";
import { withAnalyticsEligibleCustomer, withCampaignEligibleCustomer } from "@/lib/chat-archive";
import { countPaymentRecoverableMessages, META_PAYMENT_PAUSE_REASON } from "@/lib/meta-payment";
import { MetaLimitCard } from "./meta-limit-card";
import { MultiNumberOpportunities } from "./multi-number-opportunities";
import { getMultiNumberOpportunities } from "@/lib/previous-campaign-planner";

export const metadata: Metadata = { title: "Campaigns" };
export const dynamic = "force-dynamic";

type State = "scheduled" | "running" | "completed" | "drafts" | "paused";

const LIVE_RUN = ["RUNNING", "WAITING_TEMPLATE", "WAITING_CONNECTION", "WAITING_LIMIT", "WAITING_QUALITY", "WAITING_QUIET", "WAITING_FUNDS"];
const WAITING: Record<string, string> = {
  WAITING_TEMPLATE: "waiting for the template",
  WAITING_CONNECTION: "waiting for WhatsApp",
  WAITING_LIMIT: "waiting: Meta's 24-hour limit reached; carries on by itself",
  WAITING_QUALITY: "paused to protect your number",
  WAITING_QUIET: "waiting for quiet hours to end",
  WAITING_FUNDS: "waiting for a wallet top-up",
};

/** Rupees a delivered marketing message costs, with GST (an estimate, as on WhatsApp costs). */
const PER_MSG = RATES.marketing * (1 + INDIA_GST_RATE);

export default async function CampaignsPage() {
  const locked = await planGate();
  if (locked) return locked;
  const scope = await getScope();
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  // The Meta limit card's figures and actionable multi-number opportunities read alongside the rest.
  const limitRead = limitSummary(scope.clientId);
  limitRead.catch(() => {});
  const opportunitiesRead = scope.clientId && scope.canManage
    ? getMultiNumberOpportunities(scope.clientId).catch(() => [])
    : Promise.resolve([]);
  const [campaigns, audiences, clientData, templates, lapsed, results, monthMsgs, spendInfo, sections] = await Promise.all([
    db.campaign.findMany({
      where: owned(scope),
      include: {
        client: { select: { name: true, billingMode: true, quietFrom: true, quietTo: true, marketingGapHours: true, marketingGapScope: true } },
        template: { select: { id: true, name: true, status: true, category: true, body: true, buttons: true } },
        runs: { orderBy: { startedAt: "desc" }, take: 1 },
        _count: { select: { runs: true } },
      },
      orderBy: [{ active: "desc" }, { nextRunAt: "asc" }],
    }),
    db.customer.groupBy({ by: ["clientId"], where: withCampaignEligibleCustomer({ ...owned(scope), optedOut: false, unreachable: false, deletedAt: null }), _count: true }),
    scope.clientId && scope.canManage
      ? db.client.findUnique({
          where: { id: scope.clientId },
          select: { refillDays: true, refillTemplateId: true, lapsedDays: true, winbackTemplateId: true, paySettings: true, paymentConfig: true },
        })
      : null,
    scope.clientId && scope.canManage
      ? db.template.findMany({
          where: { clientId: scope.clientId, status: "APPROVED", category: { not: "AUTHENTICATION" } },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        })
      : [],
    scope.clientId && scope.canManage
      ? db.customer.count({ where: withCampaignEligibleCustomer({ clientId: scope.clientId, tags: { has: "lapsed" }, optedOut: false, deletedAt: null }) })
      : 0,
    scope.clientId ? campaignResults(scope.clientId, 90) : Promise.resolve([] as CampaignResult[]),
    db.message.groupBy({
      by: ["status"],
      where: {
        createdAt: { gte: monthStart },
        customer: withAnalyticsEligibleCustomer(scope.clientId ? { clientId: scope.clientId } : {}),
      },
      _count: true,
    }),
    scope.clientId ? spendSummary(scope.clientId).catch(() => null) : Promise.resolve(null),
    scope.clientId ? db.client.findUnique({ where: { id: scope.clientId }, select: { disabledSections: true } }) : null,
  ]);

  const reach = (clientId: string) => audiences.find((a) => a.clientId === clientId)?._count ?? 0;
  const byId = new Map(results.map((r) => [r.id, r]));
  const canCreate = scope.canManage && scope.clientId;
  // Every automation here is order-based, so a marketing-only business (Orders off) doesn't get the tab.
  const ordersOn = scope.clientId ? !sections?.disabledSections.includes("orders") : true;

  const stateOf = (c: (typeof campaigns)[number]): State => {
    const last = c.runs[0];
    if (last && last.status === "WAITING_FUNDS" && last.pauseReason === META_PAYMENT_PAUSE_REASON) return "paused";
    if (last && LIVE_RUN.includes(last.status)) return "running";
    if (c.active && (c.nextRunAt || c.scheduleType === "WEEKLY")) return "scheduled";
    if (!c.active && c._count.runs === 0) return "drafts";
    if (c.scheduleType !== "WEEKLY" && last && !c.nextRunAt) return "completed";
    return c.active ? "scheduled" : "paused";
  };

  const when = (c: (typeof campaigns)[number], s: State) => {
    const last = c.runs[0];
    if (last && last.status === "WAITING_FUNDS" && last.pauseReason === META_PAYMENT_PAUSE_REASON) {
      return "Paused · Meta WhatsApp billing or eligibility issue";
    }
    if (s === "running") return `Sending now${WAITING[c.runs[0]?.status] ? ` · ${WAITING[c.runs[0].status]}` : ""}`;
    const next = c.active ? (c.nextRunAt && c.nextRunAt > now ? c.nextRunAt : computeNextRun(c, now)) : null;
    if (next) {
      if (c.scheduleType === "WEEKLY") {
        const days = c.daysOfWeek.length === 7 ? "Every day" : c.daysOfWeek.map((d) => DAYS[d]).join(", ");
        return `${days} · ${fmtDate(next, "h:mm a").toLowerCase()}`;
      }
      return `${fmtDate(next, "EEE d MMM · h:mm a").toLowerCase()}`;
    }
    if (c.runs[0]) return `Ended ${fmtDate(c.runs[0].startedAt, "d MMM")}`;
    return "Not scheduled";
  };

  const rows = campaigns.map((c) => ({ c, s: stateOf(c), r: byId.get(c.id) }));
  const latestRunIds = campaigns.map((c) => c.runs[0]?.id).filter(Boolean) as string[];
  const [recoverableMap, metaAcc] = await Promise.all([
    countPaymentRecoverableMessages(latestRunIds),
    scope.clientId ? getMetaAccountInfo(null, scope.clientId).catch(() => null) : Promise.resolve(null),
  ]);
  const fallbackBillingUrl = metaAcc?.billingUrl || "https://business.facebook.com/latest/billing_hub/accounts/";

  const liveItems: CampaignItem[] = await Promise.all(
    rows.map(async ({ c, s, r }) => {
      const last = c.runs[0];
      const templateButtons: string[] = [];
      if (Array.isArray(c.template.buttons)) {
        for (const b of c.template.buttons as unknown[]) {
          if (b && typeof b === "object" && "text" in b && typeof b.text === "string") {
            templateButtons.push(b.text);
          }
        }
      }

      let targetCount = reach(c.clientId);
      // A scheduled send leaves out, at send time, who got an offer within the gap or was held back by Meta: the
      // card says how many it really goes to.
      let skipped = 0;
      try {
        const isMarketing = c.template.category === "MARKETING";
        const audienceWhereClause = await campaignAudienceWhere(c.clientId, c.audienceTag?.trim() || null, c, { requirePositiveConsent: isMarketing });
        const at = c.nextRunAt && c.nextRunAt > now ? c.nextRunAt : now;
        const senderRes = await resolveEffectiveSender(c.clientId, c.senderId);
        const gapPolicy = buildMarketingGapPolicy({
          scope: c.client.marketingGapScope,
          effectiveSenderId: senderRes.status === "resolved" ? senderRes.number.id : null,
          gapHours: c.client.marketingGapHours,
          evaluatedAt: at,
        });
        const skip =
          s === "scheduled"
            ? [
                ...(c.template.category === "MARKETING" ? [offerSkipWhere(gapPolicy.gapHours, at, gapPolicy)] : []),
                ...(c.scheduleType === "ONCE" && c._count.runs ? [alreadyReachedWhere(c.id, at, c.originCampaignId)] : []),
              ]
            : [];
        // Both counts together; a failure in either falls back as before.
        const [all, held] = await Promise.all([
          db.customer.count({ where: audienceWhereClause }),
          skip.length ? db.customer.count({ where: { AND: [audienceWhereClause, { OR: skip }] } }) : 0,
        ]);
        targetCount = all;
        skipped = held;
      } catch {
        targetCount = reach(c.clientId);
      }

      const spent = r ? r.delivered * PER_MSG : (last ? (last.total ?? 0) * PER_MSG : 0);
      const seenRate = r && r.delivered > 0 ? Math.round((r.read / r.delivered) * 100) : 0;

      let audienceLabel = "All who can be reached";
      if (c.audienceTag) {
        if (c.audienceTag.startsWith("aud:")) {
          audienceLabel = "a saved group";
        } else if (c.audienceTag === "vip") {
          audienceLabel = "vip";
        } else {
          audienceLabel = c.audienceTag;
        }
      }

      const activeRun = s === "running" ? last : null;
      const isMetaPayPaused = Boolean(last && last.status === "WAITING_FUNDS" && last.pauseReason === META_PAYMENT_PAUSE_REASON);
      const recoverablePayCount = last ? (recoverableMap.get(last.id) ?? 0) : 0;
      const upcomingReach = Math.max(0, (targetCount || (last?.total ?? 0)) - skipped);

      return {
        id: c.id,
        n: c.name,
        w: when(c, s),
        tpl: templateLabel(c.template.name),
        s,
        aud: audienceLabel,
        cnt: upcomingReach,
        skip: skipped,
        // Accepted by Meta; failures are counted apart.
        sent: r ? r.sent - r.failed : (last?.total ?? 0),
        read: r?.read,
        seen: seenRate,
        rep: r?.replied ?? 0,
        ord: r?.bought ?? 0,
        sp: Math.round(spent),
        sale: Math.round(r?.revenue ?? 0),
        fail: r?.failed ?? 0,
        est: upcomingReach > 0 ? Math.max(1, Math.round(upcomingReach * PER_MSG)) : 0,
        body: c.template.body ?? "",
        buttons: templateButtons.length > 0 ? templateButtons : ["Order now"],
        isLive: true,
        targetAtStart: activeRun?.total ?? undefined,
        pauseReason: isMetaPayPaused ? last?.pauseReason : null,
        pausedError: isMetaPayPaused ? last?.pausedError : null,
        paymentFailedCount: recoverablePayCount,
        billingUrl: isMetaPayPaused || recoverablePayCount > 0 ? fallbackBillingUrl : null,
        billingMode: c.client.billingMode,
        scheduleType: c.scheduleType,
        runsCount: c._count.runs,
        lastRunStatus: last?.status ?? null,
        lastRunAt: last ? fmtDate(last.completedAt ?? last.startedAt, "d MMM") : null,
      };
    })
  );

  // Real sent count this month
  const sentMonth = monthMsgs
    .filter((m) => ["SENT", "DELIVERED", "READ"].includes(m.status))
    .reduce((n, m) => n + m._count, 0);

  // Real delivered count this month
  const deliveredMonth = monthMsgs
    .filter((m) => m.status === "DELIVERED" || m.status === "READ")
    .reduce((n, m) => n + m._count, 0);

  // Real Meta charges with GST
  const spendMonth = spendInfo?.totalMonthSpentWithGst ? Math.round(spendInfo.totalMonthSpentWithGst) : Math.round(deliveredMonth * PER_MSG);

  // Real sales from campaigns
  const salesCampaigns = Math.round(results.reduce((n, r) => n + r.revenue, 0));

  // Real return ratio
  const backRatio = spendMonth > 0 ? Math.round(salesCampaigns / spendMonth) : 0;

  return (
    <CampaignsDashboard
      kpi={{
        sent: sentMonth,
        spent: spendMonth,
        sales: salesCampaigns,
        back: backRatio,
      }}
      campaigns={liveItems}
      canManage={Boolean(canCreate)}
      showAutomations={ordersOn}
      limitCard={<MetaLimitCard initial={await limitRead} />}
      opportunitiesCard={<MultiNumberOpportunities items={await opportunitiesRead} />}
    >
      {clientData ? (
        <Automations
          canManage={scope.canManage}
          data={(() => {
            const pay = readPaySettings(clientData.paySettings, clientData.paymentConfig);
            return {
              payReminder: pay.remind1,
              waPay: waPayOn(pay, clientData.paymentConfig),
              hasPayConfig: Boolean(clientData.paymentConfig),
              reorderDays: clientData.refillDays,
              reorderTemplateId: clientData.refillTemplateId,
              lapsedDays: clientData.lapsedDays,
              winbackTemplateId: clientData.winbackTemplateId,
              lapsed,
              templates,
            };
          })()}
        />
      ) : (
        <p className="muted">Ask your admin to change automatic messages.</p>
      )}
    </CampaignsDashboard>
  );
}
