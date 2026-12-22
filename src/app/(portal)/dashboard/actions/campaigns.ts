"use server";

import { fromZonedTime } from "date-fns-tz";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { CampaignConcurrencyError, CampaignMediaPreflightError, CampaignSenderQualityError, dispatch, processRun, startRun } from "@/lib/dispatcher";
import { APP_TZ } from "@/lib/format";
import { retryHeldBack, SKIP_CODES, SKIP_DAYS } from "@/lib/held";
import { assertFrozenCohortImmutable, audienceTagCustomerIds, campaignAudienceWhere } from "@/lib/audiences";
import { withCampaignEligibleCustomer } from "@/lib/chat-archive";
import { AUDIENCE_PREFIX, decodeTags, TAGS_PREFIX } from "@/lib/audience-tags";
import { getSettings, templateSendable } from "@/lib/provider";
import { unmappedVars, type VarMap } from "@/lib/template";
import { isQuietTime } from "@/lib/rules";
import { computeNextRun, INACTIVE_TAG, TEST_TAG } from "@/lib/schedule";
import { INACTIVE_GROUPS, inactiveCandidates, moveToInactive, type InactiveGroup } from "@/lib/inactive";
import { assertSenderHealthy, senderFor, SenderHealthError } from "@/lib/senders";
import { RISK_POLICY_VERSION } from "@/lib/marketing-frequency-shared";
import {
  computeDirectCampaignImpact,
  computeSevenWaySplitPreview,
  evaluateDraftDrift,
  findEquivalentTemplateOnWaba,
  getCampaignFamilyIds,
  getRecentCampaignSuggestions,
  rankSendersByAffinity,
  resolveCooldownCustomerIds,
  resolveRecoveryPlanServerSide,
  type CombinedSplitPreview,
  type DirectCampaignImpactPreview,
  type DraftDriftReport,
  type PreviousCampaignStrategy,
  type RecentCampaignSuggestion,
  type SenderAffinityCandidate,
} from "@/lib/previous-campaign-planner";
import { mine, readCurrentSessionUserId, requireAdmin, requireManager } from "@/lib/session";
import { sendToCustomer } from "./send";
import type { ActionResult } from "./templates";
import { trackPress } from "@/lib/usage";
import { notOpeningOffers } from "@/lib/engagement";
import { cleanSegments, segmentSummary, type SegmentSummary } from "@/lib/engagement-segments";
import { planCapacityBlock } from "@/lib/subscription";
import { canSendLiveOutbound } from "@/lib/workspace-guard";
import {
  acquireWabaPaymentLock,
  checkWabaAccountHealth,
  hasActiveWabaPaymentPause,
  META_PAYMENT_PAUSE_REASON,
  requeuePaymentFailedMessagesInTx,
  resolveCampaignWabaScope,
} from "@/lib/meta-payment";

export type CampaignInput = {
  name: string;
  templateId: string;
  /** WhatsApp number to send from; empty uses the client's default. */
  senderId: string;
  audienceTag: string;
  scheduleType: "ONCE" | "WEEKLY";
  daysOfWeek: number[];
  sendTime: string;
  runDate: string; // yyyy-MM-dd, ONCE only
  batchSize: number;
  intervalMinutes: number;
  active: boolean;
  /** Customers added by hand on top of "Send to", and customers left out of it. */
  includeIds: string[];
  excludeIds: string[];
  /** Leave out people who didn't open their last offers (lib/engagement.ts). */
  skipUnread: boolean;
  /** Engagement segments to send to, on top of "Send to" (lib/engagement-segments.ts); empty = no segment filter. */
  segments?: string[];
  /** Strategy when audience contains contacts in marketing cooldown */
  cohortStrategy?: "ALL_ELIGIBLE" | "SPLIT_CHILD_DRAFT" | "DEFER_ALL";
  /** Latest unlock timestamp (ISO string) for the cooldown cohort */
  childCohortRunAt?: string;
  /** Compact server-resolved plan for previous-campaign recovery / multi-number split (Zero browser ID dumping). */
  previousCampaignPlan?: {
    sourceCampaignId: string;
    strategy: PreviousCampaignStrategy;
    splitSecondRunAt?: string;
    riskAck?: {
      accepted: boolean;
      audienceFingerprint: string;
      impactHash?: string;
      riskPolicyVersion: string;
    };
  };
  /** Level 3 Impact Receipt acknowledgment for direct (Persona B) campaigns with same-offer repeat or material overlap. */
  directImpactAck?: {
    accepted: boolean;
    impactHash: string;
    riskPolicyVersion: string;
  };
};

/** At most this many people added or left out by hand (each list). */
const MAX_HAND_PICKED = 500;

/** The ids among these that are this client's customers, once each. */
async function ownCustomers(clientId: string, ids: unknown): Promise<string[]> {
  const list = Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === "string" && /^[a-z0-9]{10,40}$/i.test(x)))].slice(0, MAX_HAND_PICKED) : [];
  if (!list.length) return [];
  return (await db.customer.findMany({ where: withCampaignEligibleCustomer({ clientId, deletedAt: null, id: { in: list } }), select: { id: true } })).map((c) => c.id);
}

function refresh(campaignId?: string) {
  safeRevalidatePath("/dashboard", "layout");
  safeRevalidatePath("/dashboard/campaigns");
  if (campaignId) {
    safeRevalidatePath(`/dashboard/campaigns/${campaignId}`);
  }
}

export async function saveCampaign(id: string | null, input: CampaignInput): Promise<ActionResult> {
  trackPress("campaign.save");
  const s = id ? await requireManager() : await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const existing = id ? await db.campaign.findUnique({ where: { id }, select: { clientId: true, audienceTag: true, includeIds: true } }) : null;
  if (id && (!existing || !mine(s, existing.clientId))) return { ok: false, message: "Campaign not found." };
  const clientId = existing?.clientId ?? s.clientId!;

  // Server-side immutability for frozen cohorts: reject audience changes on an already frozen campaign
  if (existing) {
    assertFrozenCohortImmutable(existing, input);
  }

  const errors: string[] = [];
  if (!input.name.trim()) errors.push("Give the campaign a name.");
  const template = await db.template.findUnique({ where: { id: input.templateId, clientId } });
  if (!template) errors.push("Choose a template.");
  else if (template.category === "AUTHENTICATION") errors.push("Authentication templates can't be used in campaigns.");
  else {
    const missing = unmappedVars({ category: template.category, body: template.body, variables: template.variables as VarMap });
    if (missing.length) errors.push(`"${template.name}" has no value set for ${missing.map((n) => `{{${n}}}`).join(", ")}. Set it in Templates first, or every customer would get their name there.`);
  }
  const { number: sender } = await senderFor(clientId, input.senderId || null);
  if (input.senderId && sender?.id !== input.senderId) errors.push("Choose a number to send from.");
  if (template && sender && template.businessAccountId && template.businessAccountId !== sender.businessAccountId)
    errors.push(`"${template.name}" is approved in a different WhatsApp account than ${sender.label}. Pick a template from that number's account.`);
  if (input.active && template?.category === "MARKETING") {
    try {
      await assertSenderHealthy(clientId, input.senderId || null, "MARKETING");
    } catch (err) {
      if (err instanceof SenderHealthError) {
        errors.push(err.message);
      }
    }
  }
  let scheduleType = input.scheduleType;
  let sendTime = input.sendTime;
  let runDate = input.runDate;
  let deferRunAt: Date | null = null;

  if (input.cohortStrategy === "DEFER_ALL" && input.childCohortRunAt) {
    const deferDate = new Date(input.childCohortRunAt);
    if (!isNaN(deferDate.getTime())) {
      scheduleType = "ONCE";
      deferRunAt = deferDate;
      const dFormatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: APP_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      runDate = dFormatter.format(deferDate);
      const tFormatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: APP_TZ,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      sendTime = tFormatter.format(deferDate);
    }
  }

  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(sendTime)) errors.push("Choose a send time.");
  if (scheduleType === "WEEKLY" && !input.daysOfWeek.length) errors.push("Pick at least one day of the week.");
  if (input.audienceTag.startsWith(TAGS_PREFIX) && !decodeTags(input.audienceTag)?.tags.length) errors.push('Pick at least one tag under "Send to", or choose All customers.');
  if (input.audienceTag.startsWith(AUDIENCE_PREFIX)) {
    const audId = input.audienceTag.slice(AUDIENCE_PREFIX.length);
    const aud = await db.audience.findFirst({ where: { id: audId, clientId } });
    if (!aud) errors.push("The selected saved audience does not exist or has been deleted.");
  }
  if (scheduleType === "ONCE" && !/^\d{4}-\d{2}-\d{2}$/.test(runDate)) errors.push("Choose a date.");
  if (!Number.isInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > 1000) errors.push("Batch size must be between 1 and 1,000.");
  if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 1 || input.intervalMinutes > 1440)
    errors.push("Interval must be between 1 and 1,440 minutes.");

  // Say it now instead of letting the campaign wait silently: marketing isn't sent in quiet hours.
  if (template?.category === "MARKETING" && /^([01]\d|2[0-3]):[0-5]\d$/.test(sendTime)) {
    const client = await db.client.findUnique({ where: { id: clientId }, select: { quietFrom: true, quietTo: true } });
    if (client && isQuietTime(client, sendTime))
      errors.push(`${sendTime} is inside quiet hours (${client.quietFrom} to ${client.quietTo}), so marketing would be held. Pick a time outside them, or turn quiet hours off for this client.`);
  }
  if (errors.length) return { ok: false, errors };

  const runAt = deferRunAt ?? (scheduleType === "ONCE" ? fromZonedTime(`${runDate}T${sendTime}:00`, APP_TZ) : null);
  if (runAt && runAt <= new Date() && input.active) return { ok: false, errors: ["That date and time has already passed."] };

  const [includeIds, excludeIds] = await Promise.all([ownCustomers(clientId, input.includeIds), ownCustomers(clientId, input.excludeIds)]);
  const cleanedSegs = cleanSegments(input.segments);

  // If a compact previous-campaign recovery/split plan was provided, resolve exact IDs server-side
  // (bypasses manual 500-contact cap safely up to MAX_COHORT_IDS = 5000, enforces lineage & risk-ack binding).
  let resolvedPlan: Awaited<ReturnType<typeof resolveRecoveryPlanServerSide>> | null = null;
  if (input.previousCampaignPlan && !existing?.audienceTag?.startsWith("cohort:")) {
    const planInput = input.previousCampaignPlan;
    const scheduleKey = `${scheduleType}:${runDate}:${sendTime}:${[...new Set(input.daysOfWeek)].sort().join(",")}`;
    resolvedPlan = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: planInput.sourceCampaignId,
      strategy: planInput.strategy,
      currentSenderId: input.senderId || null,
      currentAudienceTag: input.audienceTag.trim() || null,
      includeIds,
      excludeIds,
      segments: cleanedSegs,
      templateId: input.templateId,
      scheduleKey,
      splitSecondRunAt: planInput.splitSecondRunAt ?? null,
    });
    if (!resolvedPlan.ok) return { ok: false, errors: [resolvedPlan.error] };

    // Verify durable Risk Modal acknowledgment when combining cross-number recent recipients
    if (planInput.strategy === "COMBINE_ALL_ELIGIBLE" && resolvedPlan.crossNumberRecentCount > 0) {
      const ack = planInput.riskAck;
      if (
        !ack ||
        ack.accepted !== true ||
        ack.riskPolicyVersion !== RISK_POLICY_VERSION ||
        ack.audienceFingerprint !== resolvedPlan.audienceFingerprint
      ) {
        return {
          ok: false,
          errors: [
            "Audience, sender, template, or schedule changed since risk confirmation. Please review and confirm the cross-number risk modal again.",
          ],
        };
      }
    }
  }

  // Verify optional Level 3 Direct Impact Receipt acknowledgment when submitted by Persona B
  let verifiedDirectImpact: DirectCampaignImpactPreview | null = null;
  if (!resolvedPlan && input.directImpactAck?.accepted && template?.category === "MARKETING") {
    const scheduleKey = `${scheduleType}:${runDate}:${sendTime}:${[...new Set(input.daysOfWeek)].sort().join(",")}`;
    const liveDirect = await computeDirectCampaignImpact(clientId, {
      excludeCampaignId: id,
      currentSenderId: input.senderId || null,
      currentAudienceTag: input.audienceTag.trim() || null,
      includeIds: includeIds.filter((x) => !excludeIds.includes(x)),
      excludeIds,
      segments: cleanedSegs,
      templateId: input.templateId,
      scheduleKey,
    });
    if (
      input.directImpactAck.riskPolicyVersion !== RISK_POLICY_VERSION ||
      input.directImpactAck.impactHash !== liveDirect.impactHash
    ) {
      return {
        ok: false,
        errors: [
          "Campaign audience, template, schedule, or competing campaigns changed since your Impact Receipt confirmation. Please review the updated impact and confirm again.",
        ],
      };
    }
    verifiedDirectImpact = liveDirect;
  }

  const data = {
    includeIds: resolvedPlan?.ok ? resolvedPlan.primary.includeIds : includeIds.filter((x) => !excludeIds.includes(x)),
    excludeIds: resolvedPlan?.ok ? resolvedPlan.primary.excludeIds : excludeIds,
    skipUnread: input.skipUnread === true,
    segments: resolvedPlan?.ok ? [] : cleanedSegs,
    name: input.name.trim(),
    templateId: input.templateId,
    senderId: input.senderId || null,
    audienceTag: resolvedPlan?.ok ? resolvedPlan.primary.audienceTag : input.audienceTag.trim() || null,
    originCampaignId: resolvedPlan?.ok ? resolvedPlan.primary.originCampaignId : undefined,
    scheduleType,
    daysOfWeek: scheduleType === "WEEKLY" ? [...new Set(input.daysOfWeek)].sort() : [],
    sendTime,
    runAt,
    timezone: APP_TZ,
    batchSize: input.batchSize,
    intervalMinutes: input.intervalMinutes,
    active: input.active,
  };
  const nextRunAt = input.active ? computeNextRun(data) : null;

  // Fix legacy SPLIT_CHILD_DRAFT bug: resolve actual cooldown customer IDs server-side BEFORE tx!
  const legacyCooldown =
    !resolvedPlan && input.cohortStrategy === "SPLIT_CHILD_DRAFT"
      ? await resolveCooldownCustomerIds(clientId, {
          audienceTag: input.audienceTag.trim() || null,
          includeIds: includeIds.filter((x) => !excludeIds.includes(x)),
          excludeIds,
          segments: cleanedSegs,
          senderId: input.senderId || null,
        })
      : null;

  const saved = await db.$transaction(async (tx) => {
    const primary = id
      ? await tx.campaign.update({ where: { id }, data: { ...data, nextRunAt } })
      : await tx.campaign.create({ data: { ...data, clientId, nextRunAt } });

    // Durable append-only Risk Modal / Impact Receipt audit record (zero raw phone numbers)
    if (resolvedPlan?.ok && input.previousCampaignPlan?.strategy === "COMBINE_ALL_ELIGIBLE" && resolvedPlan.crossNumberRecentCount > 0) {
      const actorUserId = (await readCurrentSessionUserId()) ?? "unknown";
      await tx.campaignPolicyAck.create({
        data: {
          clientId,
          campaignId: primary.id,
          actorUserId,
          riskPolicyVersion: RISK_POLICY_VERSION,
          strategy: input.previousCampaignPlan.strategy,
          marketingGapScope: resolvedPlan.marketingGapScope,
          selectedSenderIds: sender ? [sender.id] : [],
          sourceCampaignId: input.previousCampaignPlan.sourceCampaignId,
          crossNumberRecentCount: resolvedPlan.crossNumberRecentCount,
          frequencyWarningCount: resolvedPlan.frequencyWarningCount,
          portfolioCapacitySnapshot: resolvedPlan.portfolioCapacitySnapshot,
          audienceFingerprint: resolvedPlan.audienceFingerprint,
        },
      });
    } else if (verifiedDirectImpact && verifiedDirectImpact.requiresReceiptAck) {
      const actorUserId = (await readCurrentSessionUserId()) ?? "unknown";
      const clientRow = await tx.client.findUnique({ where: { id: clientId }, select: { marketingGapScope: true } });
      await tx.campaignPolicyAck.create({
        data: {
          clientId,
          campaignId: primary.id,
          actorUserId,
          riskPolicyVersion: RISK_POLICY_VERSION,
          strategy: "DIRECT_IMPACT_ACK",
          marketingGapScope: clientRow?.marketingGapScope ?? "PORTFOLIO",
          selectedSenderIds: sender ? [sender.id] : [],
          sourceCampaignId: verifiedDirectImpact.overlappingCampaigns[0]?.campaignId ?? null,
          crossNumberRecentCount: verifiedDirectImpact.sameTemplateRepeatCount,
          frequencyWarningCount: verifiedDirectImpact.tenantFrequencyProtected,
          portfolioCapacitySnapshot: null,
          audienceFingerprint: verifiedDirectImpact.impactHash,
        },
      });
    }

    // Create linked Part 2 Draft for SPLIT_TWO_BATCHES (exact resolved cross-number cohort)
    if (resolvedPlan?.ok && resolvedPlan.secondary && resolvedPlan.secondary.includeIds.length > 0) {
      await tx.campaign.create({
        data: {
          clientId,
          name: `${data.name} — Part 2 (After ${resolvedPlan.sourceCampaignName.slice(0, 40)})`,
          templateId: data.templateId,
          senderId: data.senderId,
          originCampaignId: resolvedPlan.secondary.originCampaignId,
          audienceTag: resolvedPlan.secondary.audienceTag,
          includeIds: resolvedPlan.secondary.includeIds,
          excludeIds: resolvedPlan.secondary.excludeIds,
          skipUnread: data.skipUnread,
          segments: [],
          scheduleType: "ONCE",
          sendTime: resolvedPlan.secondary.sendTime,
          runAt: resolvedPlan.secondary.runAt,
          timezone: APP_TZ,
          batchSize: data.batchSize,
          intervalMinutes: data.intervalMinutes,
          active: false,
          nextRunAt: null,
        },
      });
    } else if (legacyCooldown && legacyCooldown.ids.length > 0) {
      const childRunAt =
        legacyCooldown.latestUnlockAt ??
        (input.childCohortRunAt && !isNaN(new Date(input.childCohortRunAt).getTime())
          ? new Date(input.childCohortRunAt)
          : new Date(Date.now() + 72 * 3_600_000));
      const childSendTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: APP_TZ,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(childRunAt);
      await tx.campaign.create({
        data: {
          clientId,
          name: `${data.name} — Cooldown Cohort (Part 2)`,
          templateId: data.templateId,
          senderId: data.senderId,
          originCampaignId: primary.originCampaignId ?? primary.id,
          audienceTag: "cohort:frozen",
          includeIds: legacyCooldown.ids,
          excludeIds: [],
          skipUnread: data.skipUnread,
          segments: [],
          scheduleType: "ONCE",
          sendTime: childSendTime,
          runAt: childRunAt,
          timezone: APP_TZ,
          batchSize: data.batchSize,
          intervalMinutes: data.intervalMinutes,
          active: false,
          nextRunAt: null,
        },
      });
    }

    return primary;
  });

  // Batch size and interval apply to runs already in progress from their next batch.
  refresh(saved.id);
  const successMsg =
    resolvedPlan?.ok && resolvedPlan.secondary
      ? `Campaign saved! Part 2 Draft created for ${resolvedPlan.secondary.includeIds.length.toLocaleString("en-IN")} contacts.`
      : input.cohortStrategy === "SPLIT_CHILD_DRAFT"
        ? id
          ? "Campaign updated and Part 2 cooldown draft created."
          : "Campaign created and Part 2 cooldown draft created."
        : input.cohortStrategy === "DEFER_ALL"
          ? id
            ? "Campaign updated and deferred until audience unlocks."
            : "Campaign created and deferred until audience unlocks."
          : id
            ? "Campaign updated."
            : "Campaign created.";
  return { ok: true, id: saved.id, message: successMsg };
}

export async function toggleCampaign(id: string, active: boolean): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id }, include: { template: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  if (active) {
    const paymentPausedRun = await db.campaignRun.findFirst({
      where: { campaignId: id, status: "WAITING_FUNDS", pauseReason: META_PAYMENT_PAUSE_REASON },
      select: { id: true },
    });
    if (paymentPausedRun) {
      return {
        ok: false,
        message: "This campaign is paused for a Meta WhatsApp billing or eligibility issue. Confirm resolution before resuming.",
      };
    }
  }
  if (active && c.template?.category === "MARKETING") {
    try {
      await assertSenderHealthy(c.clientId, c.senderId, "MARKETING");
    } catch (err) {
      if (err instanceof SenderHealthError) {
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }
  const nextRunAt = active ? computeNextRun(c) : null;
  if (active && !nextRunAt) return { ok: false, message: "Nothing left to schedule. Edit the date or days first." };
  await db.campaign.update({ where: { id }, data: { active, nextRunAt } });
  refresh();
  return { ok: true, message: active ? "Campaign resumed." : "Campaign paused." };
}

export async function deleteCampaign(id: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const owner = await db.campaign.findUnique({ where: { id }, select: { clientId: true } });
  if (!owner || !mine(s, owner.clientId)) return { ok: false, message: "Campaign not found." };
  await db.message.deleteMany({ where: { run: { campaignId: id }, status: "QUEUED" } });
  await db.campaign.delete({ where: { id } });
  refresh();
  return { ok: true, message: "Campaign deleted. Sent messages stay in the log." };
}

export async function runCampaignNow(id: string): Promise<ActionResult> {
  trackPress("campaign.run");
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id }, include: { template: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  const liveCheck = await canSendLiveOutbound(c.clientId, "campaign dispatch");
  if (!liveCheck.allowed) {
    return { ok: false, message: liveCheck.reason || "Live campaign dispatch is locked in Demo Mode. Subscribe to a plan to start live broadcasting." };
  }
  if (!templateSendable(await getSettings(), c.template)) return { ok: false, message: "The template isn't approved by Meta yet." };
  const busy = await db.campaignRun.findFirst({ where: { campaignId: id, status: { in: ["RUNNING", "WAITING_TEMPLATE", "WAITING_CONNECTION", "WAITING_LIMIT", "WAITING_QUALITY", "WAITING_QUIET", "WAITING_FUNDS"] } } });
  if (busy) return { ok: false, message: "This campaign is already sending. Wait for it to finish or stop it." };
  const wabaScope = await resolveCampaignWabaScope(c.clientId, c.senderId);
  if (await hasActiveWabaPaymentPause(c.clientId, wabaScope.wabaId)) {
    return {
      ok: false,
      message: "Campaign dispatch is paused on this WhatsApp Business Account because Meta reported a billing or eligibility issue. Resolve it and resume the paused campaign first.",
    };
  }
  const block = await planCapacityBlock(c.clientId, "camp");
  if (block) return { ok: false, message: block };
  if (c.template.category === "MARKETING") {
    try {
      await assertSenderHealthy(c.clientId, c.senderId, "MARKETING");
    } catch (err) {
      if (err instanceof SenderHealthError) {
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }
  try {
    const run = await startRun(c, new Date(), { permanentDedupe: true });
    await dispatch();
    refresh();
    return { ok: true, message: `Started: ${run.total} customer${run.total === 1 ? "" : "s"} queued, ${c.batchSize} every ${c.intervalMinutes} min.` };
  } catch (err) {
    if (err instanceof CampaignConcurrencyError) {
      return { ok: false, message: "This campaign is already being dispatched by another process. Please wait." };
    }
    if (err instanceof CampaignMediaPreflightError) {
      return { ok: false, message: err.message };
    }
    if (err instanceof CampaignSenderQualityError) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
}

export async function resendCampaignNow(id: string): Promise<ActionResult> {
  trackPress("campaign.resend");
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id }, include: { template: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  const liveCheck = await canSendLiveOutbound(c.clientId, "campaign dispatch");
  if (!liveCheck.allowed) {
    return { ok: false, message: liveCheck.reason || "Live campaign dispatch is locked in Demo Mode. Subscribe to a plan to start live broadcasting." };
  }
  if (!templateSendable(await getSettings(), c.template)) return { ok: false, message: "The template isn't approved by Meta yet." };
  const busy = await db.campaignRun.findFirst({ where: { campaignId: id, status: { in: ["RUNNING", "WAITING_TEMPLATE", "WAITING_CONNECTION", "WAITING_LIMIT", "WAITING_QUALITY", "WAITING_QUIET", "WAITING_FUNDS"] } } });
  if (busy) return { ok: false, message: "This campaign is already sending. Wait for it to finish or stop it." };
  const wabaScope = await resolveCampaignWabaScope(c.clientId, c.senderId);
  if (await hasActiveWabaPaymentPause(c.clientId, wabaScope.wabaId)) {
    return {
      ok: false,
      message: "Campaign dispatch is paused on this WhatsApp Business Account because Meta reported a billing or eligibility issue. Resolve it and resume the paused campaign first.",
    };
  }
  const block = await planCapacityBlock(c.clientId, "camp");
  if (block) return { ok: false, message: block };
  if (c.template.category === "MARKETING") {
    try {
      await assertSenderHealthy(c.clientId, c.senderId, "MARKETING");
    } catch (err) {
      if (err instanceof SenderHealthError) {
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }
  try {
    const run = await startRun(c, new Date(), { allowResend: true });
    await dispatch();
    refresh();
    return { ok: true, message: `Resent: ${run.total} customer${run.total === 1 ? "" : "s"} queued, ${c.batchSize} every ${c.intervalMinutes} min.` };
  } catch (err) {
    if (err instanceof CampaignConcurrencyError) {
      return { ok: false, message: "This campaign is already being dispatched by another process. Please wait." };
    }
    if (err instanceof CampaignMediaPreflightError) {
      return { ok: false, message: err.message };
    }
    if (err instanceof CampaignSenderQualityError) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
}

/**
 * Sends the campaign's message once to the client's customers tagged "test" (your own numbers),
 * from the campaign's number, so you can see it before real customers do. Skips quiet hours
 * and the gap between offers, because these are your numbers.
 */
export async function sendCampaignTest(id: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id }, select: { clientId: true, templateId: true, senderId: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  const testers = await db.customer.findMany({
    where: { clientId: c.clientId, tags: { has: TEST_TAG }, deletedAt: null, optedOut: false, unreachable: false },
    select: { id: true, name: true },
    take: 5,
  });
  if (!testers.length) return { ok: false, message: `No reachable customers are tagged "${TEST_TAG}". Add that tag to your own number on the Customers page.` };

  const liveCheck = await canSendLiveOutbound(c.clientId, "test send");
  if (!liveCheck.allowed) {
    return { ok: true, message: `[DEMO SIMULATION] Campaign test preview simulated for ${testers.map((t) => t.name).join(", ")}. In Demo Mode, messages are not sent to real phones.` };
  }

  // Explicit TEST_PREVIEW purpose: allowed to message designated test contacts even if chat-archived,
  // and must never trigger auto-unarchive when Keep Archived is OFF.
  const results = await Promise.all(
    testers.map((t) => sendToCustomer(t.id, c.templateId, c.senderId, true, undefined, undefined, { skipAutoUnarchive: true })),
  );
  const failed = results.filter((r) => !r.ok);
  return failed.length
    ? { ok: false, message: `Test failed: ${failed[0].message}` }
    : { ok: true, message: `Test sent to ${testers.map((t) => t.name).join(", ")}. Check your phone.` };
}

/**
 * Sends this campaign's held-back messages (Meta error 131049) once more, the suggestion on the campaign page once
 * 24 hours have passed. Same rules as a normal send.
 */
export async function retryHeldBackNow(campaignId: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id: campaignId }, select: { clientId: true } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  const r = await retryHeldBack({ campaignId });
  refresh();
  if (!r.retried && !r.failed) {
    return { ok: false, message: r.waiting.length ? `Nothing sent yet: ${[...new Set(r.waiting)].join(", ")}. Try again later.` : "No held-back messages are ready to send again." };
  }
  return {
    ok: true,
    message: `Retried ${r.retried + r.failed}: ${r.retried} sent${r.failed ? `, ${r.failed} failed again` : ""}.`,
  };
}

/** The business a campaign form works for: the campaign's own, else the one open now. Null when not allowed. */
async function formClient(campaignId: string | null) {
  const s = await requireManager();
  if ("denied" in s) return null;
  if (!campaignId) return s.clientId ?? null;
  const c = await db.campaign.findUnique({ where: { id: campaignId }, select: { clientId: true } });
  return c && mine(s, c.clientId) ? c.clientId : null;
}

/** The engagement groups right now, for the campaign form to refresh its counts while it is open. */
export async function liveSegmentSummary(
  campaignId: string | null,
  audienceTag?: string | null,
): Promise<SegmentSummary | null> {
  const clientId = await formClient(campaignId);
  if (!clientId) return null;

  const customerIds = await audienceTagCustomerIds(clientId, audienceTag);
  return customerIds === null ? segmentSummary(clientId) : segmentSummary(clientId, { customerIds });
}

export type MultiTagBreakdown = {
  tag: string;
  customers: number;
  eligible: number;
  unreachable: number;
  paused: number;
  optedOut: number;
  segments: {
    firstTime: number;
    reached: number;
    seen: number;
    dormant: number;
  };
};

/** Individual breakdown for each tag when multiple tags are selected */
export async function liveMultiTagSummaries(
  campaignId: string | null,
  audienceTag?: string | null,
): Promise<MultiTagBreakdown[] | null> {
  const clientId = await formClient(campaignId);
  if (!clientId || !audienceTag) return null;

  const { decodeTags } = await import("@/lib/audience-tags");
  const decoded = decodeTags(audienceTag);
  if (!decoded || decoded.tags.length <= 1) return null;

  const results: MultiTagBreakdown[] = [];
  for (const tag of decoded.tags) {
    const summary = await liveSegmentSummary(campaignId, tag);
    if (summary) {
      const seg = summary.segments;
      results.push({
        tag,
        customers: summary.totals.customers,
        eligible: summary.totals.eligible,
        unreachable: summary.totals.unreachable + summary.totals.invalidNumber,
        paused: summary.totals.paused,
        optedOut: summary.totals.optedOut,
        segments: {
          firstTime: seg.new?.eligible ? seg.new.eligible + seg.new.excluded : 0,
          reached: seg.reached?.eligible ? seg.reached.eligible + seg.reached.excluded : 0,
          seen: (seg.seen?.eligible ? seg.seen.eligible + seg.seen.excluded : 0) + (seg.engaged?.eligible ? seg.engaged.eligible + seg.engaged.excluded : 0),
          dormant: seg.dormant?.eligible ? seg.dormant.eligible + seg.dormant.excluded : 0,
        },
      });
    }
  }
  return results;
}

/**
 * Who a campaign form's choices reach right now: how many customers ("Send to", plus people added, minus people left
 * out), how many of them didn't open their last offers, and the test numbers (tagged "test") still in it.
 */
export async function countCampaignAudience(
  campaignId: string | null,
  audienceTag: string,
  people: { includeIds?: string[]; excludeIds?: string[]; segments?: string[]; templateId?: string } = {},
): Promise<{ ok: boolean; n: number; unread?: number; testIds?: string[] }> {
  const clientId = await formClient(campaignId);
  if (!clientId) return { ok: false, n: 0 };

  let requirePositiveConsent = false;
  if (people.templateId) {
    const t = await db.template.findUnique({ where: { id: people.templateId, clientId }, select: { category: true } });
    if (t?.category === "MARKETING") {
      requirePositiveConsent = true;
    }
  }

  const where = await campaignAudienceWhere(
    clientId,
    audienceTag.trim() || null,
    {
      includeIds: await ownCustomers(clientId, people.includeIds),
      excludeIds: await ownCustomers(clientId, people.excludeIds),
      segments: cleanSegments(people.segments),
    },
    { requirePositiveConsent }
  );
  const [n, tests, unread] = await Promise.all([
    db.customer.count({ where }),
    db.customer.findMany({ where: { AND: [where, { tags: { has: TEST_TAG } }] }, select: { id: true }, take: 50 }),
    notOpeningOffers(clientId),
  ]);
  const unreadIn = unread.size ? await db.customer.count({ where: { AND: [where, { id: { in: [...unread] } }] } }) : 0;
  return { ok: true, n, unread: unreadIn, testIds: tests.map((t) => t.id) };
}

import { AudienceDetailedPartition, partitionAudienceDetailed } from "@/lib/campaign-preflight";

export type { AudienceDetailedPartition };

export async function countCampaignAudienceDetailed(
  campaignId: string | null,
  audienceTag: string,
  people: { includeIds?: string[]; excludeIds?: string[]; segments?: string[]; templateId?: string; senderId?: string | null } = {},
): Promise<AudienceDetailedPartition> {
  const clientId = await formClient(campaignId);
  if (!clientId) {
    return {
      ok: false,
      total: 0,
      eligibleNow: 0,
      dispositions: {
        eligibleNow: 0,
        internalCooldown: 0,
        providerReassessment: 0,
        campaignSuppressed: 0,
        permanentlyExcluded: 0,
        needsReview: 0,
      },
      marketingGap: {
        count: 0,
        gapHours: 72,
        scope: "PORTFOLIO",
        effectiveSenderId: null,
        effectiveSenderLabel: null,
        thisNumberCount: 0,
        otherNumberCount: 0,
        unattributedCount: 0,
        earliestUnlockAt: null,
        latestUnlockAt: null,
        buckets: [],
      },
      metaHoldback: { count: 0, explanation: "" },
      excluded: { total: 0, optedOut: 0, unreachable: 0, invalidPhone: 0, dormant: 0 },
      unread: 0,
      testIds: [],
    };
  }
  return partitionAudienceDetailed(clientId, audienceTag, people);
}

export async function searchCampaignCustomers(campaignId: string | null, q: string): Promise<{ id: string; name: string; phone: string; tags: string[] }[]> {
  const clientId = await formClient(campaignId);
  const text = q.trim().slice(0, 60);
  if (!clientId || text.length < 2) return [];
  const digits = text.replace(/\D/g, "");
  return db.customer.findMany({
    where: withCampaignEligibleCustomer({
      clientId,
      deletedAt: null,
      OR: [{ name: { contains: text, mode: "insensitive" } }, ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : [])],
    }),
    select: { id: true, name: true, phone: true, tags: true },
    orderBy: { name: "asc" },
    take: 8,
  });
}

/** The campaign page's suggestion: moves one group of this campaign's failed customers to Dormant (lib/inactive.ts). */
export async function moveFailedToInactive(campaignId: string, group: InactiveGroup): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id: campaignId }, select: { clientId: true, runs: { select: { id: true } } } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  if (!INACTIVE_GROUPS.includes(group)) return { ok: false, message: "Nothing to move." };
  const n = await moveToInactive(c.clientId, (await inactiveCandidates(c.runs.map((r) => r.id)))[group]);
  refresh();
  return n ? { ok: true, message: `Moved ${n} to Dormant. Campaigns leave them out; remove the "${INACTIVE_TAG}" tag to bring someone back.` } : { ok: false, message: "They're already in Dormant." };
}

export async function cancelRun(runId: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const run = await db.campaignRun.findUnique({ where: { id: runId }, select: { campaign: { select: { clientId: true } } } });
  if (!run || !mine(s, run.campaign.clientId)) return { ok: false, message: "Run not found." };
  const skipped = await db.message.updateMany({
    where: { runId, status: "QUEUED" },
    data: { status: "SKIPPED", error: "Run stopped from dashboard" },
  });
  await db.campaignRun.update({
    where: { id: runId },
    data: {
      status: "CANCELLED",
      completedAt: new Date(),
      pauseReason: null,
      pausedErrorCode: null,
      pausedError: null,
      pausedAt: null,
      pausedWabaId: null,
    },
  });
  refresh();
  return { ok: true, message: `Stopped. ${skipped.count} queued messages won't be sent.` };
}

/**
 * Confirms Meta billing/eligibility resolution, verifies live WABA health_status,
 * requeues eligible 131042 failures without duplicating chat bubbles or mutating historical snapshots,
 * and dispatches a controlled 1-message canary before subsequent batches proceed.
 */
export async function resumeMetaPaymentCampaign(
  campaignId: string,
  opts?: { confirmed?: boolean; runId?: string },
): Promise<ActionResult> {
  trackPress("campaign.resume_meta_payment");
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  if (!opts?.confirmed) {
    return {
      ok: false,
      message: "Please confirm you resolved the Meta WhatsApp billing or business eligibility issue first.",
    };
  }

  const c = await db.campaign.findUnique({
    where: { id: campaignId },
    include: {
      template: true,
      runs: { orderBy: { startedAt: "desc" }, take: 20 },
    },
  });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };

  const liveCheck = await canSendLiveOutbound(c.clientId, "campaign dispatch");
  if (!liveCheck.allowed) {
    return {
      ok: false,
      message: liveCheck.reason || "Live campaign dispatch is locked in Demo Mode. Subscribe to a plan first.",
    };
  }

  const settings = await getSettings();
  if (!templateSendable(settings, c.template)) {
    return { ok: false, message: "The template isn't approved by Meta yet." };
  }

  const [{ number, cfg }, wabaScope] = await Promise.all([
    senderFor(c.clientId, c.senderId),
    resolveCampaignWabaScope(c.clientId, c.senderId),
  ]);

  if (c.template.category === "MARKETING") {
    try {
      await assertSenderHealthy(c.clientId, number?.id ?? c.senderId, "MARKETING");
    } catch (err) {
      if (err instanceof SenderHealthError) {
        return { ok: false, message: err.message };
      }
      throw err;
    }
  }

  if (settings.provider === "META" && number && cfg.live) {
    const health = await checkWabaAccountHealth(cfg, { requireVerified: true });
    if (!health.ok) {
      return {
        ok: false,
        message:
          health.issue === "PAYMENT_ELIGIBILITY"
            ? "Meta still reports a WhatsApp billing or payment eligibility issue on this account. Complete billing resolution in Meta and retry in a minute."
            : health.reason || "Meta account health is not AVAILABLE yet.",
      };
    }
  }

  const txResult = await db.$transaction(async (tx) => {
    await acquireWabaPaymentLock(tx, c.clientId, wabaScope.wabaId);

    // Find target runs on this campaign: active META_PAYMENT paused runs, explicit runId, or completed runs with 131042 failures
    const pausedRuns = c.runs.filter(
      (r) => r.status === "WAITING_FUNDS" && r.pauseReason === META_PAYMENT_PAUSE_REASON,
    );
    let targetRuns = opts?.runId
      ? c.runs.filter((r) => r.id === opts.runId)
      : pausedRuns;

    if (targetRuns.length === 0 && c.runs.length > 0) {
      // Fallback for historical runs that completed with unresolved 131042 failures before auto-pause shipped
      const recoverable = await tx.message.findMany({
        where: {
          runId: { in: c.runs.map((r) => r.id) },
          status: "FAILED",
          errorCode: 131042,
          customer: withCampaignEligibleCustomer({ clientId: c.clientId, optedOut: false, unreachable: false, deletedAt: null }),
          deliveryAttempts: { none: { status: { in: ["SUBMITTING", "ACCEPTED", "DELIVERED", "READ"] } } },
        },
        select: { runId: true },
        distinct: ["runId"],
      });
      const hitIds = new Set(recoverable.map((m) => m.runId).filter(Boolean) as string[]);
      targetRuns = c.runs.filter((r) => hitIds.has(r.id));
    }

    if (targetRuns.length === 0) {
      return { empty: true as const };
    }

    const targetRunIds = targetRuns.map((r) => r.id);
    const { requeuedCount, supersededCount } = await requeuePaymentFailedMessagesInTx(tx, {
      clientId: c.clientId,
      runIds: targetRunIds,
      cfg,
    });

    // Hold nextBatchAt briefly (+25s) so background cron does not race ahead of the 1-message canary below
    const canaryHold = new Date(Date.now() + 25_000);
    let primaryRunId: string | null = null;
    let totalQueued = 0;

    for (const r of targetRuns) {
      const queuedInRun = await tx.message.count({ where: { runId: r.id, status: "QUEUED" } });
      totalQueued += queuedInRun;
      if (queuedInRun > 0) {
        await tx.campaignRun.update({
          where: { id: r.id },
          data: {
            status: "RUNNING",
            completedAt: null,
            pauseReason: null,
            pausedErrorCode: null,
            pausedError: null,
            pausedAt: null,
            pausedWabaId: null,
            nextBatchAt: primaryRunId === null ? canaryHold : new Date(Date.now() + 30_000),
          },
        });
        if (!primaryRunId) primaryRunId = r.id;
      } else {
        await tx.campaignRun.update({
          where: { id: r.id },
          data: {
            status: "COMPLETED",
            completedAt: r.completedAt ?? new Date(),
            pauseReason: null,
            pausedErrorCode: null,
            pausedError: null,
            pausedAt: null,
            pausedWabaId: null,
          },
        });
      }
    }

    // Unlock any sibling runs on the same (clientId, wabaId) that were paused by the same WABA billing incident
    if (wabaScope.wabaId) {
      const siblingPaused = await tx.campaignRun.findMany({
        where: {
          id: { notIn: targetRunIds },
          status: "WAITING_FUNDS",
          pauseReason: META_PAYMENT_PAUSE_REASON,
          pausedWabaId: wabaScope.wabaId,
          campaign: { clientId: c.clientId },
        },
        select: { id: true, completedAt: true },
      });
      if (siblingPaused.length > 0) {
        const siblingIds = siblingPaused.map((r) => r.id);
        await requeuePaymentFailedMessagesInTx(tx, {
          clientId: c.clientId,
          runIds: siblingIds,
          cfg,
        });
        for (const sr of siblingPaused) {
          const siblingQueued = await tx.message.count({ where: { runId: sr.id, status: "QUEUED" } });
          await tx.campaignRun.update({
            where: { id: sr.id },
            data: siblingQueued > 0
              ? {
                  status: "RUNNING",
                  completedAt: null,
                  pauseReason: null,
                  pausedErrorCode: null,
                  pausedError: null,
                  pausedAt: null,
                  pausedWabaId: null,
                  nextBatchAt: new Date(Date.now() + 30_000),
                }
              : {
                  status: "COMPLETED",
                  completedAt: sr.completedAt ?? new Date(),
                  pauseReason: null,
                  pausedErrorCode: null,
                  pausedError: null,
                  pausedAt: null,
                  pausedWabaId: null,
                },
          });
        }
      }
    }

    return { empty: false as const, primaryRunId, requeuedCount, supersededCount, totalQueued };
  });

  if (txResult.empty) {
    refresh(c.id);
    return { ok: false, message: "No paused run or recoverable Meta billing failures (131042) found for this campaign." };
  }

  let canarySent = 0;
  let canaryRePaused = false;
  if (txResult.primaryRunId && txResult.totalQueued > 0) {
    const res = await processRun(txResult.primaryRunId, new Date(), Date.now() + 18_000, {
      maxSend: 1,
      canaryDelayNextBatchMs: 15_000,
    });
    canarySent = res.sent;
    const latest = await db.campaignRun.findUnique({
      where: { id: txResult.primaryRunId },
      select: { pauseReason: true, pausedError: true },
    });
    canaryRePaused = latest?.pauseReason === META_PAYMENT_PAUSE_REASON;
    if (canaryRePaused) {
      refresh(c.id);
      return {
        ok: false,
        message: `Test send still failed with a Meta billing/eligibility error (${latest?.pausedError || "131042"}). Campaign has been re-paused automatically.`,
      };
    }
  }

  refresh(c.id);

  const remaining = Math.max(0, txResult.totalQueued - canarySent);
  const parts: string[] = [];
  if (txResult.requeuedCount > 0) {
    parts.push(`${txResult.requeuedCount} failed message${txResult.requeuedCount === 1 ? "" : "s"} re-queued`);
  }
  if (txResult.supersededCount > 0) {
    parts.push(`${txResult.supersededCount} refreshed for edited template`);
  }
  if (canarySent > 0 && remaining > 0) {
    parts.push(`1 verification message sent first; ${remaining} remaining will continue after a 15-second settle check`);
  } else if (canarySent > 0) {
    parts.push("verification message sent and campaign completed");
  } else if (remaining > 0) {
    parts.push(`${remaining} queued message${remaining === 1 ? "" : "s"} resumed`);
  } else {
    parts.push("campaign marked completed");
  }

  return {
    ok: true,
    message: `Meta WABA health verified (${settings.provider === "META" && number && cfg.live ? "AVAILABLE" : "LIVE"}): ${parts.join(", ")}.`,
  };
}

export async function duplicateCampaign(id: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const c = await db.campaign.findUnique({ where: { id } });
  if (!c || !mine(s, c.clientId)) return { ok: false, message: "Campaign not found." };
  const duplicated = await db.campaign.create({
    data: {
      clientId: c.clientId,
      name: `${c.name} (copy)`,
      templateId: c.templateId,
      senderId: c.senderId,
      audienceTag: c.audienceTag,
      scheduleType: c.scheduleType,
      daysOfWeek: c.daysOfWeek,
      sendTime: c.sendTime,
      runAt: null,
      timezone: c.timezone,
      batchSize: c.batchSize,
      intervalMinutes: c.intervalMinutes,
      includeIds: c.includeIds,
      excludeIds: c.excludeIds,
      skipUnread: c.skipUnread,
      segments: c.segments,
      active: false,
      nextRunAt: null,
    },
  });
  refresh();
  return { ok: true, id: duplicated.id, message: "Copy saved as a draft." };
}

export async function runDispatcherNow(): Promise<ActionResult> {
  const s = await requireAdmin();
  if ("denied" in s) return { ok: false, message: s.denied };
  const r = await dispatch();
  refresh();
  return { ok: true, message: `Scheduler ran: ${r.campaignsStarted} campaigns started, ${r.sent} sent, ${r.failed} failed.` };
}

export async function preflightCampaign(id: string) {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, error: s.denied };
  const owner = await db.campaign.findUnique({ where: { id }, select: { clientId: true } });
  if (!owner || !mine(s, owner.clientId)) return { ok: false, error: "Campaign not found." };

  const { validateCampaignPreflight } = await import("@/lib/campaign-preflight");
  try {
    const report = await validateCampaignPreflight(id);
    return { ok: true, report };
  } catch (e: any) {
    return { ok: false, error: e.message || "Failed to execute campaign preflight." };
  }
}

export async function getCampaignClassificationBreakdown(
  campaignId: string | null,
  audienceTag?: string | null,
  templateId?: string
) {
  const clientId = await formClient(campaignId);
  if (!clientId) return null;
  const { getAudienceClassificationSummary } = await import("@/lib/campaign-classification");
  return getAudienceClassificationSummary(clientId, { audienceTag, templateId });
}

export async function getPreviousCampaignSuggestionsAction(
  campaignId: string | null,
  opts: {
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
  } = {},
): Promise<RecentCampaignSuggestion[]> {
  const clientId = await formClient(campaignId);
  if (!clientId) return [];
  return getRecentCampaignSuggestions(clientId, {
    excludeCampaignId: campaignId,
    currentSenderId: opts.currentSenderId ?? null,
    currentAudienceTag: opts.currentAudienceTag ?? null,
    includeIds: opts.includeIds,
    excludeIds: opts.excludeIds,
    segments: cleanSegments(opts.segments),
    lookbackDays: 7,
    // Gap 10: Surface 3 only shows campaigns whose active cooldown has NOT expired!
    forNewCampaignCard: true,
  });
}

export async function previewPreviousCampaignSplitAction(
  campaignId: string | null,
  opts: {
    sourceCampaignId: string;
    strategy: PreviousCampaignStrategy;
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
  },
): Promise<CombinedSplitPreview | null> {
  const clientId = await formClient(campaignId);
  if (!clientId) return null;
  return computeSevenWaySplitPreview(clientId, {
    sourceCampaignId: opts.sourceCampaignId,
    strategy: opts.strategy,
    excludeCampaignId: campaignId,
    currentSenderId: opts.currentSenderId ?? null,
    currentAudienceTag: opts.currentAudienceTag ?? null,
    includeIds: opts.includeIds,
    excludeIds: opts.excludeIds,
    segments: cleanSegments(opts.segments),
    templateId: opts.templateId ?? null,
    scheduleKey: opts.scheduleKey,
  });
}

export async function getDirectCampaignImpactAction(
  campaignId: string | null,
  opts: {
    currentSenderId?: string | null;
    currentAudienceTag?: string | null;
    includeIds?: string[];
    excludeIds?: string[];
    segments?: string[];
    templateId?: string | null;
    scheduleKey?: string;
  },
): Promise<DirectCampaignImpactPreview | null> {
  const clientId = await formClient(campaignId);
  if (!clientId) return null;
  return computeDirectCampaignImpact(clientId, {
    excludeCampaignId: campaignId,
    currentSenderId: opts.currentSenderId ?? null,
    currentAudienceTag: opts.currentAudienceTag ?? null,
    includeIds: opts.includeIds,
    excludeIds: opts.excludeIds,
    segments: cleanSegments(opts.segments),
    templateId: opts.templateId ?? null,
    scheduleKey: opts.scheduleKey,
  });
}

export async function getRankedSendersAction(
  campaignId: string | null,
  templateId?: string | null,
): Promise<SenderAffinityCandidate[]> {
  const clientId = await formClient(campaignId);
  if (!clientId) return [];
  return rankSendersByAffinity(clientId, { templateId: templateId ?? null });
}

export async function findEquivalentTemplateAction(
  campaignId: string | null,
  sourceTemplateId: string,
  targetBusinessAccountId: string,
) {
  const clientId = await formClient(campaignId);
  if (!clientId) return { matchId: null, matchName: null, matchStatus: "NONE" as const };
  return findEquivalentTemplateOnWaba(clientId, sourceTemplateId, targetBusinessAccountId);
}

/**
 * Lineage-safe Draft Audience Refresh (Gap 10):
 * - KEEP_HISTORY (default): preserves `originCampaignId` and removes STOP/unreachable/131049/130472/already-reached-in-family
 *   from the frozen cohort while letting expired HELD_GAP recipients become eligible.
 * - INDEPENDENT_COPY: creates a separate independent Draft (`originCampaignId: null`) without erasing the original's lineage.
 */
export async function refreshDraftAudienceAction(
  campaignId: string,
  mode: "KEEP_HISTORY" | "INDEPENDENT_COPY" = "KEEP_HISTORY",
): Promise<ActionResult> {
  trackPress("campaign.refresh_draft");
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const camp = await db.campaign.findUnique({
    where: { id: campaignId },
    include: {
      template: { select: { category: true } },
      runs: { take: 1, select: { id: true } },
    },
  });
  if (!camp || !mine(s, camp.clientId)) return { ok: false, message: "Campaign not found." };
  if (camp.runs.length > 0 && mode === "KEEP_HISTORY") {
    return { ok: false, message: "This campaign has already run. Use 'Create independent campaign' instead." };
  }

  const now = new Date();
  const isMarketing = camp.template.category === "MARKETING";
  const skipCutoff = new Date(now.getTime() - SKIP_DAYS * 86_400_000);
  const { familyIds } = camp.originCampaignId
    ? await getCampaignFamilyIds(camp.clientId, camp.id)
    : { familyIds: [camp.id] };

  // Re-evaluate live eligible IDs from the frozen cohort (or base audience)
  const rawIds =
    camp.audienceTag === "cohort:frozen"
      ? [...new Set(camp.includeIds)]
      : (
          await db.customer.findMany({
            where: await campaignAudienceWhere(
              camp.clientId,
              camp.audienceTag?.trim() || null,
              { includeIds: camp.includeIds, excludeIds: camp.excludeIds, segments: camp.segments },
              { requirePositiveConsent: isMarketing },
            ),
            select: { id: true },
          })
        ).map((c) => c.id);

  const [eligibleRows, heldRows, famSentRows] = rawIds.length
    ? await Promise.all([
        db.customer.findMany({
          where: withCampaignEligibleCustomer({
            clientId: camp.clientId,
            id: { in: rawIds },
            optedOut: false,
            unreachable: false,
            deletedAt: null,
            ...(isMarketing ? { optInAt: { not: null }, optInSource: { not: null } } : {}),
          }),
          select: { id: true, optInSource: true },
        }),
        isMarketing
          ? db.message.findMany({
              where: { customerId: { in: rawIds }, status: "FAILED", errorCode: { in: SKIP_CODES }, failedAt: { gt: skipCutoff } },
              select: { customerId: true },
              distinct: ["customerId"],
            })
          : [],
        mode === "KEEP_HISTORY" && camp.originCampaignId
          ? db.message.findMany({
              where: {
                customerId: { in: rawIds },
                status: { in: ["SENT", "DELIVERED", "READ"] },
                run: { campaignId: { in: familyIds } },
              },
              select: { customerId: true },
              distinct: ["customerId"],
            })
          : [],
      ])
    : [[], [], []];

  const heldSet = new Set(heldRows.map((h) => h.customerId));
  const famSentSet = new Set(famSentRows.map((r) => r.customerId));
  const cleanIds = eligibleRows
    .filter((c) => !c.optInSource?.includes("(WhatsApp: Yes)"))
    .map((c) => c.id)
    .filter((id) => !heldSet.has(id) && !famSentSet.has(id));

  if (mode === "INDEPENDENT_COPY") {
    const created = await db.campaign.create({
      data: {
        clientId: camp.clientId,
        name: `${camp.name} (Fresh Independent)`,
        templateId: camp.templateId,
        senderId: camp.senderId,
        originCampaignId: null,
        audienceTag: camp.audienceTag === "cohort:frozen" ? "cohort:frozen" : camp.audienceTag,
        includeIds: camp.audienceTag === "cohort:frozen" ? cleanIds : camp.includeIds,
        excludeIds: camp.audienceTag === "cohort:frozen" ? [] : camp.excludeIds,
        skipUnread: camp.skipUnread,
        segments: camp.audienceTag === "cohort:frozen" ? [] : camp.segments,
        scheduleType: "ONCE",
        daysOfWeek: [],
        sendTime: camp.sendTime,
        runAt: camp.runAt,
        timezone: camp.timezone,
        batchSize: camp.batchSize,
        intervalMinutes: camp.intervalMinutes,
        active: false,
        nextRunAt: null,
      },
    });
    refresh(created.id);
    return {
      ok: true,
      id: created.id,
      message: `Independent draft created with ${cleanIds.length.toLocaleString("en-IN")} currently eligible customers (original campaign history preserved).`,
    };
  }

  // KEEP_HISTORY: preserves originCampaignId strictly; trims dropped contacts from frozen cohort.
  if (camp.audienceTag === "cohort:frozen") {
    await db.campaign.update({
      where: { id: camp.id },
      data: { includeIds: cleanIds },
    });
  }
  refresh(camp.id);
  const removed = Math.max(0, rawIds.length - cleanIds.length);
  return {
    ok: true,
    id: camp.id,
    message:
      removed > 0
        ? `Audience refreshed (${cleanIds.length.toLocaleString("en-IN")} eligible · ${removed.toLocaleString("en-IN")} blocked/already-reached removed). Original campaign history preserved.`
        : `Audience verified (${cleanIds.length.toLocaleString("en-IN")} eligible). Original campaign history preserved.`,
  };
}

export async function getDraftDriftAction(campaignId: string): Promise<DraftDriftReport | null> {
  const s = await requireManager();
  if ("denied" in s) return null;
  const owner = await db.campaign.findUnique({ where: { id: campaignId }, select: { clientId: true } });
  if (!owner || !mine(s, owner.clientId)) return null;
  return evaluateDraftDrift(owner.clientId, campaignId);
}

