import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { DAY_MS, HOUR_MS } from "../../src/lib/marketing-frequency-shared";
import { buildMarketingGapPolicy } from "../../src/lib/marketing-gap";
import { recentlyMarketed } from "../../src/lib/rules";
import {
  areTemplatesStrictParityMatch,
  compareTemplateOfferRepetition,
  computeTemplateFingerprints,
  normalizeMediaIdentity,
} from "../../src/lib/template-fingerprints";
import {
  rankSendersByAffinityPure,
  selectWinningCampaignSlot,
} from "../../src/lib/previous-campaign-planner-shared";
import {
  computeDirectCampaignImpact,
  computeSevenWaySplitPreview,
  evaluateDraftDrift,
  findEquivalentTemplateOnWaba,
  getMultiNumberOpportunities,
  getRecentCampaignSuggestions,
  resolveRecoveryPlanServerSide,
} from "../../src/lib/previous-campaign-planner";

describe("Phase 0 + V3-P0/A: 30-Day Multi-Tenant, Multi-Number & Multi-Template Virtualization Matrix", () => {
  const TAG = `v3sim_${Date.now()}`;
  const T0 = new Date("2026-12-01T04:30:00.000Z"); // 10:00 AM IST Day 0
  const atHours = (h: number) => new Date(T0.getTime() + h * HOUR_MS);
  const atMinutes = (m: number) => new Date(T0.getTime() + m * 60_000);

  let clientAId = "";
  let clientBId = ""; // Foreign isolated tenant
  let clientNoiseId = ""; // Low-volume materiality-gate tenant
  let n1Id = "";
  let n2Id = "";
  let n3UnhealthyId = "";
  let tpl1Id = ""; // WABA 1: 10% off OIL10
  let tpl2CloneId = ""; // WABA 2: exact clone of tpl1 (different name!)
  let tpl2FreshOfferId = ""; // WABA 2: 20% off OIL20 (distinct offer)
  let c1Id = "";
  let c1RunId = "";
  let weeklyCampId = "";

  const c1DeliveredIds: string[] = [];
  const c1GapSkipIds: string[] = [];
  const c1Meta131049Ids: string[] = [];
  const c1Meta130472Ids: string[] = [];
  const c1UnreachableIds: string[] = [];
  const c1OtherFailIds: string[] = [];
  const freshIds: string[] = [];

  test("1. Three-level template & offer fingerprints catch WABA clones while separating distinct offers & media", () => {
    const base = {
      category: "MARKETING",
      language: "en",
      headerType: "IMAGE",
      headerMediaUrl: "https://www.thabaal.in/api/upload/img_oil_a.png",
      body: "Hi {{1}}, get 10% off cold-pressed oil using code OIL10!",
      footer: "Thenan Oils",
      buttons: [{ type: "QUICK_REPLY", text: "Order Now" }],
      variables: { "1": { source: "name" } },
    };
    const clonedWaba2 = {
      ...base,
      body: "Hi {{ 1 }},   get 10% off cold-pressed oil using code OIL10!", // whitespace differs
    };
    const diffImageSameCopy = {
      ...base,
      headerMediaUrl: "https://www.thabaal.in/api/upload/img_oil_b.png",
    };
    const diffOffer = {
      ...base,
      body: "Hi {{1}}, get 20% off cold-pressed oil using code OIL20!",
    };
    const sameOfferDiffWording = {
      category: "MARKETING",
      language: "en",
      headerType: "NONE",
      body: "Special weekend savings for {{1}}: flat 10% discount with coupon OIL10 today.",
      buttons: [],
      variables: { "1": { source: "name" } },
    };

    const cmpClone = compareTemplateOfferRepetition(base, clonedWaba2);
    assert.equal(cmpClone.signal, "EXACT_REPEAT", "Cloned WABA template must detect exact repeat");
    assert.equal(areTemplatesStrictParityMatch(base, clonedWaba2), true);

    const fpBase = computeTemplateFingerprints(base);
    const fpDiffImg = computeTemplateFingerprints(diffImageSameCopy);
    assert.equal(fpBase.templateDefinitionHash, fpDiffImg.templateDefinitionHash);
    assert.notEqual(fpBase.renderedPayloadHash, fpDiffImg.renderedPayloadHash, "Different header media must change renderedPayloadHash");

    const cmpDiffOffer = compareTemplateOfferRepetition(base, diffOffer);
    assert.equal(cmpDiffOffer.sameOffer, false);
    assert.equal(cmpDiffOffer.signal, "CREATIVE_SIMILAR_DIFF_OFFER", "OIL10 vs OIL20 must NOT trigger false exact repeat");
    assert.equal(areTemplatesStrictParityMatch(base, diffOffer), false);

    const cmpVariant = compareTemplateOfferRepetition(base, sameOfferDiffWording);
    assert.equal(cmpVariant.sameOffer, true);
    assert.equal(cmpVariant.signal, "SAME_OFFER_VARIANT", "Same commercial offer across wordings must match offerFingerprint");

    // Ephemeral signed CDN URL query params must normalize identically
    assert.equal(
      normalizeMediaIdentity("https://cdn.example.com/media/abc.jpg?sig=111&expires=999"),
      normalizeMediaIdentity("https://cdn.example.com/media/abc.jpg?sig=222&expires=123"),
    );
  });

  test("2. Stage-2 deterministic conflict precedence: existing claim > earliest scheduledAt > priorityClass; Draft never preempts", () => {
    const tEarly = atHours(24).getTime();
    const tLate = atHours(30).getTime();

    // Existing claim always wins over everything
    const w1 = selectWinningCampaignSlot([
      { campaignId: "once1", kind: "SCHEDULED_ONCE", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
      { campaignId: "claim1", kind: "EXISTING_CLAIM", scheduledAtMs: tLate, confirmedAtMs: tLate },
    ]);
    assert.equal(w1?.campaignId, "claim1");

    // Draft with earlier timestamp NEVER preempts a committed scheduled campaign
    const w2 = selectWinningCampaignSlot([
      { campaignId: "draft1", kind: "DRAFT", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
      { campaignId: "weekly1", kind: "SCHEDULED_WEEKLY", scheduledAtMs: tLate, confirmedAtMs: tLate },
    ]);
    assert.equal(w2?.campaignId, "weekly1");

    // Earliest confirmed scheduledAt wins before priorityClass
    const w3 = selectWinningCampaignSlot([
      { campaignId: "weekly_early", kind: "SCHEDULED_WEEKLY", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
      { campaignId: "once_late", kind: "SCHEDULED_ONCE", scheduledAtMs: tLate, confirmedAtMs: tLate },
    ]);
    assert.equal(w3?.campaignId, "weekly_early");

    // Same scheduledAt tie-breaks by priorityClass: SCHEDULED_ONCE < PART_2_FAMILY < SCHEDULED_WEEKLY
    const w4 = selectWinningCampaignSlot([
      { campaignId: "wk", kind: "SCHEDULED_WEEKLY", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
      { campaignId: "p2", kind: "PART_2_FAMILY", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
      { campaignId: "once", kind: "SCHEDULED_ONCE", scheduledAtMs: tEarly, confirmedAtMs: tEarly },
    ]);
    assert.equal(w4?.campaignId, "once");
  });

  test("3. Gap 1 Sender Advisor prefers configured primary (isDefault) when no established thread exists", () => {
    const ranked = rankSendersByAffinityPure([
      {
        id: "sec",
        label: "Secondary",
        businessAccountId: "w1",
        isDefault: false,
        qualityRating: "GREEN",
        statusCheckedAt: T0.toISOString(),
        isHealthyForMarketing: true,
        isStaleHealth: false,
        sameWabaAsTemplate: true,
        hasApprovedMarketingTemplate: true,
        preferredCount: 0,
        senderDailyCapLeft: 2000,
        portfolioLeft: 2000,
      },
      {
        id: "primary",
        label: "Main Primary",
        businessAccountId: "w1",
        isDefault: true,
        qualityRating: "GREEN",
        statusCheckedAt: T0.toISOString(),
        isHealthyForMarketing: true,
        isStaleHealth: false,
        sameWabaAsTemplate: true,
        hasApprovedMarketingTemplate: true,
        preferredCount: 0,
        senderDailyCapLeft: 500,
        portfolioLeft: 2000,
      },
      {
        id: "stale",
        label: "Unknown #3",
        businessAccountId: "w2",
        isDefault: false,
        qualityRating: "UNKNOWN",
        statusCheckedAt: null,
        isHealthyForMarketing: false,
        isStaleHealth: true,
        sameWabaAsTemplate: false,
        hasApprovedMarketingTemplate: false,
        preferredCount: 0,
        senderDailyCapLeft: null,
        portfolioLeft: 2000,
      },
    ]);
    assert.equal(ranked[0].id, "primary", "Configured primary number must win when no conversation history exists");
    assert.equal(ranked[2].id, "stale");
    assert.equal(ranked[2].notRecommendedReason, "needs_sync");
  });

  before(async () => {
    const clientA = await db.client.create({
      data: {
        name: `V3 Sim Client A ${TAG}`,
        marketingGapHours: 72,
        marketingGapScope: "PER_NUMBER",
        quietFrom: "21:00",
        quietTo: "09:00",
      },
    });
    clientAId = clientA.id;

    const clientB = await db.client.create({
      data: { name: `V3 Sim Foreign B ${TAG}`, marketingGapHours: 72, marketingGapScope: "PORTFOLIO" },
    });
    clientBId = clientB.id;

    const clientNoise = await db.client.create({
      data: { name: `V3 Sim Noise Gate ${TAG}`, marketingGapHours: 72, marketingGapScope: "PER_NUMBER" },
    });
    clientNoiseId = clientNoise.id;

    const waba1 = `waba1_${TAG}`;
    const waba2 = `waba2_${TAG}`;

    const n1 = await db.whatsAppNumber.create({
      data: {
        clientId: clientAId,
        label: "Main Store",
        phoneNumberId: `pn1_${TAG}`,
        businessAccountId: waba1,
        displayPhone: "+91 96294 41333",
        qualityRating: "GREEN",
        messagingTier: "TIER_2K",
        isDefault: true,
        statusCheckedAt: atHours(30),
      },
    });
    n1Id = n1.id;

    const n2 = await db.whatsAppNumber.create({
      data: {
        clientId: clientAId,
        label: "Secondary Branch",
        phoneNumberId: `pn2_${TAG}`,
        businessAccountId: waba2,
        displayPhone: "+91 96294 48333",
        qualityRating: "GREEN",
        messagingTier: "TIER_2K",
        dailyCap: 1000,
        statusCheckedAt: atHours(30),
      },
    });
    n2Id = n2.id;

    const n3 = await db.whatsAppNumber.create({
      data: {
        clientId: clientAId,
        label: "Unhealthy #3",
        phoneNumberId: `pn3_${TAG}`,
        businessAccountId: waba2,
        displayPhone: "+91 96294 49333",
        qualityRating: "YELLOW",
        messagingTier: "TIER_2K",
        statusCheckedAt: atHours(30),
      },
    });
    n3UnhealthyId = n3.id;

    const tpl1 = await db.template.create({
      data: {
        clientId: clientAId,
        name: `fest_offer_w1_${TAG}`,
        language: "en",
        category: "MARKETING",
        status: "APPROVED",
        body: "Hello {{1}}, get 10% off using code OIL10!",
        variables: { "1": { source: "name" } },
        businessAccountId: waba1,
      },
    });
    tpl1Id = tpl1.id;

    // Exact clone on WABA 2 with a different name (Day 2 scenario!)
    const tpl2Clone = await db.template.create({
      data: {
        clientId: clientAId,
        name: `renamed_clone_w2_${TAG}`,
        language: "en",
        category: "MARKETING",
        status: "APPROVED",
        body: "Hello {{1}}, get 10% off using code OIL10!",
        variables: { "1": { source: "name" } },
        businessAccountId: waba2,
      },
    });
    tpl2CloneId = tpl2Clone.id;

    // Distinct commercial offer on WABA 2 (Day 3 scenario!)
    const tpl2Fresh = await db.template.create({
      data: {
        clientId: clientAId,
        name: `new_arrival_w2_${TAG}`,
        language: "en",
        category: "MARKETING",
        status: "APPROVED",
        body: "Hello {{1}}, check out our fresh winter ghee harvest!",
        variables: { "1": { source: "name" } },
        businessAccountId: waba2,
      },
    });
    tpl2FreshOfferId = tpl2Fresh.id;

    // Seed 110 customers for Client A (100 in C1 with 50% rejection mix + 10 brand new)
    let phoneSeq = 10000;
    const mkCust = async (prefix: string, extra: Record<string, unknown> = {}) => {
      phoneSeq++;
      const c = await db.customer.create({
        data: {
          clientId: clientAId,
          name: `${prefix} ${phoneSeq}`,
          phone: `91971${String(phoneSeq).padStart(7, "0")}`,
          tags: [TAG],
          optInAt: new Date(T0.getTime() - 30 * DAY_MS),
          optInSource: "Billing counter opt-in",
          ...extra,
        },
      });
      return c.id;
    };

    for (let i = 0; i < 30; i++) c1DeliveredIds.push(await mkCust("Deliv"));
    for (let i = 0; i < 20; i++) c1GapSkipIds.push(await mkCust("GapSkip"));
    for (let i = 0; i < 20; i++) c1Meta131049Ids.push(await mkCust("M131049"));
    for (let i = 0; i < 10; i++) c1Meta130472Ids.push(await mkCust("M130472"));
    for (let i = 0; i < 10; i++) c1UnreachableIds.push(await mkCust("Unreach", { unreachable: true }));
    for (let i = 0; i < 10; i++) c1OtherFailIds.push(await mkCust("OtherFail"));
    for (let i = 0; i < 10; i++) freshIds.push(await mkCust("Fresh"));

    // Campaign 1 (C1) fires at T0 on N1 (100 recipients: 30 delivered, 20 HELD_GAP, 50 rejected/failed)
    const c1 = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Day 0 Offer C1",
        templateId: tpl1Id,
        senderId: n1Id,
        audienceTag: TAG,
        scheduleType: "ONCE",
        active: false,
      },
    });
    c1Id = c1.id;

    const run1 = await db.campaignRun.create({
      data: {
        campaignId: c1Id,
        scheduledFor: T0,
        startedAt: T0,
        completedAt: new Date(T0.getTime() + 10 * 60_000),
        effectiveSenderId: n1Id,
        marketingGapScopeSnapshot: "PER_NUMBER",
        marketingGapHoursSnapshot: 72,
        status: "COMPLETED",
        total: 100,
      },
    });
    c1RunId = run1.id;

    await db.message.createMany({
      data: [
        ...c1DeliveredIds.map((cid) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "DELIVERED" as const,
          senderId: n1Id,
          sentAt: T0,
        })),
        ...c1GapSkipIds.map((cid) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "SKIPPED" as const,
          senderId: n1Id,
          error: "Already got an offer within 72 hours (last 28 Nov, 10:00 am)",
        })),
        ...c1Meta131049Ids.map((cid) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "FAILED" as const,
          senderId: n1Id,
          errorCode: 131049,
          failedAt: T0,
        })),
        ...c1Meta130472Ids.map((cid) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "FAILED" as const,
          senderId: n1Id,
          errorCode: 130472,
          failedAt: T0,
        })),
        ...c1UnreachableIds.map((cid) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "FAILED" as const,
          senderId: n1Id,
          errorCode: 131026,
          failedAt: T0,
        })),
        ...c1OtherFailIds.map((cid, idx) => ({
          runId: c1RunId,
          customerId: cid,
          templateId: tpl1Id,
          templateName: tpl1.name,
          status: "FAILED" as const,
          senderId: n1Id,
          errorCode: idx < 5 ? 131047 : 131053,
          failedAt: T0,
        })),
      ],
    });

    // Competing scheduled WEEKLY campaign for Persona B live cross-campaign overlap check!
    const wk = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Weekly Friday Offers",
        templateId: tpl2FreshOfferId,
        senderId: n2Id,
        audienceTag: TAG,
        scheduleType: "WEEKLY",
        daysOfWeek: [5],
        sendTime: "10:00",
        active: true,
        nextRunAt: atHours(60),
      },
    });
    weeklyCampId = wk.id;

    // Seed materiality-gate tenant: 50 delivered + ONLY 2 skipped (4% < 5% and 2 < 5 -> must suppress!)
    const noiseNum = await db.whatsAppNumber.create({
      data: {
        clientId: clientNoiseId,
        label: "Noise Main",
        phoneNumberId: `pn_noise_${TAG}`,
        businessAccountId: `waba_noise_${TAG}`,
        qualityRating: "GREEN",
        statusCheckedAt: atHours(30),
        isDefault: true,
      },
    });
    const noiseTpl = await db.template.create({
      data: {
        clientId: clientNoiseId,
        name: `noise_tpl_${TAG}`,
        category: "MARKETING",
        status: "APPROVED",
        body: "Hello {{1}}",
        businessAccountId: noiseNum.businessAccountId,
      },
    });
    const noiseCustIds: string[] = [];
    for (let i = 0; i < 52; i++) {
      const c = await db.customer.create({
        data: {
          clientId: clientNoiseId,
          name: `Noise ${i}`,
          phone: `91972${String(10000 + i).padStart(7, "0")}`,
          optInAt: new Date(T0.getTime() - 10 * DAY_MS),
          optInSource: "Store",
        },
      });
      noiseCustIds.push(c.id);
    }
    const noiseCamp = await db.campaign.create({
      data: {
        clientId: clientNoiseId,
        name: "Tiny Skip Run",
        templateId: noiseTpl.id,
        senderId: noiseNum.id,
        scheduleType: "ONCE",
        active: false,
      },
    });
    const noiseRun = await db.campaignRun.create({
      data: {
        campaignId: noiseCamp.id,
        scheduledFor: T0,
        startedAt: T0,
        effectiveSenderId: noiseNum.id,
        status: "COMPLETED",
        total: 52,
      },
    });
    await db.message.createMany({
      data: [
        ...noiseCustIds.slice(0, 50).map((cid) => ({
          runId: noiseRun.id,
          customerId: cid,
          templateId: noiseTpl.id,
          templateName: noiseTpl.name,
          status: "DELIVERED" as const,
          senderId: noiseNum.id,
          sentAt: T0,
        })),
        ...noiseCustIds.slice(50, 52).map((cid) => ({
          runId: noiseRun.id,
          customerId: cid,
          templateId: noiseTpl.id,
          templateName: noiseTpl.name,
          status: "SKIPPED" as const,
          senderId: noiseNum.id,
          error: "Already got an offer within 72 hours (last 29 Nov)",
        })),
      ],
    });
  });

  after(async () => {
    const allClients = [clientAId, clientBId, clientNoiseId].filter(Boolean);
    await db.message.deleteMany({ where: { customer: { clientId: { in: allClients } } } }).catch(() => {});
    await db.campaignPolicyAck.deleteMany({ where: { clientId: { in: allClients } } }).catch(() => {});
    await db.campaignRun.deleteMany({ where: { campaign: { clientId: { in: allClients } } } }).catch(() => {});
    await db.campaign.deleteMany({ where: { clientId: { in: allClients } } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId: { in: allClients } } }).catch(() => {});
    await db.template.deleteMany({ where: { clientId: { in: allClients } } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId: { in: allClients } } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: allClients } } }).catch(() => {});
  });

  test("4. Day 0 (+6h & +18h): 1/24h rolling governor strictly blocks all 30 reached contacts with unlock wave (zero bypass)", async () => {
    for (const h of [6, 18]) {
      const p = await computeSevenWaySplitPreview(clientAId, {
        sourceCampaignId: c1Id,
        strategy: "COMBINE_ALL_ELIGIBLE",
        currentSenderId: n2Id,
        currentAudienceTag: TAG,
        templateId: tpl2FreshOfferId,
        now: atHours(h),
      });
      assert.equal(p.ok, true);
      assert.equal(p.suggestionState, "ACTIVE_COOLDOWN");
      assert.equal(p.counts.tenantFrequencyProtected, 30, `At +${h}h all 30 reached contacts must be protected by 1/24h`);
      assert.equal(p.counts.crossNumberRecent, 0, `At +${h}h ZERO contacts may be combinable inside 24h`);
      assert.equal(p.counts.recoveredUnreached, 20, "20 HELD_GAP skips must be recoverable immediately");
      assert.equal(p.counts.metaProtected, 30, "20 131049 + 10 130472 must stay globally protected");
      assert.equal(p.counts.metaDetail.otherFailedCount, 20, "10 131026 + 5 131047 + 5 131053 tracked");
      assert.ok(p.unlocks.earliestFreqUnlockAt, "Must surface exact earliestFreqUnlockAt");
      assert.ok(p.unlockWaves.some((w) => w.reason === "ROLLING_24H" && w.count === 30));
    }
  });

  test("5. Day 1 (+30h) Persona A & Persona B: all 4 options + cloned-WABA same-offer detection + live WEEKLY ripple", async () => {
    const now30 = atHours(30);

    // Persona A — COMBINE_ALL_ELIGIBLE with cloned template on WABA 2
    const comb = await computeSevenWaySplitPreview(clientAId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tpl2CloneId,
      now: now30,
    });
    assert.equal(comb.ok, true);
    assert.equal(comb.counts.tenantFrequencyProtected, 0, "1/24h expired at +30h");
    assert.equal(comb.counts.crossNumberRecent, 30, "30 N1 contacts now in 24h-72h cross-number window");
    assert.equal(comb.counts.recoveredUnreached, 20);
    assert.equal(comb.counts.freshReady, 20, "10 fresh + 10 non-131049/130472 reachable otherFailed");
    assert.equal(comb.sameTemplateRepeatCount, 30, "Cloned WABA 2 template must detect 30 exact repeats across WABAs!");
    assert.ok(comb.overlappingCampaigns.some((o) => o.campaignId === weeklyCampId), "Must show live ripple on scheduled WEEKLY campaign!");
    assert.equal(comb.impactTier, "LEVEL_3_MODAL");
    assert.equal(comb.requiresRiskAck, true);

    // Persona A — SPLIT_TWO_BATCHES & ONLY_UNREACHED server resolution
    const split = await resolveRecoveryPlanServerSide(clientAId, {
      sourceCampaignId: c1Id,
      strategy: "SPLIT_TWO_BATCHES",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tpl2FreshOfferId,
      now: now30,
    });
    assert.equal(split.ok, true);
    if (split.ok) {
      assert.equal(split.primary.includeIds.length, 40, "Part 1 = 20 fresh + 20 recoveredUnreached");
      assert.equal(split.secondary?.includeIds.length, 30, "Part 2 = 30 crossNumberRecent");
      assert.equal(split.primary.originCampaignId, c1Id);
    }

    const onlyRec = await resolveRecoveryPlanServerSide(clientAId, {
      sourceCampaignId: c1Id,
      strategy: "ONLY_UNREACHED",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      now: now30,
    });
    assert.equal(onlyRec.ok, true);
    if (onlyRec.ok) {
      assert.equal(onlyRec.primary.includeIds.length, 20);
      assert.equal(onlyRec.primary.originCampaignId, c1Id);
    }

    // Persona B (Direct / Simple merchant ignoring PreviousCampaignCard!)
    const directClone = await computeDirectCampaignImpact(clientAId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tpl2CloneId,
      now: now30,
    });
    assert.equal(directClone.sameTemplateRepeatCount, 30, "Persona B also catches cloned WABA repeat!");
    assert.equal(directClone.sameTemplateSignal, "EXACT_REPEAT");
    assert.ok(directClone.overlappingCampaigns.some((o) => o.campaignId === weeklyCampId));
    assert.equal(directClone.impactTier, "LEVEL_3_MODAL");
    assert.equal(directClone.requiresReceiptAck, true);

    // Persona B with distinct offer & no competing campaign -> LEVEL_1_INLINE (no popup fatigue!)
    await db.campaign.update({ where: { id: weeklyCampId }, data: { active: false } });
    const directClean = await computeDirectCampaignImpact(clientAId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tpl2FreshOfferId,
      now: now30,
    });
    assert.equal(directClean.sameTemplateRepeatCount, 0);
    assert.equal(directClean.overlappingCampaigns.length, 0);
    assert.equal(directClean.impactTier, "LEVEL_1_INLINE", "Clean Persona B campaign must NOT trigger modal popup");
    assert.equal(directClean.requiresReceiptAck, false);
    await db.campaign.update({ where: { id: weeklyCampId }, data: { active: true } });
  });

  test("6. Gap 10 Exact 72h Boundary (71h59m vs 72h00m vs 96h) & Day 8 Complete Expiry", async () => {
    const t71h59m = atMinutes(72 * 60 - 1);
    const t72h00m = atHours(72);
    const t96h = atHours(96);
    const t8d = atHours(192);

    // At 71h 59m: cooldown MUST still be active
    const map71 = await recentlyMarketed(
      c1DeliveredIds,
      72,
      buildMarketingGapPolicy({ scope: "PORTFOLIO", effectiveSenderId: n1Id, gapHours: 72, evaluatedAt: t71h59m }),
    );
    assert.equal(map71.size, 30, "71h59m must remain inside 72h cooldown");
    const sug71 = await getRecentCampaignSuggestions(clientAId, { forNewCampaignCard: true, now: t71h59m });
    assert.equal(sug71.length, 1);
    assert.equal(sug71[0].suggestionState, "ACTIVE_COOLDOWN");

    // At EXACT 72h 00m 00s: cooldown MUST expire!
    const map72 = await recentlyMarketed(
      c1DeliveredIds,
      72,
      buildMarketingGapPolicy({ scope: "PORTFOLIO", effectiveSenderId: n1Id, gapHours: 72, evaluatedAt: t72h00m }),
    );
    assert.equal(map72.size, 0, "Exact 72h00m must be EXPIRED (cooldownActive = (now - sentAt) < gapHours)");

    // At 72h & 96h: Surface 3 new-campaign card auto-hides; HELD_GAP skips reclassify to freshReady!
    for (const ts of [t72h00m, t96h]) {
      const cardSugs = await getRecentCampaignSuggestions(clientAId, { forNewCampaignCard: true, now: ts });
      assert.equal(cardSugs.length, 0, "Expired 72h campaign must NEVER nag on /dashboard/campaigns/new!");

      const allSugs = await getRecentCampaignSuggestions(clientAId, { lookbackDays: 7, now: ts });
      assert.equal(allSugs.length, 1);
      assert.equal(allSugs[0].suggestionState, "RETRY_131049_ONLY", "Only 131049 retry lane remains active between 72h and 7d");
      assert.equal(allSugs[0].counts.heldByGap, 0);

      const opps = await getMultiNumberOpportunities(clientAId, { now: ts });
      assert.equal(opps.some((o) => o.kind === "recover_skipped"), false, "No recover_skipped opportunity after 72h!");
      assert.equal(opps.some((o) => o.kind === "retry_131049"), true, "131049 retry review remains visible until Day 7");

      const splitExp = await computeSevenWaySplitPreview(clientAId, {
        sourceCampaignId: c1Id,
        strategy: "FRESH_AND_UNREACHED",
        currentSenderId: n1Id,
        currentAudienceTag: TAG,
        templateId: tpl1Id,
        now: ts,
      });
      assert.equal(splitExp.counts.recoveredUnreached, 0, "Expired HELD_GAP must NOT stay trapped in recoveredUnreached");
      assert.equal(splitExp.counts.crossNumberRecent, 0);
      assert.equal(splitExp.counts.thisNumberCooldown, 0);
      assert.ok(splitExp.counts.freshReady >= 70, "All 30 delivered + 20 expired gap + 10 fresh + 10 otherFail become freshReady on Main!");
    }

    // At Day 8 (+192h): even 131049 7d window expires -> completely clean!
    const sug8d = await getRecentCampaignSuggestions(clientAId, { lookbackDays: 30, now: t8d });
    assert.equal(sug8d.length, 0, "At Day 8 everything must auto-expire cleanly");
    const opps8d = await getMultiNumberOpportunities(clientAId, { now: t8d });
    assert.equal(opps8d.length, 0);
  });

  test("7. Gap 4 Opportunity Lifecycle (OPEN -> DRAFTED -> SCHEDULED) & Materiality Gate (>=5 AND >=5%)", async () => {
    const now30 = atHours(30);

    // Materiality gate: 2 skipped out of 52 (3.8% < 5% and 2 < 5) -> suppressed!
    const noiseOpps = await getMultiNumberOpportunities(clientNoiseId, { now: now30 });
    assert.equal(noiseOpps.length, 0, "Sub-threshold 2/52 skips must be suppressed as noise");

    // Initially OPEN on Client A
    const openOpps = await getMultiNumberOpportunities(clientAId, { now: now30 });
    const recOpen = openOpps.find((o) => o.kind === "recover_skipped");
    assert.ok(recOpen);
    assert.equal(recOpen.status, "OPEN");

    // Create child recovery Draft -> Opportunity transitions to DRAFTED linking directly to draft!
    const childDraft = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Recovery Draft C1",
        templateId: tpl2FreshOfferId,
        senderId: n2Id,
        originCampaignId: c1Id,
        audienceTag: "cohort:frozen",
        includeIds: [...c1GapSkipIds.slice(0, 15), ...c1DeliveredIds.slice(0, 5)],
        scheduleType: "ONCE",
        active: false,
      },
    });
    const draftOpps = await getMultiNumberOpportunities(clientAId, { now: now30 });
    const recDraft = draftOpps.find((o) => o.kind === "recover_skipped");
    assert.equal(recDraft?.status, "DRAFTED");
    assert.equal(recDraft?.linkedCampaignId, childDraft.id);
    assert.match(recDraft?.href ?? "", new RegExp(childDraft.id));

    // Schedule that child -> transitions to SCHEDULED!
    await db.campaign.update({
      where: { id: childDraft.id },
      data: { active: true, nextRunAt: atHours(40) },
    });
    const schedOpps = await getMultiNumberOpportunities(clientAId, { now: now30 });
    const recSched = schedOpps.find((o) => o.kind === "recover_skipped");
    assert.equal(recSched?.status, "SCHEDULED");

    // Day 4 Draft Drift Check + mid-flight STOP / YELLOW sender mutations!
    await db.campaign.update({ where: { id: childDraft.id }, data: { active: false, nextRunAt: null } });
    await db.customer.updateMany({ where: { id: { in: c1GapSkipIds.slice(0, 3) } }, data: { optedOut: true } });
    await db.whatsAppNumber.update({ where: { id: n2Id }, data: { qualityRating: "YELLOW" } });

    const driftYellow = await evaluateDraftDrift(clientAId, childDraft.id, atHours(96));
    assert.ok(driftYellow);
    assert.equal(driftYellow.isParentGapExpired, true, "Parent 72h gap expired at 96h");
    assert.equal(driftYellow.newlyOptedOut, 3, "3 mid-flight STOP opt-outs detected");
    assert.equal(driftYellow.newlyReachedInFamily, 5, "5 already reached by parent C1 detected & protected");
    assert.equal(driftYellow.senderHealthy, false, "YELLOW sender detected");
    assert.equal(driftYellow.recommendedAction, "FIX_SENDER_OR_TEMPLATE");

    // Restore GREEN -> recommends lineage-safe REFRESH_KEEP_HISTORY
    await db.whatsAppNumber.update({ where: { id: n2Id }, data: { qualityRating: "GREEN", statusCheckedAt: atHours(96) } });
    const driftGreen = await evaluateDraftDrift(clientAId, childDraft.id, atHours(96));
    assert.equal(driftGreen?.senderHealthy, true);
    assert.equal(driftGreen?.stillReady, 12, "15 gapSkips - 3 optedOut = 12 still ready; 5 C1-reached excluded");
    assert.equal(driftGreen?.recommendedAction, "REFRESH_KEEP_HISTORY");

    // Clean up mutations
    await db.customer.updateMany({ where: { id: { in: c1GapSkipIds.slice(0, 3) } }, data: { optedOut: false } });
    await db.campaign.delete({ where: { id: childDraft.id } });
  });

  test("8. Gap 5 Cross-WABA Strict Parity, Day 21 Cross-Tenant Isolation & Day 22 Policy Tightening (72h -> 96h)", async () => {
    // Strict parity finds exact clone on WABA 2 even with a different name!
    const waba2 = (await db.whatsAppNumber.findUniqueOrThrow({ where: { id: n2Id } })).businessAccountId;
    const match = await findEquivalentTemplateOnWaba(clientAId, tpl1Id, waba2);
    assert.equal(match.matchStatus, "EXACT_APPROVED");
    assert.equal(match.matchId, tpl2CloneId);

    // Cross-tenant isolation: Client B sees ZERO of Client A's data
    assert.equal((await getRecentCampaignSuggestions(clientBId, { now: atHours(30) })).length, 0);
    assert.equal((await getMultiNumberOpportunities(clientBId, { now: atHours(30) })).length, 0);
    assert.equal(await evaluateDraftDrift(clientBId, c1Id, atHours(30)), null);
    assert.equal((await findEquivalentTemplateOnWaba(clientBId, tpl1Id, waba2)).matchStatus, "NONE");

    // Day 22 Policy Tightening: raising marketingGapHours 72h -> 96h enforces stricter 96h at +80h!
    await db.client.update({ where: { id: clientAId }, data: { marketingGapHours: 96 } });
    const tighter = await computeSevenWaySplitPreview(clientAId, {
      sourceCampaignId: c1Id,
      strategy: "FRESH_AND_UNREACHED",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tpl2FreshOfferId,
      now: atHours(80),
    });
    assert.equal(tighter.gapHours, 96);
    assert.equal(tighter.counts.crossNumberRecent, 30, "At +80h under tightened 96h gap, 30 contacts must still be in cooldown!");
    await db.client.update({ where: { id: clientAId }, data: { marketingGapHours: 72 } });
  });
});
