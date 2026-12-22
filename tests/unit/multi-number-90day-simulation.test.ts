import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { DAY_MS, HOUR_MS } from "../../src/lib/marketing-frequency-shared";
import { encodeTags } from "../../src/lib/audience-tags";
import { partitionAudienceDetailed } from "../../src/lib/campaign-preflight";
import {
  classifyCanonicalRecipients,
  computeDirectCampaignImpact,
  computeSevenWaySplitPreview,
  evaluateDraftDrift,
  getMultiNumberOpportunities,
  getRecentCampaignSuggestions,
  resolveRecoveryPlanServerSide,
} from "../../src/lib/previous-campaign-planner";

describe("90-Day Long-Term Multi-Number, Multi-Template & Bypass-Resistance Simulation (Months 1–3)", () => {
  const TAG = `sim90_${Date.now()}`;
  const DAY0 = new Date("2026-09-20T04:30:00.000Z"); // 10:00 AM IST Day 0
  const atDay = (d: number, extraHours = 0) => new Date(DAY0.getTime() + d * DAY_MS + extraHours * HOUR_MS);

  let clientId = "";
  let n1Id = "";
  let n2Id = "";
  let n3Id = "";
  let tplOfferAW1Id = "";
  let tplOfferAW2CloneId = "";
  let tplOfferAW2VariantId = "";
  let tplOfferBW2Id = "";
  let tplOfferCW2ImgId = "";
  let tplUtilityW1Id = "";

  let c1Id = "";
  let c4Id = "";
  let c5Id = "";
  let weeklyId = "";

  const grpReached: string[] = [];
  const grpGapSkip: string[] = [];
  const grp131049: string[] = [];
  const grp130472: string[] = [];
  const grpStop: string[] = [];
  const grpUnreach: string[] = [];
  const grpFresh: string[] = [];

  before(async () => {
    const client = await db.client.create({
      data: {
        name: `90-Day Sim Shop ${TAG}`,
        marketingGapHours: 72,
        marketingGapScope: "PER_NUMBER",
        quietFrom: "21:00",
        quietTo: "09:00",
      },
    });
    clientId = client.id;

    const w1 = `waba90_1_${TAG}`;
    const w2 = `waba90_2_${TAG}`;

    n1Id = (
      await db.whatsAppNumber.create({
        data: {
          clientId,
          label: "Main Store",
          phoneNumberId: `pn90_1_${TAG}`,
          businessAccountId: w1,
          displayPhone: "+91 96294 41333",
          qualityRating: "GREEN",
          messagingTier: "TIER_10K",
          isDefault: true,
          statusCheckedAt: atDay(90),
        },
      })
    ).id;

    n2Id = (
      await db.whatsAppNumber.create({
        data: {
          clientId,
          label: "Secondary Branch",
          phoneNumberId: `pn90_2_${TAG}`,
          businessAccountId: w2,
          displayPhone: "+91 96294 48333",
          qualityRating: "GREEN",
          messagingTier: "TIER_10K",
          dailyCap: 1500,
          statusCheckedAt: atDay(90),
        },
      })
    ).id;

    n3Id = (
      await db.whatsAppNumber.create({
        data: {
          clientId,
          label: "Festival Desk",
          phoneNumberId: `pn90_3_${TAG}`,
          businessAccountId: w2,
          displayPhone: "+91 96294 49333",
          qualityRating: "GREEN",
          messagingTier: "TIER_10K",
          dailyCap: 1000,
          statusCheckedAt: atDay(90),
        },
      })
    ).id;

    tplOfferAW1Id = (
      await db.template.create({
        data: {
          clientId,
          name: `offer_a_w1_${TAG}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          body: "Hi {{1}}, get 10% off cold-pressed oil with code OIL10!",
          variables: { "1": { source: "name" } },
          businessAccountId: w1,
        },
      })
    ).id;

    tplOfferAW2CloneId = (
      await db.template.create({
        data: {
          clientId,
          name: `offer_a_w2_renamed_${TAG}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          body: "Hi {{1}}, get 10% off cold-pressed oil with code OIL10!",
          variables: { "1": { source: "name" } },
          businessAccountId: w2,
        },
      })
    ).id;

    tplOfferAW2VariantId = (
      await db.template.create({
        data: {
          clientId,
          name: `offer_a_alt_copy_${TAG}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          body: "Weekend deal for {{1}}: save 10% today using coupon OIL10 at checkout.",
          variables: { "1": { source: "name" } },
          businessAccountId: w2,
        },
      })
    ).id;

    tplOfferBW2Id = (
      await db.template.create({
        data: {
          clientId,
          name: `offer_b_20pct_${TAG}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          body: "Hi {{1}}, get 20% off cold-pressed oil with code OIL20!",
          variables: { "1": { source: "name" } },
          businessAccountId: w2,
        },
      })
    ).id;

    tplOfferCW2ImgId = (
      await db.template.create({
        data: {
          clientId,
          name: `offer_c_img_${TAG}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          headerType: "IMAGE",
          headerMediaUrl: "https://www.thabaal.in/api/upload/winter_ghee_c.png",
          body: "Hello {{1}}, fresh winter harvest batch is now open for booking.",
          variables: { "1": { source: "name" } },
          businessAccountId: w2,
        },
      })
    ).id;

    tplUtilityW1Id = (
      await db.template.create({
        data: {
          clientId,
          name: `order_shipped_${TAG}`,
          language: "en",
          category: "UTILITY",
          status: "APPROVED",
          body: "Order update for {{1}}: your parcel is out for delivery.",
          variables: { "1": { source: "name" } },
          businessAccountId: w1,
        },
      })
    ).id;

    let seq = 20000;
    const mk = async (label: string, extra: Record<string, unknown> = {}) => {
      seq++;
      const c = await db.customer.create({
        data: {
          clientId,
          name: `${label} ${seq}`,
          phone: `91974${String(seq).padStart(7, "0")}`,
          tags: [TAG],
          optInAt: new Date(DAY0.getTime() - 30 * DAY_MS),
          optInSource: "In-store WhatsApp opt-in",
          ...extra,
        },
      });
      return c.id;
    };

    for (let i = 0; i < 25; i++) grpReached.push(await mk("Reached"));
    for (let i = 0; i < 10; i++) grpGapSkip.push(await mk("GapSkip"));
    for (let i = 0; i < 10; i++) grp131049.push(await mk("M131049"));
    for (let i = 0; i < 5; i++) grp130472.push(await mk("M130472"));
    for (let i = 0; i < 5; i++) grpStop.push(await mk("Stopped", { optedOut: true }));
    for (let i = 0; i < 5; i++) grpUnreach.push(await mk("Unreach", { unreachable: true }));
    for (let i = 0; i < 10; i++) grpFresh.push(await mk("Fresh"));

    // --- MONTH 1 (Day 0): C1 fires on N1 with Offer A ---
    c1Id = (
      await db.campaign.create({
        data: { clientId, name: "M1 Day0 Offer A", templateId: tplOfferAW1Id, senderId: n1Id, audienceTag: TAG, scheduleType: "ONCE", active: false },
      })
    ).id;
    const r1 = await db.campaignRun.create({
      data: { campaignId: c1Id, scheduledFor: atDay(0), startedAt: atDay(0), effectiveSenderId: n1Id, status: "COMPLETED", total: 60 },
    });
    await db.message.createMany({
      data: [
        ...grpReached.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "DELIVERED" as const, senderId: n1Id, sentAt: atDay(0) })),
        ...grpGapSkip.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "SKIPPED" as const, senderId: n1Id, error: "Already got an offer within 72 hours (last 18 Sep)" })),
        ...grp131049.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "FAILED" as const, senderId: n1Id, errorCode: 131049, failedAt: atDay(0) })),
        ...grp130472.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "FAILED" as const, senderId: n1Id, errorCode: 130472, failedAt: atDay(0) })),
        ...grpStop.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "SKIPPED" as const, senderId: n1Id, error: "Customer opted out" })),
        ...grpUnreach.map((customerId) => ({ runId: r1.id, customerId, templateId: tplOfferAW1Id, templateName: `offer_a_w1_${TAG}`, status: "FAILED" as const, senderId: n1Id, errorCode: 131026, failedAt: atDay(0) })),
        // Utility order update at +1h to grpFresh -> MUST NOT count as marketing!
        ...grpFresh.map((customerId) => ({ customerId, templateId: tplUtilityW1Id, templateName: `order_shipped_${TAG}`, status: "DELIVERED" as const, senderId: n1Id, sentAt: atDay(0, 1) })),
      ],
    });

    // --- MONTH 1 (Days 2 & 5): 2nd & 3rd marketing touches on grpReached[0..9] across N2 and N3 (tests 3/7d cap!) ---
    const c2 = await db.campaign.create({
      data: { clientId, name: "M1 Day2 N2 Promo", templateId: tplOfferBW2Id, senderId: n2Id, audienceTag: "cohort:frozen", includeIds: grpReached.slice(0, 10), scheduleType: "ONCE", active: false },
    });
    const r2 = await db.campaignRun.create({
      data: { campaignId: c2.id, scheduledFor: atDay(2), startedAt: atDay(2), effectiveSenderId: n2Id, status: "COMPLETED", total: 10 },
    });
    const c3 = await db.campaign.create({
      data: { clientId, name: "M1 Day5 N3 Promo", templateId: tplOfferCW2ImgId, senderId: n3Id, audienceTag: "cohort:frozen", includeIds: grpReached.slice(0, 10), scheduleType: "ONCE", active: false },
    });
    const r3 = await db.campaignRun.create({
      data: { campaignId: c3.id, scheduledFor: atDay(5), startedAt: atDay(5), effectiveSenderId: n3Id, status: "COMPLETED", total: 10 },
    });
    await db.message.createMany({
      data: [
        ...grpReached.slice(0, 10).map((customerId) => ({ runId: r2.id, customerId, templateId: tplOfferBW2Id, templateName: `offer_b_20pct_${TAG}`, status: "DELIVERED" as const, senderId: n2Id, sentAt: atDay(2) })),
        ...grpReached.slice(0, 10).map((customerId) => ({ runId: r3.id, customerId, templateId: tplOfferCW2ImgId, templateName: `offer_c_img_${TAG}`, status: "DELIVERED" as const, senderId: n3Id, sentAt: atDay(5) })),
      ],
    });

    // --- MONTH 2 (Day 45): C4 fires on N1 with Offer B ---
    c4Id = (
      await db.campaign.create({
        data: { clientId, name: "M2 Day45 Offer B", templateId: tplOfferBW2Id, senderId: n1Id, audienceTag: TAG, scheduleType: "ONCE", active: false },
      })
    ).id;
    const r4 = await db.campaignRun.create({
      data: { campaignId: c4Id, scheduledFor: atDay(45), startedAt: atDay(45), effectiveSenderId: n1Id, status: "COMPLETED", total: 35 },
    });
    await db.message.createMany({
      data: [
        ...grpReached.map((customerId) => ({ runId: r4.id, customerId, templateId: tplOfferBW2Id, templateName: `offer_b_20pct_${TAG}`, status: "DELIVERED" as const, senderId: n1Id, sentAt: atDay(45) })),
        ...grpGapSkip.map((customerId) => ({ runId: r4.id, customerId, templateId: tplOfferBW2Id, templateName: `offer_b_20pct_${TAG}`, status: "SKIPPED" as const, senderId: n1Id, error: "Already got an offer within 72 hours (last 2 Nov)" })),
      ],
    });

    // --- MONTH 3 (Day 75): C5 fires on N2 with Offer C ---
    c5Id = (
      await db.campaign.create({
        data: { clientId, name: "M3 Day75 Winter Harvest", templateId: tplOfferCW2ImgId, senderId: n2Id, audienceTag: TAG, scheduleType: "ONCE", active: false },
      })
    ).id;
    const r5 = await db.campaignRun.create({
      data: { campaignId: c5Id, scheduledFor: atDay(75), startedAt: atDay(75), effectiveSenderId: n2Id, status: "COMPLETED", total: 25 },
    });
    await db.message.createMany({
      data: grpReached.map((customerId) => ({
        runId: r5.id,
        customerId,
        templateId: tplOfferCW2ImgId,
        templateName: `offer_c_img_${TAG}`,
        status: "DELIVERED" as const,
        senderId: n2Id,
        sentAt: atDay(75),
      })),
    });

    // Competing scheduled WEEKLY campaign for Month 2 live ripple check
    weeklyId = (
      await db.campaign.create({
        data: {
          clientId,
          name: "Weekly Friday Broadcast",
          templateId: tplOfferCW2ImgId,
          senderId: n2Id,
          audienceTag: TAG,
          scheduleType: "WEEKLY",
          daysOfWeek: [5],
          sendTime: "10:00",
          active: true,
          nextRunAt: atDay(56),
        },
      })
    ).id;
  });

  after(async () => {
    if (!clientId) return;
    await db.message.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.campaignPolicyAck.deleteMany({ where: { clientId } }).catch(() => {});
    await db.campaignRun.deleteMany({ where: { campaign: { clientId } } }).catch(() => {});
    await db.campaign.deleteMany({ where: { clientId } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId } }).catch(() => {});
    await db.template.deleteMany({ where: { clientId } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId } }).catch(() => {});
    await db.client.deleteMany({ where: { id: clientId } }).catch(() => {});
  });

  test("1. Month 1 (Days 0–15): Utility isolation, 1/24h & 3/7d bypass resistance, PORTFOLIO lock, cloned-WABA repeat & 14d auto-expiry", async () => {
    // Day 0 (+10h): Utility message to grpFresh does NOT block them; all 25 marketing-reached blocked by 1/24h!
    const d0 = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferBW2Id,
      now: atDay(0, 10),
    });
    assert.equal(d0.counts.freshReady, 10, "Utility order update at +1h MUST NOT block grpFresh");
    assert.equal(d0.counts.tenantFrequencyProtected, 25, "All 25 reached blocked by 1/24h");
    assert.equal(d0.counts.crossNumberRecent, 0, "Cannot bypass 1/24h via Secondary number");

    // Day 1 (+30h): Cloned WABA 2 template caught; PORTFOLIO mode strictly blocks COMBINE_ALL_ELIGIBLE!
    const d1Clone = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferAW2CloneId,
      now: atDay(1, 6),
    });
    assert.equal(d1Clone.sameTemplateRepeatCount, 25, "Cloned WABA 2 template caught across WABAs");
    assert.equal(d1Clone.requiresRiskAck, true);

    await db.client.update({ where: { id: clientId }, data: { marketingGapScope: "PORTFOLIO" } });
    const portReject = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferBW2Id,
      now: atDay(1, 6),
    });
    assert.equal(portReject.ok, false, "PORTFOLIO mode must reject cross-number combine server-side");
    await db.client.update({ where: { id: clientId }, data: { marketingGapScope: "PER_NUMBER" } });

    // Day 6 (+144h): grpReached[0..9] got 3 marketing touches across N1 (Day 0), N2 (Day 2), N3 (Day 5) -> 4th attempt BLOCKED by 3/7d!
    const d6Direct = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n1Id,
      currentAudienceTag: TAG,
      templateId: tplOfferBW2Id,
      now: atDay(6, 12),
    });
    assert.equal(d6Direct.tenantFrequencyProtected, 10, "3 marketing sends across 3 different numbers within 7d must hit 3/7d cap!");

    // Day 10: Persona B tries same commercial offer (OIL10) with completely different wording -> CAUGHT!
    const d10Variant = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferAW2VariantId,
      now: atDay(10),
    });
    assert.equal(d10Variant.sameTemplateRepeatCount, 25);
    assert.equal(d10Variant.sameTemplateSignal, "SAME_OFFER_VARIANT");
    assert.equal(d10Variant.impactTier, "LEVEL_3_MODAL");

    // Day 15 (> 14d): Offer A repeat window auto-expires cleanly!
    const d15 = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferAW2VariantId,
      now: atDay(15),
    });
    assert.equal(d15.sameTemplateRepeatCount, 0, "After 14 days, same-offer repetition warning must expire cleanly");
  });

  test("2. Month 2 (Days 45–60): Draft lifecycle, stale-draft drift & live WEEKLY ripple clearing immediately on pause", async () => {
    // Day 46: Create recovery draft for C4 -> Opportunity Strip shows DRAFTED
    const m2Draft = await db.campaign.create({
      data: {
        clientId,
        name: "M2 Part 2 Draft",
        templateId: tplOfferCW2ImgId,
        senderId: n2Id,
        originCampaignId: c4Id,
        audienceTag: "cohort:frozen",
        includeIds: [...grpGapSkip, ...grpReached.slice(0, 5)],
        scheduleType: "ONCE",
        active: false,
      },
    });
    const opps46 = await getMultiNumberOpportunities(clientId, { now: atDay(46, 6) });
    const rec46 = opps46.find((o) => o.campaignId === c4Id && o.kind === "recover_skipped");
    assert.equal(rec46?.status, "DRAFTED");
    assert.equal(rec46?.linkedCampaignId, m2Draft.id);

    // Day 50 (120h > 72h): C4 cooldown expired -> Opportunity auto-hides & drift flags parent expiry + 5 family reached!
    const opps50 = await getMultiNumberOpportunities(clientId, { now: atDay(50) });
    assert.equal(opps50.some((o) => o.campaignId === c4Id && o.kind === "recover_skipped"), false);

    const drift50 = await evaluateDraftDrift(clientId, m2Draft.id, atDay(50));
    assert.equal(drift50?.isParentGapExpired, true);
    assert.equal(drift50?.newlyReachedInFamily, 5);
    assert.equal(drift50?.stillReady, 10);
    assert.equal(drift50?.recommendedAction, "REFRESH_KEEP_HISTORY");

    // Day 55: Live ripple on active WEEKLY -> then pause WEEKLY -> ripple drops to 0 IMMEDIATELY (zero stale cache!)
    const ripActive = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferCW2ImgId,
      now: atDay(55),
    });
    assert.ok(ripActive.overlappingCampaigns.some((o) => o.campaignId === weeklyId));
    assert.equal(ripActive.impactTier, "LEVEL_3_MODAL");

    await db.campaign.update({ where: { id: weeklyId }, data: { active: false } });
    const ripCleared = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferCW2ImgId,
      now: atDay(55),
    });
    assert.equal(ripCleared.overlappingCampaigns.length, 0, "Pausing competing WEEKLY must clear ripple immediately");
    assert.equal(ripCleared.impactTier, "LEVEL_1_INLINE");

    await db.campaign.delete({ where: { id: m2Draft.id } });
  });

  test("3. Month 3 (Days 75–90): Policy tightening 72h->96h boundary + zero Month 1/2 stale noise at Day 90", async () => {
    // Tighten gap to 96h
    await db.client.update({ where: { id: clientId }, data: { marketingGapHours: 96 } });

    // Day 78 (+78h after C5): STILL active under 96h gap!
    const sugs78 = await getRecentCampaignSuggestions(clientId, { forNewCampaignCard: true, now: atDay(78, 6) });
    assert.equal(sugs78.length, 1);
    assert.equal(sugs78[0].campaignId, c5Id);
    assert.equal(sugs78[0].suggestionState, "ACTIVE_COOLDOWN");

    // Day 79 (+96h 00m exact): C5 auto-expires!
    const sugs79 = await getRecentCampaignSuggestions(clientId, { forNewCampaignCard: true, now: atDay(79) });
    assert.equal(sugs79.length, 0, "Exact 96h boundary must auto-expire C5");

    // Day 90 (end of 3-month simulation): ZERO stale suggestions or opportunities from Months 1, 2, or 3!
    const sugs90 = await getRecentCampaignSuggestions(clientId, { lookbackDays: 30, now: atDay(90) });
    assert.equal(sugs90.length, 0, "Day 90 must have zero stale suggestions from past 90 days");
    const opps90 = await getMultiNumberOpportunities(clientId, { now: atDay(90) });
    assert.equal(opps90.length, 0, "Day 90 Opportunity Strip must be 100% clean");

    await db.client.update({ where: { id: clientId }, data: { marketingGapHours: 72 } });
  });

  test("4. Canonical disjoint recipient decision: distinct vs partially overlapping freq/cooldown (no double-subtraction!) + HMAC v1 fingerprint", async () => {
    const ids = Array.from({ length: 42 }, (_, i) => `c_${i}`);
    const permExcl = new Set(["c_0", "c_1"]); // 2 STOP
    const meta131049 = new Set(["c_2", "c_3", "c_4", "c_5", "c_6"]); // 5 Meta 131049
    const freqIds = ["c_7", "c_8", "c_9", "c_10", "c_11", "c_12", "c_13"]; // 7 frequency protected
    const freqMap = new Map(freqIds.map((id) => [id, { blocked: true, nextEligibleAt: atDay(2).toISOString() }]));

    // Case A: 3 cooldown contacts OVERLAP the 7 freq contacts (like live MCP seed: 3 freq7d also in 72h gap) -> Ready MUST be 28 (NOT 25!)
    const overlapCooldown = new Map([
      ["c_11", atDay(1)],
      ["c_12", atDay(1)],
      ["c_13", atDay(1)],
    ]);
    const resOverlap = classifyCanonicalRecipients({
      candidateIds: ids,
      permanentlyExcludedIds: permExcl,
      meta131049Ids: meta131049,
      frequencyBlockedMap: freqMap,
      cooldownUnlockMap: overlapCooldown,
      gapHours: 72,
      isMarketing: true,
    });
    assert.equal(resOverlap.summary.audienceMatches, 42);
    assert.equal(resOverlap.summary.permanentlyExcluded, 2);
    assert.equal(resOverlap.summary.metaProtected, 5);
    assert.equal(resOverlap.summary.deferredByFrequency, 7);
    assert.equal(resOverlap.summary.deferredByCooldown, 0, "Overlapping 3 cooldown contacts must NOT double-subtract!");
    assert.equal(resOverlap.summary.eligibleToSendNow, 28);

    // Case B: All 3 cooldown contacts are DISTINCT from the 7 freq contacts -> Ready MUST be 25 (zero overcount!)
    const distinctCooldown = new Map([
      ["c_14", atDay(1)],
      ["c_15", atDay(1)],
      ["c_16", atDay(1)],
    ]);
    const resDistinct = classifyCanonicalRecipients({
      candidateIds: ids,
      permanentlyExcludedIds: permExcl,
      meta131049Ids: meta131049,
      frequencyBlockedMap: freqMap,
      cooldownUnlockMap: distinctCooldown,
      gapHours: 72,
      isMarketing: true,
    });
    assert.equal(resDistinct.summary.audienceMatches, 42);
    assert.equal(resDistinct.summary.deferredByFrequency, 7);
    assert.equal(resDistinct.summary.deferredByCooldown, 3);
    assert.equal(resDistinct.summary.eligibleToSendNow, 25, "Distinct 7 freq + 3 cooldown must leave exactly 25 ready!");
    assert.equal(
      resDistinct.summary.eligibleToSendNow +
        resDistinct.summary.deferredByFrequency +
        resDistinct.summary.deferredByCooldown +
        resDistinct.summary.metaProtected +
        resDistinct.summary.permanentlyExcluded,
      resDistinct.summary.audienceMatches,
    );

    // Case C: Live DB Direct Impact & Preview use versioned HMAC-SHA256 ("v1:...") and exact canonical math
    const d1Direct = await computeDirectCampaignImpact(clientId, {
      currentSenderId: n2Id,
      currentAudienceTag: TAG,
      templateId: tplOfferAW2CloneId,
      now: atDay(1, 6),
    });
    assert.ok(d1Direct.impactHash.startsWith("v1:"), "Impact hash must use keyed HMAC-SHA256 versioned prefix");
    assert.equal(d1Direct.sendableNowAfterFreq, d1Direct.canonicalSummary.eligibleToSendNow);
    assert.equal(
      d1Direct.canonicalSummary.eligibleToSendNow +
        d1Direct.canonicalSummary.deferredByFrequency +
        d1Direct.canonicalSummary.deferredByCooldown +
        d1Direct.canonicalSummary.metaProtected +
        d1Direct.canonicalSummary.permanentlyExcluded,
      d1Direct.canonicalSummary.audienceMatches,
      "Direct Impact canonical summary must be 100% disjoint and sum cleanly",
    );
  });

  test("5. Cross-Tag Isolation & Multi-Tag (ANY vs ALL): previous campaign on Tag A NEVER leaks foreign-tag contacts into Tag B!", async () => {
    const tagOnlyB = `only_vip_iso_${TAG}`;
    const tagShared = `shared_ab_iso_${TAG}`;
    // Create 6 Tag-B-only customers (5 active + 1 optedOut) + 3 customers carrying BOTH TAG (Tag A) and tagOnlyB
    const vipOnlyIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const c = await db.customer.create({
        data: { clientId, name: `VIP Only ${i}`, phone: `9197880000${i}`, tags: [tagOnlyB], optInAt: atDay(0), optInSource: "Counter" },
      });
      vipOnlyIds.push(c.id);
    }
    const vipOptOut = await db.customer.create({
      data: { clientId, name: "VIP OptOut", phone: "91978800099", tags: [tagOnlyB], optInAt: atDay(0), optInSource: "Counter", optedOut: true },
    });
    const sharedIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await db.customer.create({
        data: { clientId, name: `Shared AB ${i}`, phone: `9197880010${i}`, tags: [TAG, tagShared], optInAt: atDay(0), optInSource: "Counter" },
      });
      sharedIds.push(c.id);
    }

    // 1. Selecting tagOnlyB (0 overlap with C1 on TAG!) -> overlap MUST be 0, and ZERO Tag-A contacts may leak into FRESH_AND_UNREACHED or COMBINE_ALL_ELIGIBLE!
    const sugsB = await getRecentCampaignSuggestions(clientId, {
      forNewCampaignCard: true,
      currentSenderId: n2Id,
      currentAudienceTag: tagOnlyB,
      now: atDay(1, 6),
    });
    const c1SugB = sugsB.find((s) => s.campaignId === c1Id);
    assert.equal(c1SugB?.overlapWithCurrentAudience, 0, "Tag B with 0 shared contacts must report overlapWithCurrentAudience === 0");

    const prevB = await computeSevenWaySplitPreview(clientId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: tagOnlyB,
      templateId: tplOfferBW2Id,
      now: atDay(1, 6),
    });
    assert.equal(prevB.counts.total, 6, "Tag B total must be EXACTLY 6 (5 active + 1 optedOut), NEVER polluted by C1's Tag A customers!");
    assert.equal(prevB.counts.freshReady, 5);
    assert.equal(prevB.counts.permanentlyExcluded, 1, "Tag B optedOut must be truthfully counted in Blocked!");
    assert.equal(prevB.counts.recoveredUnreached, 0, "Foreign Tag A skips must NOT leak into Tag B recoveredUnreached!");
    assert.equal(prevB.counts.crossNumberRecent, 0, "Foreign Tag A reached must NOT leak into Tag B crossNumberRecent!");
    assert.equal(prevB.strategyCounts.combineAllEligible, 5, "Tag B COMBINE_ALL_ELIGIBLE must strictly send to 5 Tag B contacts only!");
    assert.equal(prevB.strategyCounts.onlyUnreached, grpGapSkip.length, "Explicit ONLY_UNREACHED still knows all C1 soft skips when explicitly chosen!");

    const resolvedB = await resolveRecoveryPlanServerSide(clientId, {
      sourceCampaignId: c1Id,
      strategy: "COMBINE_ALL_ELIGIBLE",
      currentSenderId: n2Id,
      currentAudienceTag: tagOnlyB,
      templateId: tplOfferBW2Id,
      now: atDay(1, 6),
    });
    assert.equal(resolvedB.ok, true);
    if (resolvedB.ok) {
      assert.equal(resolvedB.primary.includeIds.length, 5);
      for (const id of resolvedB.primary.includeIds) {
        assert.ok(vipOnlyIds.includes(id), "Every resolved recipient MUST belong to Tag B!");
      }
    }

    // 2. Multi-Tag ANY (OR) vs ALL (AND): tagOnlyB + tagShared
    const anyTag = encodeTags({ match: "any", tags: [tagOnlyB, tagShared] });
    const allTag = encodeTags({ match: "all", tags: [TAG, tagShared] });
    const [directAny, partAny, directAll, partAll] = await Promise.all([
      computeDirectCampaignImpact(clientId, { currentSenderId: n2Id, currentAudienceTag: anyTag, templateId: tplOfferBW2Id, now: atDay(1, 6) }),
      partitionAudienceDetailed(clientId, anyTag, { templateId: tplOfferBW2Id, senderId: n2Id }),
      computeDirectCampaignImpact(clientId, { currentSenderId: n2Id, currentAudienceTag: allTag, templateId: tplOfferBW2Id, now: atDay(1, 6) }),
      partitionAudienceDetailed(clientId, allTag, { templateId: tplOfferBW2Id, senderId: n2Id }),
    ]);
    assert.equal(directAny.canonicalSummary.audienceMatches, 9, "ANY(tagOnlyB, tagShared) = 6 + 3 = 9");
    assert.equal(directAny.canonicalSummary.eligibleToSendNow, 8, "ANY ready = 5 + 3 = 8");
    assert.equal(directAny.canonicalSummary.permanentlyExcluded, 1, "ANY excluded = 1 optedOut");
    assert.equal(partAny.canonicalSummary?.audienceMatches, 9, "Preflight & Direct Impact agree on ANY total = 9");
    assert.equal(partAny.canonicalSummary?.eligibleToSendNow, 8, "Preflight & Direct Impact agree on ANY ready = 8");

    assert.equal(directAll.canonicalSummary.audienceMatches, 3, "ALL(TAG, tagShared) = exact intersection 3");
    assert.equal(directAll.canonicalSummary.eligibleToSendNow, 3);
    assert.equal(partAll.canonicalSummary?.audienceMatches, 3, "Preflight & Direct Impact agree on ALL total = 3");
    assert.equal(partAll.canonicalSummary?.eligibleToSendNow, 3);

    // Cleanup helper rows
    await db.customer.deleteMany({ where: { id: { in: [...vipOnlyIds, vipOptOut.id, ...sharedIds] } } });
  });
});
