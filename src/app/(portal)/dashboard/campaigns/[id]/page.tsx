import { ChevronRight, ExternalLink, FlaskConical, Pause, Play, RotateCcw, Send, Trash2 } from "@/components/icons";
import type { Metadata } from "next";
import Link from "@/components/intent-link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ActionButton } from "@/components/action-button";
import { Calendar3D, Rupee3D, Send3D, ShoppingBag3D, Users3D } from "@/components/icons-3d";
import { OverflowMenu } from "@/components/overflow-menu";
import { ScrollReveal, StaggerGroup, StaggerItem } from "@/components/motion";
import { Badge, Callout, Card, CardHeader, EmptyState, PageHeader, Stat, StatusBadge, Table, Td, Th } from "@/components/ui";
import { rowClass } from "@/components/ui-classes";
import { cn } from "@/lib/cn";
import { Prisma } from "@prisma/client";
import { campaignAudienceWhere } from "@/lib/audiences";
import { decodeTags, describeTags } from "@/lib/audience-tags";
import { db } from "@/lib/db";
import { money } from "@/lib/orders";
import { APP_TZ, fmtDate, fmtNumber, pct } from "@/lib/format";
import { normalizeNumberName } from "@/lib/number-labels";
import { formatInTimeZone } from "date-fns-tz";
import { describeScheduleSummary, effectiveInterval, TEST_TAG } from "@/lib/schedule";
import { getScope, owned } from "@/lib/session";
import { cancelRun, deleteCampaign, resendCampaignNow, resumeMetaPaymentCampaign, runCampaignNow, sendCampaignTest, toggleCampaign } from "../../actions/campaigns";
import { getMetaAccountInfo } from "@/lib/meta-balance";
import { META_PAYMENT_PAUSE_REASON } from "@/lib/meta-payment";
import { CampaignForm } from "../campaign-form";
import { CampaignRecoveryPanel } from "../campaign-recovery-panel";
import { DraftDriftBanner } from "../draft-drift-banner";
import { FailureSummary, SkippedSummary } from "../failure-summary";
import { evaluateDraftDrift, getRecentCampaignSuggestions, rankSendersByAffinity } from "@/lib/previous-campaign-planner";
import { campaignFormData } from "../form-data";
import { templateLabel } from "@/lib/plain-error";
import { STOP_CONFIRM } from "@/lib/held";
import { ATTRIBUTION_DAYS, campaignInteractions, cleanSegments } from "@/lib/engagement-segments";
import { analyticsEligibleSql } from "@/lib/chat-archive";
import { planGate } from "@/app/dashboard/plan-lock";

export const metadata: Metadata = { title: "Campaign" };
export const dynamic = "force-dynamic";

export default async function CampaignPage({ params }: PageProps<"/dashboard/campaigns/[id]">) {
  const locked = await planGate();
  if (locked) return locked;
  const { id } = await params;
  const scope = await getScope();
  const c = await db.campaign.findFirst({
    where: { id, ...owned(scope) },
    include: {
      runs: { orderBy: { scheduledFor: "desc" }, take: 20 },
      template: { select: { name: true, status: true, category: true } },
      sender: { select: { id: true, label: true, displayPhone: true, isDefault: true } },
    },
  });
  if (!c) notFound();

  const runIds = c.runs.map((r) => r.id);
  // Everything about the runs in one round: statuses, billing, the people picked by hand, sales and responses.
  const [{ templates, audience, numbers, segments }, stats, charged, people, sales, interactions] = await Promise.all([
    campaignFormData(c.clientId),
    db.message.groupBy({ by: ["runId", "status"], where: { runId: { in: c.runs.map((r) => r.id) } }, _count: true }),
    // Meta reports per message whether it was billed; it doesn't send the amount.
    db.message.groupBy({ by: ["runId"], where: { runId: { in: c.runs.map((r) => r.id) }, billable: true }, _count: true }),
    // Names for the people added or left out by hand.
    c.includeIds.length || c.excludeIds.length
      ? db.customer.findMany({ where: { clientId: c.clientId, id: { in: [...c.includeIds, ...c.excludeIds] } }, select: { id: true, name: true, phone: true } })
      : [],
    // Sales credited to a run: orders a recipient placed within 7 days of getting its message.
    runIds.length
      ? db.$queryRaw<{ runId: string; orders: bigint; revenue: number }[]>`
        SELECT m."runId", count(DISTINCT o.id) AS orders, coalesce(sum(o.total), 0)::float AS revenue
        FROM "Message" m
        JOIN "Customer" c ON c.id = m."customerId"
        JOIN "Order" o ON o."customerId" = m."customerId" AND o.status <> 'CANCELLED'
          AND o."createdAt" > m."sentAt" AND o."createdAt" <= m."sentAt" + interval '7 days'
        WHERE m."runId" IN (${Prisma.join(runIds)}) AND m."sentAt" IS NOT NULL AND ${analyticsEligibleSql("c")}
        GROUP BY 1`
      : [],
    // Taps and replies that answer these messages.
    campaignInteractions(c.clientId, runIds),
  ]);
  const picked = c.audienceTag ? audience.tags.find((t) => t.tag === c.audienceTag) : undefined;
  // Several tags can overlap, so their reach is counted, not looked up.
  const tagPick = picked ? null : decodeTags(c.audienceTag);
  const handPicked = c.includeIds.length > 0 || c.excludeIds.length > 0;
  const narrowed = handPicked || c.segments.length > 0;
  const isMarketing = c.template.category === "MARKETING";
  const audienceSize =
    !narrowed && !c.audienceTag
      ? audience.all
      : !narrowed && picked
        ? picked.n
        : await db.customer.count({ where: await campaignAudienceWhere(c.clientId, c.audienceTag, c, { requirePositiveConsent: isMarketing }) });
  const audienceName = picked?.label ?? (tagPick ? describeTags(tagPick) : c.audienceTag);
  const sendConfirm = `Send "${templateLabel(c.template.name)}" now to ${fmtNumber(audienceSize)} customer${audienceSize === 1 ? "" : "s"} (${c.audienceTag ? `"${audienceName}"` : "ALL customers, no tag"})?`;
  const salesOf = (runId: string) => sales.find((x) => x.runId === runId);
  const totalOrders = sales.reduce((n, x) => n + Number(x.orders), 0);
  const totalRevenue = sales.reduce((n, x) => n + Number(x.revenue), 0);
  const chargedIn = (runId: string) => charged.find((x) => x.runId === runId)?._count ?? 0;
  const stat = (runId: string, ...s: string[]) =>
    stats.filter((x) => x.runId === runId && s.includes(x.status)).reduce((a, x) => a + x._count, 0);
  // How people responded, over every run: Meta's statuses, and taps/replies that answer these messages.
  const all = (...s: string[]) => runIds.reduce((n, r) => n + stat(r, ...s), 0);
  const response = {
    sent: all("SENT", "DELIVERED", "READ"),
    delivered: all("DELIVERED", "READ"),
    read: all("READ"),
    failed: all("FAILED"),
    skipped: all("SKIPPED"),
    ...interactions,
  };

  const running = (status: string) => ["RUNNING", "WAITING_TEMPLATE", "WAITING_CONNECTION", "WAITING_LIMIT", "WAITING_QUALITY", "WAITING_QUIET", "WAITING_FUNDS"].includes(status);
  // A one-time campaign switches itself off when its run starts: say it is sending (or done), not "Paused".
  const last = c.runs[0];
  const paymentPaused = last && last.status === "WAITING_FUNDS" && last.pauseReason === META_PAYMENT_PAUSE_REASON ? last : null;
  const live = last && running(last.status) && !paymentPaused ? last : null;
  const done = !live && !paymentPaused && !c.active && c.scheduleType !== "WEEKLY" && last && !c.nextRunAt ? last : null;
  const paymentAcc = paymentPaused ? await getMetaAccountInfo(paymentPaused.pausedWabaId ?? null, c.clientId).catch(() => null) : null;
  const billingUrl = paymentAcc?.billingUrl || "https://business.facebook.com/latest/billing_hub/accounts/";
  const paymentResumeConfirm = {
    title: "Confirm Meta billing & eligibility resolution",
    message:
      "Have you resolved the Meta WhatsApp billing or business eligibility issue in Meta Business Manager?\n\nMeta பில்லிங் / பேமெண்ட் பிரச்சனையை சரிசெய்துவிட்டீர்களா? ஆம் எனில், 1 சோதனை மெசேஜ் அனுப்பி சரிபார்த்த பின் மீதமுள்ள மற்றும் ஃபெயில் ஆன வாடிக்கையாளர்களுக்கு கேம்பெயின் தொடரும்.",
    confirmLabel: "Yes, verify & resume",
  };

  // Multi-number recovery summary for Surface 2 (marketing campaigns that have run before)
  // and live Draft Drift check (Gap 10) for unlaunched marketing drafts.
  const [recoverySuggestions, rankedSenders, draftDrift] = await Promise.all([
    runIds.length && c.template.category === "MARKETING"
      ? getRecentCampaignSuggestions(c.clientId, {
          lookbackDays: 30,
          includeExpired: true,
          onlyCampaignId: c.id,
        }).catch(() => [])
      : Promise.resolve([]),
    runIds.length && c.template.category === "MARKETING"
      ? rankSendersByAffinity(c.clientId, { templateId: c.templateId }).catch(() => [])
      : Promise.resolve([]),
    !runIds.length && c.template.category === "MARKETING"
      ? evaluateDraftDrift(c.clientId, c.id).catch(() => null)
      : Promise.resolve(null),
  ]);
  const recoverySummary = recoverySuggestions[0] ?? null;

  return (
    <>
      <PageHeader
        title={c.name}
        titleIsData
        back={{ href: "/dashboard/campaigns", label: "Campaigns" }}
        meta={
          <span className="flex flex-wrap items-center gap-2">
            {paymentPaused ? (
              <>
                <StatusBadge status={paymentPaused.status} pauseReason={paymentPaused.pauseReason} />
                {`${fmtNumber(stat(paymentPaused.id, "SENT", "DELIVERED", "READ"))} of ${fmtNumber(paymentPaused.total)} sent · paused pending Meta billing confirmation`}
              </>
            ) : live ? (
              <>
                <StatusBadge status={live.status} pauseReason={live.pauseReason} />
                {`${fmtNumber(stat(live.id, "SENT", "DELIVERED", "READ"))} of ${fmtNumber(live.total)} sent${live.status !== "RUNNING" && live.nextBatchAt ? ` · goes on by itself about ${fmtDate(live.nextBatchAt, "EEE d MMM, h:mm a")}` : ""}`}
              </>
            ) : done ? (
              <>
                <Badge tone="green" dot>Completed</Badge>
                {`Sent ${fmtDate(done.completedAt ?? done.scheduledFor, "EEE d MMM, h:mm a")}`}
              </>
            ) : (
              <>
                {c.active ? <Badge tone="green" dot>{c.scheduleType === "WEEKLY" ? "Active · Weekly" : "Active"}</Badge> : <Badge dot>Paused</Badge>}
                {c.active && c.nextRunAt ? `Next send ${fmtDate(c.nextRunAt, "EEEE d MMM, h:mm a")}` : "Paused: nothing scheduled"}
                {last?.status === "COMPLETED"
                  ? ` · Last run ${fmtDate(last.completedAt ?? last.scheduledFor, "d MMM, h:mm a")} completed (${fmtNumber(stat(last.id, "SENT", "DELIVERED", "READ"))} sent)`
                  : ""}
              </>
            )}
          </span>
        }
        rowActions
        actions={
          scope.canManage && (
            <>
              {paymentPaused ? (
                <ActionButton
                  action={resumeMetaPaymentCampaign.bind(null, c.id, { confirmed: true, runId: paymentPaused.id })}
                  size="md"
                  variant="primary"
                  confirm={paymentResumeConfirm}
                >
                  <Play aria-hidden className="size-4 shrink-0" /> Resume
                </ActionButton>
              ) : (
                <>
                  {done ? (
                    <ActionButton
                      action={resendCampaignNow.bind(null, c.id)}
                      size="md"
                      confirm={`Resend "${templateLabel(c.template.name)}" to all ${fmtNumber(audienceSize)} customers? This campaign was already completed.`}
                    >
                      <Send aria-hidden className="size-4 shrink-0" /> Resend campaign
                    </ActionButton>
                  ) : (
                    <ActionButton action={runCampaignNow.bind(null, c.id)} size="md" confirm={sendConfirm}>
                      <Send aria-hidden className="size-4 shrink-0" /> Send now
                    </ActionButton>
                  )}
                  <ActionButton action={toggleCampaign.bind(null, c.id, !c.active)} size="md">
                    {c.active ? (
                      <>
                        <Pause aria-hidden className="size-4 shrink-0" /> Pause
                      </>
                    ) : (
                      <>
                        <Play aria-hidden className="size-4 shrink-0" /> Resume
                      </>
                    )}
                  </ActionButton>
                </>
              )}
              <OverflowMenu title={c.name} label="More campaign actions">
                <ActionButton action={sendCampaignTest.bind(null, c.id)} size="md" title={`Send one copy to your own numbers (customers tagged "${TEST_TAG}")`}>
                  <FlaskConical aria-hidden className="size-4 shrink-0" /> Send test to me
                </ActionButton>
                {done ? (
                  <ActionButton action={runCampaignNow.bind(null, c.id)} size="md" confirm={sendConfirm}>
                    <Send aria-hidden className="size-4 shrink-0" /> Send unsent only
                  </ActionButton>
                ) : null}
                <ActionButton action={deleteCampaign.bind(null, c.id)} variant="danger" size="md" confirm="Delete this campaign? Messages already sent stay in the log." afterOk="/dashboard/campaigns">
                  <Trash2 aria-hidden className="size-4 shrink-0" /> Delete
                </ActionButton>
              </OverflowMenu>
            </>
          )
        }
      />

      {paymentPaused && (
        <Callout
          tone="danger"
          role="alert"
          className="mb-5"
          title="Campaign paused — Meta WhatsApp billing or eligibility issue"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={billingUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn sm"
              >
                <ExternalLink aria-hidden className="size-3.5 shrink-0" /> Open Meta Billing
              </a>
              {scope.canManage && (
                <ActionButton
                  action={resumeMetaPaymentCampaign.bind(null, c.id, { confirmed: true, runId: paymentPaused.id })}
                  variant="primary"
                  size="sm"
                  confirm={paymentResumeConfirm}
                >
                  <RotateCcw aria-hidden className="size-3.5 shrink-0" /> Resume &amp; retry
                </ActionButton>
              )}
            </div>
          }
        >
          <p>
            {paymentPaused.pausedError || "Meta reported a billing or payment eligibility issue (131042)."}{" "}
            Remaining queued and payment-failed recipients were halted automatically so your campaign can continue cleanly once Meta Billing Hub is fixed.
          </p>
        </Callout>
      )}

      <StaggerGroup className="mb-5 grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <StaggerItem>
          <Stat
            label="Audience size"
            value={fmtNumber(audienceSize)}
            sub={`${c.audienceTag ? audienceName : "All opted-in customers"}${handPicked ? ` · ${c.includeIds.length} added, ${c.excludeIds.length} left out` : ""}`}
            icon={<Users3D />}
            tone="info"
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Recent runs"
            value={fmtNumber(c.runs.length)}
            sub={c.runs[0] ? `Last ${fmtDate(c.runs[0].startedAt, "d MMM")}` : "Never run yet"}
            icon={<Calendar3D />}
            tone="brand"
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Orders (7 days)"
            value={fmtNumber(totalOrders)}
            sub="Attributed within 7d of send"
            icon={<ShoppingBag3D />}
            tone="violet"
          />
        </StaggerItem>
        <StaggerItem>
          <Stat
            label="Sales (7 days)"
            value={money(totalRevenue)}
            sub="From attributed orders"
            icon={<Rupee3D />}
            tone="gold"
          />
        </StaggerItem>
      </StaggerGroup>

      {response.sent + response.failed + (response.skipped ?? 0) > 0 && (
        <Card className="card-3d mb-5" data-testid="campaign-response">
          <CardHeader tone="info" icon={<Users3D />} title="How people responded" description={`All runs together. A tap or reply counts when it answers this campaign's message, or (older replies) came within ${ATTRIBUTION_DAYS} days of it.`} />
          <dl className="grid grid-cols-2 gap-3 p-4 text-sm sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-9">
            {[
              ["Sent", fmtNumber(response.sent)],
              ["Delivered", fmtNumber(response.delivered)],
              ["Read", fmtNumber(response.read)],
              ["Failed", fmtNumber(response.failed)],
              ["Skipped", fmtNumber(response.skipped ?? 0)],
              ["Tapped a button", fmtNumber(response.buttons)],
              ["Replied", fmtNumber(response.replies)],
              ["Delivery rate", `${pct(response.delivered, response.sent + response.failed)}%`],
              ["Responded", `${fmtNumber(response.interacted)} · ${pct(response.interacted, response.delivered)}%`],
            ].map(([label, value]) => (
              <div key={label} className="rounded-control bg-sunken px-3 py-2">
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="tabular mt-0.5 font-semibold text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      )}

      {draftDrift && <DraftDriftBanner report={draftDrift} canManage={scope.canManage} />}

      {!scope.canManage ? (
        <Card className="card-3d">
          <CardHeader tone="brand" icon={<Calendar3D />} title="Campaign details" />
          <dl className="grid gap-4 p-4 text-sm sm:grid-cols-2 sm:p-5 lg:grid-cols-3 xl:grid-cols-5">
            <div>
              <dt className="text-xs text-muted">Template</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">{templateLabel(c.template.name)} <StatusBadge status={c.template.status} /></dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Sent to</dt>
              <dd className="mt-1">
                {c.audienceTag ? <Badge>{audienceName}</Badge> : "All customers"}{" "}
                <span className="text-xs text-muted">· {fmtNumber(audienceSize)} customer{audienceSize === 1 ? "" : "s"}</span>
              </dd>
            </div>
            {numbers.length > 0 && (
              <div>
                <dt className="text-xs text-muted">Sent from</dt>
                <dd className="mt-1">
                  {c.sender
                    ? numbers.find((n) => n.id === c.sender!.id)?.label ?? normalizeNumberName(c.sender.label, { isDefault: c.sender.isDefault })
                    : `${numbers.find((n) => n.isDefault)?.label ?? numbers[0].label} (default)`}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-xs text-muted">Schedule</dt>
              <dd className="mt-1">
                {describeScheduleSummary(c.scheduleType, c.daysOfWeek, c.sendTime, c.runAt ? formatInTimeZone(c.runAt, APP_TZ, "yyyy-MM-dd") : undefined)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Pace</dt>
              <dd className="mt-0.5">{c.batchSize} messages every {effectiveInterval(c.intervalMinutes)} min</dd>
            </div>
          </dl>
        </Card>
      ) : (
        <CampaignForm
          id={c.id}
          templates={templates}
          audience={audience}
          numbers={numbers}
          segments={segments}
          initial={{
            name: c.name,
            templateId: c.templateId,
            senderId: c.senderId ?? "",
            audienceTag: c.audienceTag ?? "",
            scheduleType: c.scheduleType,
            daysOfWeek: c.daysOfWeek,
            sendTime: c.sendTime,
            runDate: c.runAt ? formatInTimeZone(c.runAt, APP_TZ, "yyyy-MM-dd") : new Date().toISOString().slice(0, 10),
            batchSize: c.batchSize,
            intervalMinutes: c.intervalMinutes,
            active: c.active,
            includeIds: c.includeIds,
            excludeIds: c.excludeIds,
            skipUnread: c.skipUnread,
            segments: cleanSegments(c.segments),
          }}
          people={people}
        />
      )}

      <ScrollReveal>
        <Card className="card-3d mt-4 sm:mt-6">
          <CardHeader
            tone="info"
            icon={<Send3D />}
            title="Send history"
            description={`The last 20 runs of this campaign.${totalOrders ? ` Brought ${fmtNumber(totalOrders)} order${totalOrders === 1 ? "" : "s"} worth ${money(totalRevenue)} within 7 days of sending.` : ""}`}
          />
          {c.runs.length ? (
            <>
              <ul className="divide-y divide-line sm:hidden">
                {c.runs.map((r) => {
                  const submitted = stat(r.id, "SENT", "DELIVERED", "READ");
                  const delivered = stat(r.id, "DELIVERED", "READ");
                  const read = stat(r.id, "READ");
                  const failed = stat(r.id, "FAILED");
                  const skipped = stat(r.id, "SKIPPED");
                  return (
                    <li key={r.id} className="px-4 py-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="tabular text-sm font-medium text-ink">{fmtDate(r.startedAt, "EEE d MMM, h:mm a")}</p>
                        <StatusBadge status={r.status} pauseReason={r.pauseReason} />
                      </div>
                      <dl className="tabular mt-2 grid grid-cols-3 gap-1.5 text-center sm:grid-cols-6">
                        {[
                          ["Targeted", fmtNumber(r.total)],
                          ["Submitted", fmtNumber(submitted)],
                          ["Delivered", `${Math.min(100, pct(delivered, r.total))}%`],
                          ["Read", `${Math.min(100, pct(read, r.total))}%`],
                          ["Failed", fmtNumber(failed)],
                          ["Skipped", fmtNumber(skipped)],
                        ].map(([k, v]) => (
                          <div key={k} className="flex flex-col-reverse rounded-control bg-sunken px-1 py-1.5">
                            <dt className="text-2xs text-muted">{k}</dt>
                            <dd className={cn("text-xs font-semibold", k === "Failed" && failed > 0 && "text-danger", k === "Skipped" && skipped > 0 && "text-amber-500 font-medium")}>{v}</dd>
                          </div>
                        ))}
                      </dl>
                      {salesOf(r.id) && (
                        <p className="tabular mt-2 text-xs text-muted">
                          Sales in 7 days: {fmtNumber(Number(salesOf(r.id)!.orders))} · {money(Number(salesOf(r.id)!.revenue))}
                        </p>
                      )}
                      <div className="mt-1 flex justify-end gap-2">
                        {r.status === "WAITING_FUNDS" && r.pauseReason === META_PAYMENT_PAUSE_REASON && scope.canManage ? (
                          <ActionButton
                            action={resumeMetaPaymentCampaign.bind(null, c.id, { confirmed: true, runId: r.id })}
                            variant="primary"
                            confirm={paymentResumeConfirm}
                          >
                            Resume
                          </ActionButton>
                        ) : null}
                        {running(r.status) && scope.canManage ? (
                          <ActionButton action={cancelRun.bind(null, r.id)} variant="danger" confirm={STOP_CONFIRM}>
                            Stop sending
                          </ActionButton>
                        ) : (
                          <Link href={`/dashboard/messages?campaign=${c.id}`} className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-deep">
                            View messages <ChevronRight aria-hidden className="size-4 shrink-0" />
                          </Link>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="max-sm:hidden overflow-x-auto">
                <Table>
                  <thead>
                    <tr>
                      <Th>Started</Th>
                      <Th>Status</Th>
                      <Th numeric title="Targeted recipients at run start">Targeted</Th>
                      <Th numeric title="Total messages accepted by Meta API (Sent + Delivered + Read)">Submitted</Th>
                      <Th numeric title="Delivered to customer's handset (subset of Submitted)">Delivered</Th>
                      <Th numeric title="Read by customer (subset of Delivered)">Read</Th>
                      <Th numeric title="Rejected by Meta API or undeliverable">Failed</Th>
                      <Th numeric title="Skipped by internal cooldown or Meta frequency holdback">Skipped</Th>
                      <Th numeric className="max-lg:hidden" title="Messages Meta billed (marketing rate)">Charged</Th>
                      <Th numeric title="Orders placed within 7 days of receiving this run's message">Sales (7 days)</Th>
                      <Th><span className="sr-only">Actions</span></Th>
                    </tr>
                  </thead>
                  <tbody>
                    {c.runs.map((r) => {
                      const submitted = stat(r.id, "SENT", "DELIVERED", "READ");
                      const delivered = stat(r.id, "DELIVERED", "READ");
                      const read = stat(r.id, "READ");
                      const failed = stat(r.id, "FAILED");
                      const skipped = stat(r.id, "SKIPPED");
                      return (
                        <tr key={r.id} className={rowClass}>
                          <Td className="tabular whitespace-nowrap">{fmtDate(r.startedAt)}</Td>
                          <Td><StatusBadge status={r.status} pauseReason={r.pauseReason} /></Td>
                          <Td numeric>{fmtNumber(r.total)}</Td>
                          <Td numeric>{fmtNumber(submitted)}</Td>
                          <Td numeric className="whitespace-nowrap">
                            {fmtNumber(delivered)} <span className="text-xs text-muted">{pct(delivered, r.total)}%</span>
                          </Td>
                          <Td numeric className="whitespace-nowrap">
                            {fmtNumber(read)} <span className="text-xs text-muted">{pct(read, r.total)}%</span>
                          </Td>
                          <Td numeric className={failed ? "text-danger" : undefined}>{fmtNumber(failed)}</Td>
                          <Td numeric className={skipped ? "text-amber-500 font-medium" : undefined}>{fmtNumber(skipped)}</Td>
                          <Td numeric className="max-lg:hidden">{fmtNumber(chargedIn(r.id))}</Td>
                          <Td numeric className="whitespace-nowrap">
                            {salesOf(r.id) ? (
                              <>
                                {fmtNumber(Number(salesOf(r.id)!.orders))} <span className="text-xs text-muted">· {money(Number(salesOf(r.id)!.revenue))}</span>
                              </>
                            ) : (
                              "—"
                            )}
                          </Td>
                          <Td className="py-2 text-right">
                            {scope.canManage && running(r.status) && !(r.status === "WAITING_FUNDS" && r.pauseReason === META_PAYMENT_PAUSE_REASON) ? (
                              <ActionButton action={cancelRun.bind(null, r.id)} variant="danger" confirm={STOP_CONFIRM}>
                                Stop
                              </ActionButton>
                            ) : (
                              <Link href={`/dashboard/messages?campaign=${c.id}`} className="inline-flex min-h-8 items-center text-xs font-medium text-brand-deep hover:underline">
                                Log
                              </Link>
                            )}
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
            </>
          ) : (
            <EmptyState title="This campaign hasn't sent yet." />
          )}
        </Card>
      </ScrollReveal>

      {/* Surface 2: Multi-Number Recovery & Ranked Sender Affinity */}
      {recoverySummary && (
        <CampaignRecoveryPanel
          campaignId={c.id}
          summary={recoverySummary}
          senders={rankedSenders}
          canManage={scope.canManage}
        />
      )}

      {/* Failure details stream in after the rest of the campaign. */}
      <Suspense fallback={null}>
        <FailureSummary campaignId={c.id} runIds={runIds} canManage={scope.canManage} />
      </Suspense>
      <Suspense fallback={null}>
        <SkippedSummary campaignId={c.id} clientId={c.clientId} runIds={runIds} canManage={scope.canManage} />
      </Suspense>
    </>
  );
}
