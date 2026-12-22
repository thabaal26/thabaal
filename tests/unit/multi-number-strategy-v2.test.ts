import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import {
  computeEffectiveSenderCapacity,
  evaluateCustomerFrequency,
  HOUR_MS,
  MAX_MARKETING_PER_24H,
  MAX_MARKETING_PER_7D,
} from "../../src/lib/marketing-frequency-shared";
import {
  classifySkipErrorForRecovery,
  formatHonestCountdown,
  rankSendersByAffinityPure,
} from "../../src/lib/previous-campaign-planner-shared";
import {
  computeSevenWaySplitPreview,
  getCampaignFamilyIds,
  getRecentCampaignSuggestions,
  resolveCanonicalRootCampaignId,
  resolveCooldownCustomerIds,
  resolveRecoveryPlanServerSide,
} from "../../src/lib/previous-campaign-planner";

describe("Multi-Number Campaign Strategy Engine V2 (Pure Policy + DB Integration)", () => {
  const tag = `mnsv2_${Date.now()}`;
  const now = new Date();
  let clientId = "";
  let foreignClientId = "";
  let n1Id = "";
  let n2Id = "";
  let tpl1Id = "";
  let tpl2Id = "";
  let prevCampId = "";
  let childCampId = "";
  let grandChildCampId = "";
  let prevRunId = "";

  const ids: Record<string, string> = {};

  test("1. Layer 1 rolling frequency governor enforces 1/24h and 3/7d across all numbers", () => {
    const tNow = Date.now();
    // 0 touches -> normal
    const f0 = evaluateCustomerFrequency([], tNow);
    assert.equal(f0.tier, "normal");
    assert.equal(f0.blocked, false);

    // 1 touch 48h ago (user's exact 2-day-ago scenario!) -> allowed, normal
    const f48h = evaluateCustomerFrequency([tNow - 48 * HOUR_MS], tNow);
    assert.equal(f48h.touch24h, 0);
    assert.equal(f48h.touch7d, 1);
    assert.equal(f48h.blocked, false);
    assert.equal(f48h.tier, "normal");

    // 1 touch 12h ago -> BLOCKED by rolling 24h cap
    const f12h = evaluateCustomerFrequency([tNow - 12 * HOUR_MS], tNow);
    assert.equal(f12h.blocked, true);
    assert.equal(f12h.blockedReason, "ROLLING_24H_CAP");
    assert.ok(f12h.nextEligible24hAt);

    // 2 touches (48h & 96h ago) -> allowed but CAUTION
    const f2 = evaluateCustomerFrequency([tNow - 48 * HOUR_MS, tNow - 96 * HOUR_MS], tNow);
    assert.equal(f2.blocked, false);
    assert.equal(f2.tier, "caution");

    // 3 touches (48h, 96h, 120h ago) -> BLOCKED by rolling 7d cap
    const f3 = evaluateCustomerFrequency([tNow - 48 * HOUR_MS, tNow - 96 * HOUR_MS, tNow - 120 * HOUR_MS], tNow);
    assert.equal(f3.blocked, true);
    assert.equal(f3.blockedReason, "ROLLING_7D_CAP");
    assert.ok(f3.nextEligible7dAt);

    // Tenants cannot loosen caps above platform defaults
    const fLoosen = evaluateCustomerFrequency([tNow - 12 * HOUR_MS], tNow, { max24h: 10, max7d: 50 });
    assert.equal(fLoosen.blocked, true);
    assert.equal(MAX_MARKETING_PER_24H, 1);
    assert.equal(MAX_MARKETING_PER_7D, 3);
  });

  test("2. Reason-based skip classifier NEVER marks opt-out/unreachable/Meta/consent/ambiguous skips recoverable", () => {
    assert.equal(classifySkipErrorForRecovery("Already got an offer within 72 hours (last 20 Dec, 10:00 am)"), "HELD_GAP");
    assert.equal(classifySkipErrorForRecovery("Already got an offer from this number within 72 hours (last 20 Dec)"), "HELD_GAP");
    assert.equal(classifySkipErrorForRecovery("Didn't open the last 3 offers"), "HELD_SOFT");
    assert.equal(classifySkipErrorForRecovery("Order in progress"), "HELD_SOFT");

    // Hard blocks must ALL be NON_RECOVERABLE
    assert.equal(classifySkipErrorForRecovery("Customer opted out"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("Number can't receive WhatsApp messages"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("Chat archived (excluded from campaigns)"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("Consent unverified: missing attributable marketing opt-in record"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("Meta is holding back marketing to this customer until about 25 Dec"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("SUBMITTING"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery("Run stopped from dashboard"), "NON_RECOVERABLE");
    assert.equal(classifySkipErrorForRecovery(null), "NON_RECOVERABLE");
  });

  test("3. Effective capacity takes MIN(senderCap, portfolioLeft) and sender affinity ranks health > established > WABA", () => {
    assert.equal(computeEffectiveSenderCapacity({ senderDailyCapLeft: 200, portfolioLeft: 500 }), 200);
    assert.equal(computeEffectiveSenderCapacity({ senderDailyCapLeft: 800, portfolioLeft: 120 }), 120);
    assert.equal(computeEffectiveSenderCapacity({ senderDailyCapLeft: null, portfolioLeft: 300 }), 300);
    assert.equal(computeEffectiveSenderCapacity({ senderDailyCapLeft: null, portfolioLeft: null }), null);

    const ranked = rankSendersByAffinityPure([
      { id: "red", label: "Red #", businessAccountId: "w1", qualityRating: "RED", statusCheckedAt: new Date().toISOString(), isHealthyForMarketing: false, isStaleHealth: false, sameWabaAsTemplate: true, hasApprovedMarketingTemplate: true, preferredCount: 100, senderDailyCapLeft: 1000, portfolioLeft: 1000 },
      { id: "other", label: "Other WABA", businessAccountId: "w2", qualityRating: "GREEN", statusCheckedAt: new Date().toISOString(), isHealthyForMarketing: true, isStaleHealth: false, sameWabaAsTemplate: false, hasApprovedMarketingTemplate: true, preferredCount: 0, senderDailyCapLeft: 1000, portfolioLeft: 1000 },
      { id: "est", label: "Established", businessAccountId: "w1", qualityRating: "GREEN", statusCheckedAt: new Date().toISOString(), isHealthyForMarketing: true, isStaleHealth: false, sameWabaAsTemplate: true, hasApprovedMarketingTemplate: true, preferredCount: 25, senderDailyCapLeft: 300, portfolioLeft: 1000 },
    ]);
    assert.equal(ranked[0].id, "est", "Healthy established same-WABA sender must win");
    assert.equal(ranked[0].reasonTag, "established");
    assert.equal(ranked[2].id, "red", "RED sender must rank last");
    assert.equal(ranked[2].reasonTag, "unhealthy");
  });

  test("4. Honest countdown formatting handles past/hours/days", () => {
    const t = Date.now();
    assert.match(formatHonestCountdown(new Date(t - 5000).toISOString(), t)!, /Ready to review now/i);
    assert.match(formatHonestCountdown(new Date(t + 4 * HOUR_MS + 10 * 60_000).toISOString(), t)!, /4h/);
    assert.match(formatHonestCountdown(new Date(t + 52 * HOUR_MS).toISOString(), t)!, /2d 4h/);
  });

  before(async () => {
    const client = await db.client.create({
      data: {
        name: `V2 Test ${tag}`,
        marketingGapHours: 72,
        marketingGapScope: "PER_NUMBER",
        quietFrom: "21:00",
        quietTo: "09:00",
      },
    });
    clientId = client.id;

    const foreign = await db.client.create({ data: { name: `V2 Foreign ${tag}` } });
    foreignClientId = foreign.id;

    const n1 = await db.whatsAppNumber.create({
      data: {
        clientId,
        label: "Main",
        phoneNumberId: `pn1_${tag}`,
        businessAccountId: `waba1_${tag}`,
        displayPhone: "+91 96294 41333",
        qualityRating: "GREEN",
        messagingTier: "TIER_2K",
        isDefault: true,
        statusCheckedAt: now,
      },
    });
    n1Id = n1.id;

    const n2 = await db.whatsAppNumber.create({
      data: {
        clientId,
        label: "Secondary",
        phoneNumberId: `pn2_${tag}`,
        businessAccountId: `waba2_${tag}`,
        displayPhone: "+91 96294 48333",
        qualityRating: "GREEN",
        messagingTier: "TIER_2K",
        dailyCap: 1000,
        statusCheckedAt: now,
      },
    });
    n2Id = n2.id;

    const tpl1 = await db.template.create({
      data: {
        clientId,
        name: `offer_n1_${tag}`,
        category: "MARKETING",
        status: "APPROVED",
        body: "Hi {{1}}",
        businessAccountId: n1.businessAccountId,
      },
    });
    tpl1Id = tpl1.id;

    const tpl2 = await db.template.create({
      data: {
        clientId,
        name: `offer_n2_${tag}`,
        category: "MARKETING",
        status: "APPROVED",
        body: "Hi {{1}}",
        businessAccountId: n2.businessAccountId,
      },
    });
    tpl2Id = tpl2.id;

    const mk = async (key: string, phoneSuffix: string, extra: Record<string, unknown> = {}) => {
      const c = await db.customer.create({
        data: {
          clientId,
          name: `Cust ${key}`,
          phone: `9198765${phoneSuffix}`,
          tags: [tag],
          optInAt: new Date(now.getTime() - 10 * 86_400_000),
          optInSource: "Checkout form",
          ...extra,
        },
      });
      ids[key] = c.id;
      return c.id;
    };

    await mk("fresh", "00001");
    await mk("skippedGap", "00002");
    await mk("crossN1", "00003");
    await mk("thisN2", "00004");
    await mk("freq24h", "00005");
    await mk("meta131049", "00006");
    await mk("meta130472", "00007");
    await mk("optedOut", "00008", { optedOut: true });
    await mk("noConsent", "00009", { optInAt: null, optInSource: null });
    await mk("archivedKeep", "00010", { chatArchivedAt: new Date(now.getTime() - HOUR_MS), chatArchiveExcludeCampaigns: false });
    await mk("archivedExclude", "00011", { chatArchivedAt: new Date(now.getTime() - HOUR_MS), chatArchiveExcludeCampaigns: true });
    await mk("dormantValid", "00012", { tags: [tag, "inactive"] });

    // Previous campaign lineage: P100 -> C200 -> C300
    const prevCamp = await db.campaign.create({
      data: {
        clientId,
        name: "Diabetic Offer N1",
        templateId: tpl1Id,
        senderId: n1Id,
        audienceTag: tag,
        scheduleType: "ONCE",
      },
    });
    prevCampId = prevCamp.id;

    const child = await db.campaign.create({
      data: {
        clientId,
        name: "Diabetic Child",
        templateId: tpl1Id,
        senderId: n1Id,
        originCampaignId: prevCampId,
        audienceTag: "cohort:frozen",
        includeIds: [ids.skippedGap],
        scheduleType: "ONCE",
      },
    });
    childCampId = child.id;

    const grandChild = await db.campaign.create({
      data: {
        clientId,
        name: "Diabetic GrandChild",
        templateId: tpl1Id,
        senderId: n1Id,
        originCampaignId: childCampId,
        audienceTag: "cohort:frozen",
        includeIds: [ids.skippedGap],
        scheduleType: "ONCE",
      },
    });
    grandChildCampId = grandChild.id;

    const run = await db.campaignRun.create({
      data: {
        campaignId: prevCampId,
        scheduledFor: new Date(now.getTime() - 48 * HOUR_MS),
        startedAt: new Date(now.getTime() - 48 * HOUR_MS),
        effectiveSenderId: n1Id,
        status: "COMPLETED",
        total: 8,
      },
    });
    prevRunId = run.id;

    // Seed message outcomes in prevRun (48h ago) + N2 recent + 24h freq touch + Meta holds
    await db.message.createMany({
      data: [
        { runId: prevRunId, customerId: ids.crossN1, templateId: tpl1Id, templateName: tpl1.name, status: "DELIVERED", senderId: n1Id, sentAt: new Date(now.getTime() - 48 * HOUR_MS) },
        { runId: prevRunId, customerId: ids.skippedGap, templateId: tpl1Id, templateName: tpl1.name, status: "SKIPPED", senderId: n1Id, error: "Already got an offer within 72 hours (last 19 Dec)" },
        { runId: prevRunId, customerId: ids.optedOut, templateId: tpl1Id, templateName: tpl1.name, status: "SKIPPED", senderId: n1Id, error: "Customer opted out" },
        { runId: prevRunId, customerId: ids.meta131049, templateId: tpl1Id, templateName: tpl1.name, status: "FAILED", errorCode: 131049, failedAt: new Date(now.getTime() - 30 * HOUR_MS) },
        { runId: prevRunId, customerId: ids.meta130472, templateId: tpl1Id, templateName: tpl1.name, status: "FAILED", errorCode: 130472, failedAt: new Date(now.getTime() - 30 * HOUR_MS) },
        { runId: prevRunId, customerId: ids.thisN2, templateId: tpl2Id, templateName: tpl2.name, status: "DELIVERED", senderId: n2Id, sentAt: new Date(now.getTime() - 40 * HOUR_MS) },
        { runId: prevRunId, customerId: ids.freq24h, templateId: tpl1Id, templateName: tpl1.name, status: "DELIVERED", senderId: n1Id, sentAt: new Date(now.getTime() - 6 * HOUR_MS) },
      ],
    });
  });

  after(async () => {
    await db.message.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.campaignPolicyAck.deleteMany({ where: { clientId } }).catch(() => {});
    await db.campaign.deleteMany({ where: { clientId } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId } }).catch(() => {});
    await db.template.deleteMany({ where: { clientId } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: [clientId, foreignClientId] } } }).catch(() => {});
  });

  test("5. Canonical root campaign lineage resolves P100 -> C200 -> C300 identically", async () => {
    assert.equal(await resolveCanonicalRootCampaignId(clientId, grandChildCampId), prevCampId);
    const fam = await getCampaignFamilyIds(clientId, grandChildCampId);
    assert.equal(fam.rootId, prevCampId);
    assert.ok(fam.familyIds.includes(prevCampId));
    assert.ok(fam.familyIds.includes(childCampId));
    assert.ok(fam.familyIds.includes(grandChildCampId));
  });

  test("6. 7-way disjoint split preview enforces exact math, PER_NUMBER vs PORTFOLIO, archive flag & dormant separation", async () => {
    // PER_NUMBER mode
    const per = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "SPLIT_TWO_BATCHES",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      templateId: tpl2Id,
      now,
    });
    assert.equal(per.ok, true);
    const c = per.counts;
    const sum =
      c.permanentlyExcluded +
      c.metaProtected +
      c.tenantFrequencyProtected +
      c.thisNumberCooldown +
      c.crossNumberRecent +
      c.recoveredUnreached +
      c.freshReady;
    assert.equal(sum, c.total, "7-way disjoint sum must strictly equal total");
    assert.equal(c.crossNumberRecent, 1, "crossN1 (48h ago on N1) must be in crossNumberRecent");
    assert.equal(c.thisNumberCooldown, 1, "thisN2 (40h ago on N2) must be in thisNumberCooldown");
    assert.equal(c.tenantFrequencyProtected, 1, "freq24h (6h ago) must be blocked by Layer 1 24h cap");
    assert.equal(c.recoveredUnreached, 1, "skippedGap (soft gap skip) must be in recoveredUnreached");
    assert.equal(c.metaProtected, 2, "131049 + 130472 must stay globally protected");
    assert.ok(c.permanentlyExcluded >= 2, "optedOut + noConsent excluded");
    assert.ok(c.freshReady >= 2, "fresh + archivedKeep (exclude=false) stay eligible");
    assert.equal(per.strategyCounts.splitPart1, c.freshReady + c.recoveredUnreached);
    assert.equal(per.strategyCounts.splitPart2, 1);

    // Combine mode in PER_NUMBER requires explicit risk ack!
    const comb = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      templateId: tpl2Id,
      now,
    });
    assert.equal(comb.requiresRiskAck, true);
    assert.equal(comb.combineBlockedReason, null);
    assert.ok(comb.audienceFingerprint.length >= 16);

    // PORTFOLIO mode MUST block COMBINE_ALL_ELIGIBLE
    await db.client.update({ where: { id: clientId }, data: { marketingGapScope: "PORTFOLIO" } });
    const combPort = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      templateId: tpl2Id,
      now,
    });
    assert.ok(combPort.combineBlockedReason, "PORTFOLIO must block combining recent cross-number contacts");
    assert.equal(combPort.requiresRiskAck, false);
    const rej = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      templateId: tpl2Id,
      now,
    });
    assert.equal(rej.ok, false);
    await db.client.update({ where: { id: clientId }, data: { marketingGapScope: "PER_NUMBER" } });
  });

  test("7. resolveRecoveryPlanServerSide enforces lineage rules and cross-tenant isolation", async () => {
    const rec = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "ONLY_UNREACHED",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      now,
    });
    assert.equal(rec.ok, true);
    if (rec.ok) {
      assert.deepEqual(rec.primary.includeIds, [ids.skippedGap]);
      assert.equal(rec.primary.originCampaignId, prevCampId, "Recovery links to canonical root");
    }

    const split = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: prevCampId,
      strategy: "SPLIT_TWO_BATCHES",
      currentSenderId: n2Id,
      currentAudienceTag: tag,
      now,
    });
    assert.equal(split.ok, true);
    if (split.ok) {
      assert.ok(split.secondary);
      assert.deepEqual(split.secondary!.includeIds, [ids.crossN1]);
      assert.equal(split.secondary!.originCampaignId, null, "Part 2 targeting prev-reached N1 must NOT be deduped against P100");
    }

    // Cross-tenant rejection
    const cross = await resolveRecoveryPlanServerSide(foreignClientId, {
      sourceCampaignId: prevCampId,
      strategy: "ONLY_UNREACHED",
      now,
    });
    assert.equal(cross.ok, false);
  });

  test("8. resolveCooldownCustomerIds fixes legacy SPLIT_CHILD_DRAFT empty-includeIds bug", async () => {
    const cd = await resolveCooldownCustomerIds(clientId, {
      audienceTag: tag,
      includeIds: [],
      excludeIds: [],
      segments: [],
      senderId: n2Id,
      now,
    });
    assert.ok(cd.ids.includes(ids.thisN2), "Must populate real cooldown ID on N2 even when parent includeIds was []");
    assert.ok(!cd.ids.includes(ids.fresh));
    assert.ok(cd.latestUnlockAt !== null);

    // Also verify suggestions API never leaks foreign tenant & computes 131049 ready countdown
    const sugs = await getRecentCampaignSuggestions(clientId, { currentSenderId: n2Id, currentAudienceTag: tag, now });
    assert.ok(sugs.length >= 1);
    const s0 = sugs.find((s) => s.campaignId === prevCampId)!;
    assert.ok(s0);
    assert.equal(s0.counts.heldByGap, 1);
    assert.equal(s0.counts.meta131049, 1);
    assert.equal(s0.retryReady131049Count, 1, "30h-old 131049 should be ready for retry review");
    assert.equal(s0.isDifferentSender, true);
  });
});
