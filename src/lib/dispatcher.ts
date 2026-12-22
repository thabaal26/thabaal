import "server-only";
import type { Campaign } from "@prisma/client";
import { backfillCustomerNames } from "./customer-name";
import { db } from "./db";
import { pushToGoogleSheet } from "./google-sheets-live";
import { computeNextRun } from "./schedule";
import { fmtDate } from "./format";
import { deliver, getSettings, isSimulated, readiness, templateSendable } from "./provider";
import { allowance, refreshStaleNumbers, windowFreesAt, freshenNumbers } from "./limits";
import { marketingPaused } from "./held";
import { explainError, metaError, PAUSING_KINDS, throttleDelayMinutes } from "./meta-errors";
import { applyFailure, quietUntil, recentlyMarketed } from "./rules";
import { sendRefillReminders } from "./refill";
import { lockedClientIds } from "./plan-access";
import { syncDueSheets } from "./sheets";
import { syncAllSheets } from "./gsheet/sync";
import { processOwnerMessages, queueAutoReminders } from "./owner-messages";
import { planCapacityBlock } from "./subscription";
import { campaignAudienceWhere } from "./audiences";
import { maybeAutoUnarchiveOnActivity } from "./chat-archive";
import { refreshLifecycleTags, sendWinbacks } from "./lifecycle";
import { backfillOrderNames } from "./orders";
import { remindUnpaidOrders } from "./payments";
import { expireUnfinishedOrders, nudgeUnfinishedOrders } from "./cart-followups";
import { busyForOffers } from "./order-assistant";
import { assertSenderHealthy, resolveEffectiveSender, SenderHealthError } from "./senders";
import { buildMarketingGapPolicy, normalizeMarketingGapScope } from "./marketing-gap";
import { evaluateSingleCustomerFrequencyInTx, getCustomerFrequencyMap } from "./marketing-frequency";
import { getCampaignFamilyIds } from "./previous-campaign-planner";
import { WahaError } from "./waha";
import { MetaError, waConfig } from "./whatsapp";
import { normalizePhone } from "./phone";
import { affordableMessages } from "./wallet";
import { notOpeningOffers, UNREAD_OFFERS } from "./engagement";
import { pruneInbound } from "./engine/inbound";
import { processBotActionOutbox, processScheduledBotJobs } from "./engine/flow-runner";
import { reclaimAllExpiredAiLeases } from "./engine/ai-quota";
import { processPendingRazorpayCancellations } from "./razorpay-billing";
import { isTenantLiveActive } from "./workspace-guard";
import { headerImageFor, validateMediaAsset } from "./media";
import { buildPreparedTemplateSnapshot, persistTemplateSnapshotIdempotent } from "./whatsapp/template-dispatch";
import { evaluateVpsUsageAlerts } from "./admin/vps-alerts";
import {
  acquireWabaPaymentLock,
  checkWabaAccountHealth,
  completeCampaignRunSafely,
  computeAttemptRequestSha256,
  encodeAttemptCallbackData,
  hasActiveWabaPaymentPause,
  isMetaPaymentDeliveryError,
  META_PAYMENT_PAUSE_REASON,
  pauseWabaRunsForMetaPayment,
  resolveCampaignWabaScope,
} from "./meta-payment";

const TIME_BUDGET_MS = 50_000; // stay under Vercel's function limit
const KICK_BUDGET_MS = 40_000; // a kick runs after a webhook's answer, inside the same function
const KICK_GAP_MS = 60_000; // at most one kick a minute per server instance
/** A late scheduler call sends the batches it missed, up to this many at once (still within Meta's daily limit). */
const MAX_CATCH_UP = 12;
const CONCURRENCY = 10;
const LOCAL_GAP_MS = [1_000, 3_000]; // random pause between local-session sends

export class CampaignConcurrencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignConcurrencyError";
  }
}

export class CampaignMediaPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignMediaPreflightError";
  }
}

export class CampaignSenderQualityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CampaignSenderQualityError";
  }
}

/** Creates a run and queues one message per eligible customer. */
export async function startRun(
  campaign: Campaign & { template: { name: string; category?: string; headerType?: string; headerMediaUrl?: string | null } },
  scheduledFor: Date,
  options: { allowResend?: boolean; permanentDedupe?: boolean } = {}
) {
  // 0. Pre-flight media validation: fail fast before creating run or queueing any messages
  if (campaign.template.headerType === "IMAGE") {
    const headerUrl = await headerImageFor({
      clientId: campaign.clientId,
      headerType: campaign.template.headerType,
      headerMediaUrl: campaign.template.headerMediaUrl ?? null,
    });
    const mediaCheck = await validateMediaAsset(headerUrl, "IMAGE", campaign.clientId);
    if (!mediaCheck.ok) {
      throw new CampaignMediaPreflightError(
        `Campaign "${campaign.name}" pre-flight media validation failed: ${mediaCheck.reason}. Run halted; zero messages queued.`
      );
    }
  }

  const isMarketing = campaign.template.category === "MARKETING";
  const clientGap = await db.client.findUnique({
    where: { id: campaign.clientId },
    select: { marketingGapHours: true, marketingGapScope: true },
  });
  const gapScope = normalizeMarketingGapScope(clientGap?.marketingGapScope);
  const gapHours = clientGap?.marketingGapHours ?? 72;

  const senderRes = await resolveEffectiveSender(campaign.clientId, campaign.senderId || null);
  if (senderRes.status === "invalid_sender") {
    throw new CampaignSenderQualityError(senderRes.reason);
  }
  if (senderRes.status === "missing_default" && gapScope === "PER_NUMBER") {
    throw new CampaignSenderQualityError(senderRes.reason);
  }
  const effectiveSenderId = senderRes.status === "resolved" ? senderRes.number.id : null;

  try {
    await assertSenderHealthy(campaign.clientId, effectiveSenderId, campaign.template.category);
  } catch (err) {
    if (err instanceof SenderHealthError) {
      throw new CampaignSenderQualityError(err.message);
    }
    throw err;
  }
  const audience = await campaignAudienceWhere(campaign.clientId, campaign.audienceTag, campaign, { requirePositiveConsent: isMarketing });

  return await db.$transaction(
    async (tx) => {
      // 1. Acquire transaction-scoped PostgreSQL advisory lock for this campaign.
      // Automatically released on commit or rollback; zero orphaned lock risk.
      const lock = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext('camp_dispatch_' || ${campaign.id})::bigint) AS acquired
      `;
      if (!lock[0]?.acquired) {
        throw new CampaignConcurrencyError(
          `Campaign "${campaign.name}" (${campaign.id}) is already being dispatched by another process.`
        );
      }

      // 2. Resolve audience
      // A one-time campaign sent again soon (resumed after a stop) skips anyone its canonical root family
      // (parent + split children + grandchildren) already reached.
      const { familyIds } = await getCampaignFamilyIds(campaign.clientId, campaign.id, tx);
      const where: import("@prisma/client").Prisma.CustomerWhereInput = campaign.scheduleType === "ONCE" && !options.allowResend
        ? {
            AND: [
              audience,
              {
                NOT: {
                  messages: {
                    some: {
                      status: { in: ["SENT", "DELIVERED", "READ"] },
                      sentAt: { gte: new Date(scheduledFor.getTime() - 7 * 86_400_000) },
                      run: { campaignId: { in: familyIds } },
                    },
                  },
                },
              },
            ],
          }
        : audience;
      const customers = await tx.customer.findMany({ where, select: { id: true, phone: true } });

      // Deduplicate by normalized phone number so the same recipient is not queued twice
      const seenPhones = new Set<string>();
      const uniqueCustomers: { id: string }[] = [];
      for (const c of customers) {
        const p = normalizePhone(c.phone || "") || c.phone;
        if (p) {
          if (!seenPhones.has(p)) {
            seenPhones.add(p);
            uniqueCustomers.push({ id: c.id });
          }
        }
      }

      // 3. Deduplication guard for ONCE campaigns across canonical parent + split children + grandchildren
      let finalCustomers = uniqueCustomers;
      if (campaign.scheduleType === "ONCE" && !options.allowResend) {
        const checkDate = options.permanentDedupe ? null : new Date(scheduledFor.getTime() - 7 * 86_400_000);
        const priorMessaged = await tx.message.findMany({
          where: {
            run: { campaignId: { in: familyIds } },
            OR: [
              { status: "QUEUED" },
              {
                status: { in: ["SENT", "DELIVERED", "READ"] },
                ...(checkDate ? { sentAt: { gte: checkDate } } : {}),
              },
            ],
          },
          select: { customerId: true },
        });
        const priorSet = new Set(priorMessaged.map((m) => m.customerId));
        if (priorSet.size > 0) {
          finalCustomers = uniqueCustomers.filter((c) => !priorSet.has(c.id));
        }
      }

      // 4. Create CampaignRun with immutable effective sender & gap policy snapshots
      let run;
      try {
        run = await tx.campaignRun.create({
          data: {
            campaignId: campaign.id,
            scheduledFor,
            total: finalCustomers.length,
            nextBatchAt: new Date(),
            effectiveSenderId,
            marketingGapScopeSnapshot: gapScope,
            marketingGapHoursSnapshot: gapHours,
          },
        });
      } catch (err: unknown) {
        // P2002: Unique constraint failed on (campaignId, scheduledFor) - another concurrent dispatch created this run
        if (typeof err === "object" && err !== null && "code" in err && (err as { code: string }).code === "P2002") {
          throw new CampaignConcurrencyError(
            `Campaign "${campaign.name}" (${campaign.id}) is already being dispatched by another process.`
          );
        }
        throw err;
      }

      // 5. Chunk inserts into batches of 2,000 to strictly respect PostgreSQL 65,535 parameter limit
      if (finalCustomers.length) {
        const CHUNK_SIZE = 2000;
        for (let i = 0; i < finalCustomers.length; i += CHUNK_SIZE) {
          const chunk = finalCustomers.slice(i, i + CHUNK_SIZE);
          await tx.message.createMany({
            data: chunk.map((c) => ({
              runId: run.id,
              customerId: c.id,
              templateId: campaign.templateId,
              templateName: campaign.template.name,
            })),
          });
        }
        return run;
      } else {
        return await tx.campaignRun.update({
          where: { id: run.id },
          data: { status: "COMPLETED", completedAt: new Date() },
        });
      }
    },
    { maxWait: 5000, timeout: 60000 }
  );
}

export async function startDueCampaigns(now: Date, paused: ReadonlySet<string>, only?: readonly string[]) {
  const due = await db.campaign.findMany({
    // Businesses locked for an unpaid plan: their scheduled campaigns wait (and start once they pay).
    where: { active: true, nextRunAt: { lte: now }, clientId: { notIn: [...paused], ...(only && { in: [...only] }) } },
    include: { template: { select: { name: true, category: true, headerType: true, headerMediaUrl: true } } },
  });
  let started = 0;
  for (const c of due) {
    // Do not advance weekly schedules while this tenant's sending WABA is paused for Meta billing/payment.
    const wabaScope = await resolveCampaignWabaScope(c.clientId, c.senderId);
    if (await hasActiveWabaPaymentPause(c.clientId, wabaScope.wabaId)) {
      console.warn(`Campaign ${c.id} deferred: WABA ${wabaScope.wabaId ?? "default"} has an active Meta payment pause.`);
      continue;
    }
    const next = computeNextRun(c, now);
    // Claim the slot so overlapping cron calls cannot start the same run twice.
    const claimed = await db.campaign.updateMany({
      where: { id: c.id, nextRunAt: c.nextRunAt },
      data: { nextRunAt: next, active: next !== null },
    });
    if (!claimed.count) continue;
    if (!(await isTenantLiveActive(c.clientId))) {
      // In demo mode, background scheduler must never dispatch real campaigns
      continue;
    }
    // The plan's campaign sends for this month are used up: this send is skipped (the next one is still scheduled).
    const block = await planCapacityBlock(c.clientId, "camp", now).catch(() => null);
    if (block) {
      console.warn(`Campaign ${c.id} skipped: ${block}`);
      continue;
    }
    try {
      await startRun(c, c.nextRunAt!);
      started++;
    } catch (e) {
      if (e instanceof CampaignConcurrencyError) {
        console.warn(`Campaign ${c.id} skipped this tick: lock busy.`);
      } else if (e instanceof CampaignMediaPreflightError) {
        console.error(`Campaign ${c.id} pre-flight media validation error:`, e.message);
        // Automatically deactivate campaign to prevent repeated failing attempts every minute
        await db.campaign.update({ where: { id: c.id }, data: { active: false } });
      } else {
        console.error(`Could not start campaign ${c.id}`, e);
      }
    }
  }
  return started;
}

/**
 * Runs fn over items with up to `size` at a time: a new one starts as soon as any finishes (no waiting for the slowest
 * of a group). Once a worker returns false (asked to stop the batch), nothing new starts; the ones already running end.
 */
export async function inPool<T>(items: T[], size: number, fn: (item: T) => Promise<boolean | void>) {
  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && next < items.length) {
      if ((await fn(items[next++])) === false) stop = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Errors that mean the local session is offline, not that this one number failed. */
function sessionDown(e: unknown) {
  return e instanceof WahaError && (!e.status || e.status === 422 || e.status >= 500);
}

export async function processRun(
  runId: string,
  now: Date,
  deadline: number,
  options?: { maxSend?: number; canaryDelayNextBatchMs?: number },
) {
  const run = await db.campaignRun.findUnique({
    where: { id: runId },
    include: { campaign: { include: { template: true, client: { select: { name: true, marketingGapHours: true, marketingGapScope: true, quietFrom: true, quietTo: true } } } } },
  });
  if (!run) return { sent: 0, failed: 0 };
  if (run.pauseReason === META_PAYMENT_PAUSE_REASON) return { sent: 0, failed: 0 };
  const { campaign } = run;
  const wabaScope = await resolveCampaignWabaScope(campaign.clientId, campaign.senderId);

  const claimed = await db.campaignRun.updateMany({
    where: {
      id: run.id,
      nextBatchAt: run.nextBatchAt,
      OR: [{ pauseReason: null }, { pauseReason: { not: META_PAYMENT_PAUSE_REASON } }],
    },
    data: { nextBatchAt: new Date(now.getTime() + campaign.intervalMinutes * 60_000) },
  });
  if (!claimed.count) return { sent: 0, failed: 0 };
  // The scheduler is often late (GitHub runs its "every 5 minutes" every 30 to 80): the batches due since are sent now,
  // so a campaign keeps its pace instead of one batch per call.
  const behind = run.nextBatchAt ? Math.floor((now.getTime() - run.nextBatchAt.getTime()) / (campaign.intervalMinutes * 60_000)) + 1 : 1;
  const batches = Math.min(MAX_CATCH_UP, Math.max(1, behind));

  type Wait = "WAITING_TEMPLATE" | "WAITING_CONNECTION" | "WAITING_LIMIT" | "WAITING_QUALITY" | "WAITING_QUIET" | "WAITING_FUNDS";
  const pauseUntil = (status: Wait, at: Date) => db.campaignRun.update({ where: { id: run.id }, data: { status, nextBatchAt: at } });
  const pause = (status: Wait, minutes: number) => pauseUntil(status, new Date(Date.now() + minutes * 60_000));

  if (await hasActiveWabaPaymentPause(campaign.clientId, wabaScope.wabaId)) {
    await pauseWabaRunsForMetaPayment({
      clientId: campaign.clientId,
      wabaId: wabaScope.wabaId,
      triggerRunId: run.id,
    });
    return { sent: 0, failed: 0 };
  }

  // Always the latest saved version, so template edits reach the next batch.
  const t = campaign.template;
  const settings = await getSettings();
  // Use the immutable sender snapshot frozen on this CampaignRun; never silently switch mid-run.
  const pinnedSenderId = run.effectiveSenderId ?? campaign.senderId ?? null;
  const senderRes = await resolveEffectiveSender(campaign.clientId, pinnedSenderId);
  if (senderRes.status === "invalid_sender") {
    await pause("WAITING_CONNECTION", 30);
    return { sent: 0, failed: 0 };
  }
  const number = senderRes.status === "resolved" ? senderRes.number : null;
  const cfg = senderRes.status === "resolved" ? senderRes.cfg : waConfig(null);
  const gapPolicy = buildMarketingGapPolicy({
    scope: run.marketingGapScopeSnapshot ?? campaign.client.marketingGapScope,
    effectiveSenderId: number?.id ?? null,
    gapHours: run.marketingGapHoursSnapshot ?? campaign.client.marketingGapHours,
    evaluatedAt: now,
  });
  // Fail safely if PER_NUMBER was frozen without an active sender number.
  if (normalizeMarketingGapScope(run.marketingGapScopeSnapshot ?? campaign.client.marketingGapScope) === "PER_NUMBER" && !number) {
    await pause("WAITING_CONNECTION", 30);
    return { sent: 0, failed: 0 };
  }
  // Meta only sends a template from numbers in the account that approved it.
  const wrongAccount = settings.provider === "META" && t.businessAccountId && number && t.businessAccountId !== number.businessAccountId;
  if (!templateSendable(settings, t) || wrongAccount) {
    await pause("WAITING_TEMPLATE", 5);
    return { sent: 0, failed: 0 };
  }
  const ready = await readiness(settings, cfg);
  if (!ready.ok) {
    // A client that hasn't connected its own number waits longer: it needs an admin, not a retry.
    await pause("WAITING_CONNECTION", ready.notConnected ? 30 : 2);
    return { sent: 0, failed: 0 };
  }
  if (!(await isTenantLiveActive(campaign.clientId))) {
    // In demo mode, live dispatch workers pause until plan activation
    await pause("WAITING_FUNDS", 60);
    return { sent: 0, failed: 0 };
  }
  // Offers at night get reported; hold marketing until quiet hours end.
  const marketing = t.category === "MARKETING";
  const resumeAt = marketing ? quietUntil(campaign.client, new Date()) : null;
  if (resumeAt) {
    await pauseUntil("WAITING_QUIET", resumeAt);
    return { sent: 0, failed: 0 };
  }
  // Respect Meta's 24-hour messaging limit and stop if the number's quality turns red.
  let take = campaign.batchSize * batches;
  if (settings.provider === "META" && number && cfg.live) {
    // Each batch uses Meta's current limit, so a raise (250, 2K, 10K, 100K, unlimited) counts on the same day.
    await freshenNumbers({ ids: [number.id] });
    const current = await db.whatsAppNumber.findUnique({ where: { id: number.id } });
    if (current) Object.assign(number, { messagingTier: current.messagingTier, qualityRating: current.qualityRating });
    // Enforce full sender health check (quality rating, flagged, restricted, banned, rate-limited, or disconnected)
    try {
      await assertSenderHealthy(campaign.clientId, number.id, t.category);
    } catch (err) {
      if (err instanceof SenderHealthError) {
        await pause("WAITING_QUALITY", 60);
        return { sent: 0, failed: 0 };
      }
      throw err;
    }
    // Pre-batch Meta WABA health check: catch billing/payment or business verification blocks before sending batch messages
    const wabaHealth = await checkWabaAccountHealth(cfg);
    if (!wabaHealth.ok) {
      if (wabaHealth.issue === "PAYMENT_ELIGIBILITY") {
        await pauseWabaRunsForMetaPayment({
          clientId: campaign.clientId,
          wabaId: wabaScope.wabaId,
          triggerRunId: run.id,
          errorCode: wabaHealth.errorCodes[0] ?? 131042,
          error: wabaHealth.reason,
        });
        return { sent: 0, failed: 0 };
      }
      if (wabaHealth.issue === "BUSINESS_VERIFICATION" || wabaHealth.issue === "PERMISSION") {
        await pause("WAITING_CONNECTION", 60);
        return { sent: 0, failed: 0 };
      }
      if (wabaHealth.issue === "ACCOUNT_RESTRICTED") {
        await pause("WAITING_QUALITY", 60);
        return { sent: 0, failed: 0 };
      }
    }
    const a = await allowance(number);
    if (!a.unlimited) {
      if (a.left <= 0) {
        const ids = (await db.whatsAppNumber.findMany({ where: { clientId: number.clientId }, select: { id: true } })).map((x) => x.id);
        await pauseUntil("WAITING_LIMIT", await windowFreesAt(number.dailyCap != null ? [number.id] : ids));
        return { sent: 0, failed: 0 };
      }
      take = Math.min(take, a.left);
    }
  }
  // Thabaal-wallet clients: send only what their balance can pay for; wait for a recharge otherwise.
  const affordable = await affordableMessages(campaign.clientId, t.category);
  if (affordable <= 0) {
    await pause("WAITING_FUNDS", 30);
    return { sent: 0, failed: 0 };
  }
  take = Math.min(take, affordable);
  const queryTake = options?.maxSend ? Math.min(take, Math.max(options.maxSend, 1) * 5) : take;
  if (run.status !== "RUNNING") await db.campaignRun.update({ where: { id: run.id }, data: { status: "RUNNING" } });

  const batch = await db.message.findMany({
    where: { runId: run.id, status: "QUEUED" },
    include: { customer: true },
    take: queryTake,
    orderBy: { id: "asc" },
  });

  const ids = batch.map((m) => m.customerId);
  // Who to leave out of this batch, read together (each is only read):
  const [recent, paused, busy, unread, freqMap] = await Promise.all([
    // customers who got any qualifying marketing message recently (respecting run's frozen PORTFOLIO/PER_NUMBER snapshot);
    marketing ? recentlyMarketed(ids, gapPolicy.gapHours, gapPolicy) : new Map<string, Date>(),
    // Meta recently held marketing back from them (another offer now would only be held again);
    marketing ? marketingPaused(ids) : new Map<string, Date>(),
    // in the middle of an order, with a problem open, or asked for no offers;
    marketing ? busyForOffers(ids) : new Map<string, string>(),
    // didn't open their last offers (lib/engagement.ts), when the campaign says so.
    marketing && campaign.skipUnread ? notOpeningOffers(campaign.clientId, ids) : new Set<string>(),
    // Layer 1: tenant-wide rolling 24h (max 1) / 7d (max 3) marketing frequency governor across ALL numbers.
    marketing ? getCustomerFrequencyMap(campaign.clientId, ids, now) : new Map(),
  ]);

  // The local session sends one by one with human-like gaps; Meta can take parallel sends.
  const local = settings.provider === "LOCAL" && !isSimulated(settings, cfg);
  let sent = 0;
  let failed = 0;
  let outOfTime = false;
  let disconnected = false;
  let throttled = false;
  let restricted = false;
  let setupProblem = false;
  let paymentProblem = false;
  let paymentErrorCode: number | null = null;
  let paymentErrorText: string | null = null;
  let canaryReached = false;
  const poolSize = options?.maxSend === 1 || local ? 1 : CONCURRENCY;

  await inPool(batch, poolSize, async (m) => {
    if (Date.now() > deadline) {
      outOfTime = true; // stays QUEUED for the next call
      return false;
    }
    if (throttled || restricted || setupProblem || paymentProblem || canaryReached) return false;

    // Concurrency guard: verify message status hasn't transitioned to SKIPPED while sitting in the dispatcher buffer
    const freshMsg = await db.message.findUnique({
      where: { id: m.id },
      select: { status: true },
    });
    if (freshMsg?.status === "SKIPPED") {
      return; // Canceled by concurrent opt-out webhook; strictly abort dispatch and do not send to Meta
    }

    // Fresh customer check to guard against concurrent opt-out or chat archiving
    const freshCust = await db.customer.findUnique({
      where: { id: m.customerId },
      select: { optedOut: true, deletedAt: true, unreachable: true, chatArchivedAt: true, chatArchiveExcludeCampaigns: true },
    });
    if (freshCust?.deletedAt || (freshCust?.chatArchivedAt && freshCust.chatArchiveExcludeCampaigns)) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: freshCust.deletedAt ? "Customer record is archived or deleted" : "Chat archived (excluded from campaigns)",
          errorCode: null,
        },
      });
      return;
    }
    if (freshCust?.optedOut || freshCust?.unreachable) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: freshCust.optedOut ? "Customer opted out" : "Number can't receive WhatsApp messages",
          errorCode: null,
        },
      });
      return;
    }
    if (m.customer.deletedAt || (m.customer.chatArchivedAt && m.customer.chatArchiveExcludeCampaigns)) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: m.customer.deletedAt ? "Customer record is archived or deleted" : "Chat archived (excluded from campaigns)",
          errorCode: null,
        },
      });
      return;
    }
    if (m.customer.optedOut || m.customer.unreachable) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: m.customer.optedOut ? "Customer opted out" : "Number can't receive WhatsApp messages",
          errorCode: null,
        },
      });
      return;
    }
    if (marketing && (!m.customer.optInAt || !m.customer.optInSource || m.customer.optInSource.includes("(WhatsApp: Yes)"))) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: "Consent unverified: missing attributable marketing opt-in record (optInAt/optInSource)",
        },
      });
      return;
    }
    const senderDigits = number?.displayPhone ? normalizePhone(number.displayPhone) : null;
    if (senderDigits && senderDigits === m.customer.phone) {
      await db.message.update({ where: { id: m.id }, data: { status: "SKIPPED", error: "Recipient is the sending WhatsApp number itself" } });
      return;
    }
    const until = paused.get(m.customerId);
    if (until) {
      await db.message.update({
        where: { id: m.id },
        data: { status: "SKIPPED", error: `Meta is holding back marketing to this customer until about ${fmtDate(until, "d MMM")}` },
      });
      return;
    }
    if (unread.has(m.customerId)) {
      await db.message.update({ where: { id: m.id }, data: { status: "SKIPPED", error: `Didn't open the last ${UNREAD_OFFERS} offers` } });
      return;
    }
    const why = busy.get(m.customerId);
    if (why) {
      await db.message.update({ where: { id: m.id }, data: { status: "SKIPPED", error: why } });
      return;
    }
    const freqPre = marketing ? freqMap.get(m.customerId) : null;
    if (freqPre?.blocked) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error:
            freqPre.blockedReason === "ROLLING_24H_CAP"
              ? "Protected by rolling 24-hour marketing frequency limit (1 per 24h across all numbers)"
              : "Protected by rolling 7-day marketing frequency limit (3 per 7 days across all numbers)",
        },
      });
      return;
    }
    const last = recent.get(m.customerId);
    if (last) {
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: gapPolicy.mode === "PER_NUMBER"
            ? `Already got an offer from this number within ${gapPolicy.gapHours} hours (last ${fmtDate(last, "d MMM, h:mm a")})`
            : `Already got an offer within ${gapPolicy.gapHours} hours (last ${fmtDate(last, "d MMM, h:mm a")})`,
        },
      });
      return;
    }
    // Shared atomic claim protocol with fixed global lock order (prevents deadlocks & same-second N1/N2 races):
    // 1. Portfolio capacity lock (clientId)
    // 2. WABA payment lock (clientId, wabaId)
    // 3. Sender capacity lock (senderId)
    // 4. Tenant-recipient lock (clientId, customerId) + Customer row FOR UPDATE
    // 5. Re-check Layer 1 rolling frequency governor & record durable MessageDeliveryAttempt reservation
    const claim = await db.$transaction(async (tx) => {
      const portfolioLockKey = `portfolio_cap:${campaign.clientId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${portfolioLockKey})::bigint)`;
      await acquireWabaPaymentLock(tx, campaign.clientId, wabaScope.wabaId);
      if (number?.id) {
        const senderLockKey = `sender_cap:${number.id}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${senderLockKey})::bigint)`;
      }
      const customerLockKey = `cust_mkt:${campaign.clientId}:${m.customerId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${customerLockKey})::bigint)`;

      const latestRun = await tx.campaignRun.findUnique({
        where: { id: run.id },
        select: { status: true, pauseReason: true },
      });
      if (!latestRun || latestRun.status !== "RUNNING" || latestRun.pauseReason === META_PAYMENT_PAUSE_REASON) {
        return { ok: false as const, reason: "RUN_PAUSED" as const };
      }
      if (await hasActiveWabaPaymentPause(campaign.clientId, wabaScope.wabaId, tx)) {
        return { ok: false as const, reason: "WABA_PAYMENT_PAUSED" as const };
      }

      // 1. Lock customer row FOR UPDATE so opt-out webhook, chat archive, and dispatch claim are strictly serialized
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          optedOut: boolean;
          unreachable: boolean;
          deletedAt: Date | null;
          chatArchivedAt: Date | null;
          chatArchiveExcludeCampaigns: boolean;
        }>
      >`
        SELECT "id", "optedOut", "unreachable", "deletedAt", "chatArchivedAt", "chatArchiveExcludeCampaigns"
        FROM "Customer"
        WHERE "id" = ${m.customerId}
        FOR UPDATE
      `;
      const cust = rows[0];
      const campaignArchivedOut = Boolean(cust?.chatArchivedAt && cust.chatArchiveExcludeCampaigns);
      if (!cust || cust.optedOut || cust.unreachable || cust.deletedAt || campaignArchivedOut) {
        await tx.message.updateMany({
          where: { id: m.id, status: "QUEUED" },
          data: {
            status: "SKIPPED",
            error: cust?.optedOut
              ? "Customer opted out"
              : cust?.deletedAt
                ? "Customer record is archived or deleted"
                : campaignArchivedOut
                  ? "Chat archived (excluded from campaigns)"
                  : "Number can't receive WhatsApp messages",
            errorCode: null,
          },
        });
        return { ok: false as const, reason: "OPTED_OUT_OR_INELIGIBLE" as const };
      }

      // 1b. Re-check Layer 1 rolling 24h/7d marketing frequency governor under the (clientId, customerId) lock
      // so concurrent campaigns on N1 and N2 can NEVER both claim the same customer.
      if (marketing) {
        const lockedFreq = await evaluateSingleCustomerFrequencyInTx(tx, campaign.clientId, m.customerId, new Date(), m.id);
        if (lockedFreq.blocked) {
          await tx.message.updateMany({
            where: { id: m.id, status: "QUEUED" },
            data: {
              status: "SKIPPED",
              error:
                lockedFreq.blockedReason === "ROLLING_24H_CAP"
                  ? "Protected by rolling 24-hour marketing frequency limit (1 per 24h across all numbers)"
                  : "Protected by rolling 7-day marketing frequency limit (3 per 7 days across all numbers)",
              errorCode: null,
            },
          });
          return { ok: false as const, reason: "FREQUENCY_PROTECTED" as const };
        }
      }

      // 2. Atomically claim message and mark SUBMITTING in-flight state
      const claimedMsg = await tx.message.updateMany({
        where: {
          id: m.id,
          status: "QUEUED",
          OR: [{ error: null }, { error: { not: "SUBMITTING" } }],
        },
        data: { error: "SUBMITTING" },
      });
      if (claimedMsg.count === 0) {
        return { ok: false as const, reason: "ALREADY_CLAIMED_OR_SKIPPED" as const };
      }

      // 3. Allocate monotonic attempt number & immutable attempt ledger row
      const agg = await tx.messageDeliveryAttempt.aggregate({
        where: { messageId: m.id },
        _max: { attemptNumber: true },
      });
      const attemptNumber = (agg._max.attemptNumber ?? 0) + 1;
      const attempt = await tx.messageDeliveryAttempt.create({
        data: {
          clientId: campaign.clientId,
          messageId: m.id,
          attemptNumber,
          idempotencyKey: `${m.id}:att:${attemptNumber}`,
          provider: settings.provider,
          status: "SUBMITTING",
          submittedAt: new Date(),
          requestSha256: computeAttemptRequestSha256({
            templateId: t.id,
            templateName: t.name,
            customerId: m.customerId,
            phone: m.customer.phone,
          }),
        },
        select: { id: true },
      });
      return { ok: true as const, attemptId: attempt.id };
    });

    if (!claim.ok) {
      if (claim.reason === "RUN_PAUSED" || claim.reason === "WABA_PAYMENT_PAUSED") {
        paymentProblem = true;
        return false;
      }
      return; // Canceled by concurrent opt-out or ineligible; strictly abort dispatch and do NOT call Meta
    }
    try {
      const res = await deliver(settings, t, m.customer, cfg, undefined, {
        messageId: m.id,
        bizOpaqueCallbackData: encodeAttemptCallbackData(claim.attemptId),
      });
      const prepared = await buildPreparedTemplateSnapshot({
        clientId: campaign.clientId,
        messageId: m.id,
        template: t,
        customer: m.customer,
        cfg,
        renderedText: res.text,
      });
      await db.$transaction(async (tx) => {
        const currentAttempt = await tx.messageDeliveryAttempt.findUnique({
          where: { id: claim.attemptId },
          select: { status: true, providerMessageId: true },
        });
        await tx.messageDeliveryAttempt.update({
          where: { id: claim.attemptId },
          data: {
            providerMessageId: currentAttempt?.providerMessageId ?? res.id,
            status: currentAttempt?.status === "SUBMITTING" ? "ACCEPTED" : undefined,
          },
        });

        const currentMsg = await tx.message.findUnique({
          where: { id: m.id },
          select: { status: true, waMessageId: true },
        });
        await tx.message.update({
          where: { id: m.id },
          data: {
            ...(currentMsg?.status === "QUEUED"
              ? { status: "SENT", error: null, errorCode: null }
              : {}),
            waMessageId: currentMsg?.waMessageId ?? res.id,
            simulated: res.simulated,
            provider: res.provider,
            body: res.text,
            templateName: t.name,
            senderId: settings.provider === "META" ? (number?.id ?? null) : null,
            sentAt: new Date(),
          },
        });
        await persistTemplateSnapshotIdempotent(tx, prepared);
        await maybeAutoUnarchiveOnActivity(m.customerId, { clientId: campaign.clientId, dbClient: tx });
      });
      sent++;
      pushToGoogleSheet(campaign.clientId, "CAMPAIGN_STATUS", {
        campaign: t.name,
        phone: m.customer.phone,
        status: "SENT",
        waMessageId: res.id,
        client: campaign.client.name || "Thabaal",
      });
      if (options?.maxSend && sent >= options.maxSend) {
        canaryReached = true;
        return false;
      }
    } catch (e) {
      const code = e instanceof MetaError ? (e.code ?? null) : null;
      const fbtraceId = e instanceof MetaError ? (e.fbtraceId ?? null) : null;
      const rawError = e instanceof Error ? e.message : String(e);
      const explained = explainError(code, rawError);

      if (sessionDown(e)) {
        disconnected = true;
        await db.messageDeliveryAttempt.update({
          where: { id: claim.attemptId },
          data: { status: "FAILED", errorCode: code, error: explained, fbtraceId, completedAt: new Date() },
        }).catch(() => {});
        await db.message.updateMany({ where: { id: m.id, status: "QUEUED" }, data: { error: null } }).catch(() => {});
        return false;
      }

      const isAmbiguousOutcome =
        !(e instanceof MetaError) &&
        /timeout|aborted|abort|econnreset|socket hang up|network|fetch failed|und_err/i.test(rawError);

      await db.messageDeliveryAttempt.update({
        where: { id: claim.attemptId },
        data: {
          status: isAmbiguousOutcome ? "UNKNOWN" : "FAILED",
          errorCode: code,
          error: isAmbiguousOutcome
            ? `Ambiguous provider outcome (slot kept reserved to avoid duplicate send): ${rawError.slice(0, 200)}`
            : explained,
          fbtraceId,
          completedAt: isAmbiguousOutcome ? null : new Date(),
        },
      }).catch(() => {});

      if (isAmbiguousOutcome) {
        // Keep attempt UNKNOWN so neither another campaign nor blind retry sends a duplicate!
        await db.message.update({
          where: { id: m.id },
          data: {
            status: "SKIPPED",
            provider: settings.provider,
            errorCode: null,
            error: "Delivery outcome unknown (network/timeout) — awaiting webhook reconciliation; no automatic resend",
          },
        }).catch(() => {});
        return;
      }
      if (isMetaPaymentDeliveryError(code)) {
        await db.message.update({
          where: { id: m.id },
          data: {
            status: "FAILED",
            provider: settings.provider,
            errorCode: code,
            error: explained,
            failedAt: new Date(),
            billable: false,
            templateName: t.name,
            senderId: settings.provider === "META" ? (number?.id ?? null) : null,
          },
        });
        failed++;
        paymentProblem = true;
        paymentErrorCode = code;
        paymentErrorText = rawError;
        return false;
      }
      const kind = metaError(code)?.kind;
      // Too fast, or Meta briefly down: leave it queued and try again shortly.
      if (kind === "rate" || kind === "temporary") {
        throttled = true;
        await db.message.updateMany({ where: { id: m.id, status: "QUEUED" }, data: { error: null } }).catch(() => {});
        return false;
      }
      // Token, permissions, or registration: every send would fail the same way, so keep the
      // message queued (noting why, for the Overview warning) and pause the run until it's fixed.
      if (kind && PAUSING_KINDS.includes(kind)) {
        setupProblem = true;
        await db.message.update({ where: { id: m.id }, data: { errorCode: code, error: explained } });
        return false;
      }
      // Restricted number: fail this one and stop the whole run.
      if (kind === "number-restricted") restricted = true;
      await db.message.update({
        where: { id: m.id },
        data: {
          status: "FAILED",
          provider: settings.provider,
          errorCode: code,
          error: explained,
          failedAt: new Date(),
        },
      });
      await applyFailure(m.customerId, code, rawError);
      failed++;
      pushToGoogleSheet(campaign.clientId, "CAMPAIGN_STATUS", {
        campaign: t.name,
        phone: m.customer.phone,
        status: "FAILED",
        waMessageId: "",
        client: campaign.client.name || "Thabaal",
      });
    }
    if (local) await sleep(LOCAL_GAP_MS[0] + Math.random() * (LOCAL_GAP_MS[1] - LOCAL_GAP_MS[0]));
  });

  if (paymentProblem) {
    await pauseWabaRunsForMetaPayment({
      clientId: campaign.clientId,
      wabaId: wabaScope.wabaId,
      triggerRunId: run.id,
      errorCode: paymentErrorCode,
      error: paymentErrorText,
    });
  } else if (disconnected) await pause("WAITING_CONNECTION", 2);
  else if (setupProblem) await pause("WAITING_CONNECTION", 30);
  else if (restricted) await pause("WAITING_QUALITY", 6 * 60);
  // Throttled: wait longer each time in a row (5, 10, 20… up to 120 minutes), never a tight retry loop.
  else if (throttled) await db.campaignRun.update({ where: { id: run.id }, data: { throttles: { increment: 1 }, nextBatchAt: new Date(Date.now() + throttleDelayMinutes(run.throttles + 1) * 60_000) } });
  // Controlled canary completed: schedule a short settle window before continuing remaining messages.
  else if (canaryReached && options?.canaryDelayNextBatchMs) {
    await db.campaignRun.updateMany({
      where: { id: run.id, status: "RUNNING", pauseReason: null },
      data: { nextBatchAt: new Date(Date.now() + options.canaryDelayNextBatchMs) },
    });
  }
  // Finish the rest of this batch on the next scheduler call instead of waiting a full interval.
  else if (outOfTime) {
    await db.campaignRun.updateMany({
      where: { id: run.id, status: "RUNNING", pauseReason: null },
      data: { nextBatchAt: new Date() },
    });
  }
  if (!throttled && sent > 0 && run.throttles > 0) await db.campaignRun.update({ where: { id: run.id }, data: { throttles: 0 } });

  await completeCampaignRunSafely(run.id, campaign.clientId, wabaScope.wabaId);
  return { sent, failed };
}

/** Due campaign runs: each sends what is due now. Safe to call concurrently (every run and batch is claimed first). */
async function processDueRuns(now: Date, deadline: number, paused: ReadonlySet<string>, only?: readonly string[]) {
  const runs = await db.campaignRun.findMany({
    where: {
      status: { in: ["RUNNING", "WAITING_TEMPLATE", "WAITING_CONNECTION", "WAITING_LIMIT", "WAITING_QUALITY", "WAITING_QUIET", "WAITING_FUNDS"] },
      OR: [{ pauseReason: null }, { pauseReason: { not: META_PAYMENT_PAUSE_REASON } }],
      nextBatchAt: { lte: now },
      campaign: { clientId: { notIn: [...paused], ...(only && { in: [...only] }) } },
    },
    select: { id: true },
    orderBy: { nextBatchAt: "asc" },
    take: 20,
  });
  let sent = 0;
  let failed = 0;
  for (const r of runs) {
    if (Date.now() > deadline) break;
    const res = await processRun(r.id, now, deadline);
    sent += res.sent;
    failed += res.failed;
  }
  return { runs: runs.length, sent, failed };
}

/** Businesses locked for an unpaid plan (lib/plan-access.ts): nothing goes out for them until they pay. */
const lockedNow = (now: Date) =>
  lockedClientIds(now).catch((e) => {
    console.error("Could not read plan locks", e);
    return new Set<string>();
  });

/**
 * Campaigns only: starts the due ones and sends what is due on running ones (the scheduler's campaign part).
 * `only` limits it to some businesses (tests share one database).
 */
export async function runDueCampaigns(now = new Date(), budgetMs = KICK_BUDGET_MS, only?: readonly string[]) {
  const paused = await lockedNow(now);
  const started = await startDueCampaigns(now, paused, only);
  // Read the clock again: a run started just now is due now, and sends its first batch in this same call.
  const r = await processDueRuns(new Date(), Date.now() + budgetMs, paused, only);
  return { campaignsStarted: started, runsProcessed: r.runs, sent: r.sent, failed: r.failed };
}

let lastKick = 0;

/**
 * Campaigns between scheduler calls, started from WhatsApp's webhook (message statuses and replies come in all day):
 * at most once a minute per server instance, so a due campaign or its next batch doesn't wait for the scheduler.
 * Null when it didn't run. Never throws.
 */
export async function kickCampaigns() {
  if (Date.now() - lastKick < KICK_GAP_MS) return null;
  lastKick = Date.now();
  return runDueCampaigns().catch((e) => {
    console.error("Campaign kick failed", e);
    return null;
  });
}

/** One tick of the scheduler. Safe to call often and concurrently. */
export async function dispatch() {
  const startedAt = Date.now();
  const deadline = startedAt + TIME_BUDGET_MS;
  const now = new Date();

  // Locked businesses and marketing-only ones (Orders switched off), read together.
  const [paused, ordersOff] = await Promise.all([
    lockedNow(now),
    db.client.findMany({ where: { disabledSections: { has: "orders" } }, select: { id: true } }).catch(() => []),
  ]);
  // Marketing-only businesses: no order-based messages (reorder, unpaid-order, win-back).
  const noOrders = new Set(paused);
  for (const c of ordersOff) noOrders.add(c.id);
  const campaignsStarted = await startDueCampaigns(now, paused);
  // Each step runs only while there is time left; a failure is logged and the next step still runs.
  const step = async (name: string, fn: () => Promise<unknown>) => {
    if (Date.now() < deadline) await fn().catch((e) => console.error(`${name} failed`, e));
  };
  // Numbers' limits not checked for hours are asked again alongside the campaigns (a batch asks Meta itself when its
  // number's limit is old, and Meta's limit never holds sends back).
  const numbersRefreshed = refreshStaleNumbers().catch((e) => console.error("Could not refresh number status", e));
  // A run started just now is due now (its first batch goes in this same call, not the next one).
  const { runs, sent, failed } = await processDueRuns(new Date(), deadline, paused);
  // Independent chains run side by side; inside each chain the order stays as it was.
  await Promise.all([
    numbersRefreshed,
    // Messages to customers, one after another, so each step sees what the one before sent (and the names filled in).
    (async () => {
      await step("Refill reminders", () => sendRefillReminders(now, noOrders));
      await step("Order name backfill", () => backfillOrderNames());
      await step("Customer name backfill", () => backfillCustomerNames());
      await step("Order expiry", () => expireUnfinishedOrders(now, noOrders));
      await step("Order nudges", () => nudgeUnfinishedOrders(now, noOrders));
      await step("Payment reminders", () => remindUnpaidOrders(now, 20, noOrders));
      await step("Lifecycle tags", () => refreshLifecycleTags());
      await step("Win-back", () => sendWinbacks(now, noOrders));
    })(),
    // Google Sheets: the old Apps Script sheets, then connected Google Sheets (lib/gsheet) for anything a live update missed.
    (async () => {
      await step("Sheet sync", () => syncDueSheets(now));
      await step("Google Sheet live sync", () => syncAllSheets(deadline));
    })(),
    // Messages from Thabaal to business owners (admin › Messages): automatic payment reminders, then anything due.
    (async () => {
      await step("Owner reminders", () => queueAutoReminders(now));
      await step("Owner messages", () => processOwnerMessages(now, deadline));
    })(),
    // Claims on handled WhatsApp messages (lib/engine/inbound.ts) are only needed while Meta might retry.
    step("Inbound claim cleanup", () => pruneInbound(now)),
    step("Scheduled bot waits", () => processScheduledBotJobs(now)),
    step("Bot action outbox", () => processBotActionOutbox(now)),
    step("Razorpay cancellation outbox", () => processPendingRazorpayCancellations(now)),
    step("AI reservation lease reclaim", () => reclaimAllExpiredAiLeases(now)),
  ]);
  await db.setting.upsert({ where: { id: 1 }, update: { lastDispatchAt: now }, create: { id: 1, lastDispatchAt: now } });
  await evaluateVpsUsageAlerts({ now }).catch((e) => console.error("[VPS_ALERT] Usage alert evaluation failed", e));
  return { campaignsStarted, runsProcessed: runs, sent, failed, ms: Date.now() - startedAt };
}
