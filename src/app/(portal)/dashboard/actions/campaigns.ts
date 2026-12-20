"use server";

import { fromZonedTime } from "date-fns-tz";
import { revalidatePath } from "next/cache";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { CampaignConcurrencyError, CampaignMediaPreflightError, CampaignSenderQualityError, dispatch, startRun } from "@/lib/dispatcher";
import { APP_TZ } from "@/lib/format";
import { retryHeldBack, SKIP_CODES, SKIP_DAYS } from "@/lib/held";
import { assertFrozenCohortImmutable, audienceTagCustomerIds, campaignAudienceWhere } from "@/lib/audiences";
import { AUDIENCE_PREFIX, decodeTags, TAGS_PREFIX } from "@/lib/audience-tags";
import { getSettings, templateSendable } from "@/lib/provider";
import { unmappedVars, type VarMap } from "@/lib/template";
import { isQuietTime } from "@/lib/rules";
import { computeNextRun, INACTIVE_TAG, TEST_TAG } from "@/lib/schedule";
import { INACTIVE_GROUPS, inactiveCandidates, moveToInactive, type InactiveGroup } from "@/lib/inactive";
import { assertSenderHealthy, senderFor, SenderHealthError } from "@/lib/senders";
import { mine, requireAdmin, requireManager } from "@/lib/session";
import { sendToCustomer } from "./send";
import type { ActionResult } from "./templates";
import { trackPress } from "@/lib/usage";
import { notOpeningOffers } from "@/lib/engagement";
import { cleanSegments, segmentSummary, type SegmentSummary } from "@/lib/engagement-segments";
import { planCapacityBlock } from "@/lib/subscription";
import { canSendLiveOutbound } from "@/lib/workspace-guard";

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
  /** Strategy when audience contains contacts in 72h cooldown */
  cohortStrategy?: "ALL_ELIGIBLE" | "SPLIT_CHILD_DRAFT" | "DEFER_ALL";
  /** Latest unlock timestamp (ISO string) for the cooldown cohort */
  childCohortRunAt?: string;
};

/** At most this many people added or left out by hand (each list). */
const MAX_HAND_PICKED = 500;

/** The ids among these that are this client's customers, once each. */
async function ownCustomers(clientId: string, ids: unknown): Promise<string[]> {
  const list = Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === "string" && /^[a-z0-9]{10,40}$/i.test(x)))].slice(0, MAX_HAND_PICKED) : [];
  if (!list.length) return [];
  return (await db.customer.findMany({ where: { clientId, deletedAt: null, id: { in: list } }, select: { id: true } })).map((c) => c.id);
}

function refresh(campaignId?: string) {
  revalidatePath("/dashboard", "layout");
  revalidatePath("/dashboard/campaigns");
  if (campaignId) {
    revalidatePath(`/dashboard/campaigns/${campaignId}`);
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
  const data = {
    includeIds: includeIds.filter((x) => !excludeIds.includes(x)),
    excludeIds,
    skipUnread: input.skipUnread === true,
    segments: cleanSegments(input.segments),
    name: input.name.trim(),
    templateId: input.templateId,
    senderId: input.senderId || null,
    audienceTag: input.audienceTag.trim() || null,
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

  const saved = id
    ? await db.campaign.update({ where: { id }, data: { ...data, nextRunAt } })
    : await db.campaign.create({ data: { ...data, clientId, nextRunAt } });

  // If SPLIT_CHILD_DRAFT was requested, create linked child cohort in DRAFT mode
  if (input.cohortStrategy === "SPLIT_CHILD_DRAFT" && input.childCohortRunAt) {
    const childRunAt = new Date(input.childCohortRunAt);
    if (!isNaN(childRunAt.getTime())) {
      const tFormatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: APP_TZ,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const childSendTime = tFormatter.format(childRunAt);
      await db.campaign.create({
        data: {
          clientId,
          name: `${data.name} — Cooldown Cohort (Part 2)`,
          templateId: data.templateId,
          senderId: data.senderId,
          originCampaignId: saved.originCampaignId ?? saved.id,
          audienceTag: "cohort:frozen",
          includeIds: data.includeIds,
          excludeIds: data.excludeIds,
          skipUnread: data.skipUnread,
          segments: [],
          scheduleType: "ONCE",
          sendTime: childSendTime,
          runAt: childRunAt,
          timezone: APP_TZ,
          batchSize: data.batchSize,
          intervalMinutes: data.intervalMinutes,
          active: false, // DRAFT status as required by Architect Turn 58
          nextRunAt: null,
        },
      });
    }
  }

  // Batch size and interval apply to runs already in progress from their next batch.
  refresh(saved.id);
  const successMsg =
    input.cohortStrategy === "SPLIT_CHILD_DRAFT"
      ? id
        ? "Campaign updated and Part 2 child cohort draft scheduled."
        : "Campaign created and Part 2 child cohort draft scheduled."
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
  const testers = await db.customer.findMany({ where: { clientId: c.clientId, tags: { has: TEST_TAG } }, select: { id: true, name: true }, take: 5 });
  if (!testers.length) return { ok: false, message: `No customers are tagged "${TEST_TAG}". Add that tag to your own number on the Customers page.` };

  const liveCheck = await canSendLiveOutbound(c.clientId, "test send");
  if (!liveCheck.allowed) {
    return { ok: true, message: `[DEMO SIMULATION] Campaign test preview simulated for ${testers.map((t) => t.name).join(", ")}. In Demo Mode, messages are not sent to real phones.` };
  }

  const results = await Promise.all(testers.map((t) => sendToCustomer(t.id, c.templateId, c.senderId, true)));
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
    where: { clientId, deletedAt: null, OR: [{ name: { contains: text, mode: "insensitive" } }, ...(digits.length >= 3 ? [{ phone: { contains: digits } }] : [])] },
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
  await db.campaignRun.update({ where: { id: runId }, data: { status: "CANCELLED", completedAt: new Date() } });
  refresh();
  return { ok: true, message: `Stopped. ${skipped.count} queued messages won't be sent.` };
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

