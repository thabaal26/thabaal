import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { alreadyReachedWhere, offerSkipWhere } from "../../src/lib/audiences";
import { partitionAudienceDetailed, validateCampaignPreflight } from "../../src/lib/campaign-preflight";
import { processRun, startRun, CampaignSenderQualityError } from "../../src/lib/dispatcher";
import { buildMarketingGapPolicy, classifyGapSource, normalizeMarketingGapScope } from "../../src/lib/marketing-gap";
import { recentlyMarketed } from "../../src/lib/rules";
import { resolveEffectiveSender } from "../../src/lib/senders";

const TAG = `mn_gap_${Date.now()}`;

describe("MULTI-NUMBER MARKETING GAP: PER_NUMBER scope, run snapshots, lineage & global Meta holdbacks", () => {
  let clientAId = "";
  let clientBId = "";
  let numA1Id = "";
  let numA2Id = "";
  let numB1Id = "";
  let tplAId = "";
  let tplUtilAId = "";
  let custSameId = "";
  let custOtherId = "";
  let custNullId = "";
  let cust131049Id = "";
  let cust130472Id = "";
  let custOptOutId = "";
  let custFreshId = "";

  before(async () => {
    const clientA = await db.client.create({
      data: {
        name: `MN Gap Shop A ${TAG}`,
        marketingGapHours: 72,
        marketingGapScope: "PORTFOLIO",
        quietFrom: null,
        quietTo: null,
        workspaceMode: "LIVE_ACTIVE",
        planRequired: false,
      },
    });
    const clientB = await db.client.create({
      data: {
        name: `MN Gap Shop B ${TAG}`,
        marketingGapHours: 72,
        marketingGapScope: "PORTFOLIO",
        workspaceMode: "LIVE_ACTIVE",
        planRequired: false,
      },
    });
    clientAId = clientA.id;
    clientBId = clientB.id;

    const numA1 = await db.whatsAppNumber.create({
      data: {
        clientId: clientAId,
        label: "Main Number A1",
        phoneNumberId: `pn_a1_${TAG}`,
        businessAccountId: `waba_a_${TAG}`,
        displayPhone: "+91 90000 11111",
        isDefault: true,
        qualityRating: "GREEN",
        statusCheckedAt: new Date(),
      },
    });
    const numA2 = await db.whatsAppNumber.create({
      data: {
        clientId: clientAId,
        label: "Second Number A2",
        phoneNumberId: `pn_a2_${TAG}`,
        businessAccountId: `waba_a_${TAG}`,
        displayPhone: "+91 90000 22222",
        isDefault: false,
        qualityRating: "GREEN",
        statusCheckedAt: new Date(),
      },
    });
    const numB1 = await db.whatsAppNumber.create({
      data: {
        clientId: clientBId,
        label: "Foreign Number B1",
        phoneNumberId: `pn_b1_${TAG}`,
        businessAccountId: `waba_b_${TAG}`,
        isDefault: true,
        qualityRating: "GREEN",
        statusCheckedAt: new Date(),
      },
    });
    numA1Id = numA1.id;
    numA2Id = numA2.id;
    numB1Id = numB1.id;

    const tplA = await db.template.create({
      data: {
        clientId: clientAId,
        businessAccountId: `waba_a_${TAG}`,
        name: `mn_offer_${TAG}`,
        category: "MARKETING",
        status: "APPROVED",
        body: "Hello {{1}}, special offer!",
        variables: { "1": "name" },
      },
    });
    const tplUtil = await db.template.create({
      data: {
        clientId: clientAId,
        businessAccountId: `waba_a_${TAG}`,
        name: `mn_util_${TAG}`,
        category: "UTILITY",
        status: "APPROVED",
        body: "Order update for {{1}}",
        variables: { "1": "name" },
      },
    });
    tplAId = tplA.id;
    tplUtilAId = tplUtil.id;

    const mkCust = (suffix: string, phoneLast: string, extra: Record<string, unknown> = {}) =>
      db.customer.create({
        data: {
          clientId: clientAId,
          name: `Cust ${suffix}`,
          phone: `91987654${phoneLast}`,
          optInAt: new Date(),
          optInSource: "store checkout",
          tags: [TAG],
          ...extra,
        },
      });

    custSameId = (await mkCust("Same", "0001")).id;
    custOtherId = (await mkCust("Other", "0002")).id;
    custNullId = (await mkCust("Null", "0003")).id;
    cust131049Id = (await mkCust("Hold131049", "0004")).id;
    cust130472Id = (await mkCust("Hold130472", "0005")).id;
    custOptOutId = (await mkCust("OptOut", "0006", { optedOut: true, optInAt: null, optInSource: null })).id;
    custFreshId = (await mkCust("Fresh", "0007")).id;

    const recentSentAt = new Date(Date.now() - 2 * 3_600_000);
    // Marketing SENT from Number A2 (selected sender in tests)
    await db.message.create({
      data: {
        customerId: custSameId,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: numA2Id,
        status: "SENT",
        sentAt: recentSentAt,
        waMessageId: `wamid_same_${TAG}`,
      },
    });
    // Marketing DELIVERED from Number A1 (another sender)
    await db.message.create({
      data: {
        customerId: custOtherId,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: numA1Id,
        status: "DELIVERED",
        sentAt: recentSentAt,
        waMessageId: `wamid_other_${TAG}`,
      },
    });
    // Legacy marketing message with senderId = null
    await db.message.create({
      data: {
        customerId: custNullId,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: null,
        status: "READ",
        sentAt: recentSentAt,
        waMessageId: `wamid_null_${TAG}`,
      },
    });
    // Failed provider attempt on custFreshId must NOT create cooldown
    await db.message.create({
      data: {
        customerId: custFreshId,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: numA2Id,
        status: "FAILED",
        errorCode: 131026,
        failedAt: recentSentAt,
        waMessageId: `wamid_fail_${TAG}`,
      },
    });
    // Meta 131049 from Number A1 (must remain global even on Number A2!)
    await db.message.create({
      data: {
        customerId: cust131049Id,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: numA1Id,
        status: "FAILED",
        errorCode: 131049,
        failedAt: recentSentAt,
        waMessageId: `wamid_131049_${TAG}`,
      },
    });
    // Meta 130472 from Number A1 (must remain global even on Number A2!)
    await db.message.create({
      data: {
        customerId: cust130472Id,
        templateId: tplAId,
        templateName: tplA.name,
        senderId: numA1Id,
        status: "FAILED",
        errorCode: 130472,
        failedAt: recentSentAt,
        waMessageId: `wamid_130472_${TAG}`,
      },
    });
  });

  after(async () => {
    await db.message.deleteMany({ where: { customer: { clientId: { in: [clientAId, clientBId] } } } }).catch(() => {});
    await db.campaignRun.deleteMany({ where: { campaign: { clientId: { in: [clientAId, clientBId] } } } }).catch(() => {});
    await db.campaign.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.template.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: [clientAId, clientBId] } } }).catch(() => {});
  });

  test("1. Pure helpers normalize scope, fail safely without senderId, and classify disjoint buckets", () => {
    assert.equal(normalizeMarketingGapScope(null), "PORTFOLIO");
    assert.equal(normalizeMarketingGapScope("INVALID"), "PORTFOLIO");
    assert.equal(normalizeMarketingGapScope("PER_NUMBER"), "PER_NUMBER");

    const fallback = buildMarketingGapPolicy({ scope: "PER_NUMBER", effectiveSenderId: null, gapHours: 72 });
    assert.equal(fallback.mode, "PORTFOLIO");

    assert.equal(classifyGapSource([numA1Id, numA2Id], numA2Id), "this_number");
    assert.equal(classifyGapSource([numA1Id, null], numA2Id), "unattributed");
    assert.equal(classifyGapSource([numA1Id], numA2Id), "other_number");
    assert.equal(classifyGapSource([], numA2Id), null);
  });

  test("2. resolveEffectiveSender resolves default, validates owned sender, and rejects cross-tenant sender without fallback", async () => {
    const def = await resolveEffectiveSender(clientAId, null);
    assert.equal(def.status, "resolved");
    if (def.status === "resolved") assert.equal(def.number.id, numA1Id);

    const owned = await resolveEffectiveSender(clientAId, numA2Id);
    assert.equal(owned.status, "resolved");
    if (owned.status === "resolved") assert.equal(owned.number.id, numA2Id);

    const foreign = await resolveEffectiveSender(clientAId, numB1Id);
    assert.equal(foreign.status, "invalid_sender");

    const missing = await resolveEffectiveSender(clientAId, "nonexistent_sender_id");
    assert.equal(missing.status, "invalid_sender");
  });

  test("3. PORTFOLIO mode blocks all recent marketing senders; PER_NUMBER frees only other known sender while keeping null + 131049 + 130472 blocked", async () => {
    const allIds = [custSameId, custOtherId, custNullId, cust131049Id, cust130472Id, custOptOutId, custFreshId];
    const portfolioMap = await recentlyMarketed(allIds, 72, buildMarketingGapPolicy({ scope: "PORTFOLIO", effectiveSenderId: numA2Id, gapHours: 72 }));
    assert.equal(portfolioMap.has(custSameId), true);
    assert.equal(portfolioMap.has(custOtherId), true);
    assert.equal(portfolioMap.has(custNullId), true);
    assert.equal(portfolioMap.has(custFreshId), false);

    const perNumPolicy = buildMarketingGapPolicy({ scope: "PER_NUMBER", effectiveSenderId: numA2Id, gapHours: 72 });
    const perNumMap = await recentlyMarketed(allIds, 72, perNumPolicy);
    assert.equal(perNumMap.has(custSameId), true, "Same sender must remain blocked");
    assert.equal(perNumMap.has(custNullId), true, "Legacy senderId=null must remain conservatively blocked");
    assert.equal(perNumMap.has(custOtherId), false, "Other known sender is eligible under PER_NUMBER internal gap");
    assert.equal(perNumMap.has(custFreshId), false, "Failed provider send must not create cooldown");

    // offerSkipWhere must still exclude 131049 & 130472 globally under PER_NUMBER
    const skippedCustomers = await db.customer.findMany({
      where: { AND: [{ clientId: clientAId, id: { in: allIds } }, offerSkipWhere(72, new Date(), perNumPolicy)] },
      select: { id: true },
    });
    const skippedSet = new Set(skippedCustomers.map((x) => x.id));
    assert.equal(skippedSet.has(custSameId), true);
    assert.equal(skippedSet.has(custNullId), true);
    assert.equal(skippedSet.has(cust131049Id), true, "Meta 131049 must remain globally held back");
    assert.equal(skippedSet.has(cust130472Id), true, "Meta 130472 must remain globally held back");
    assert.equal(skippedSet.has(custOtherId), false, "Other known sender without holdback must not be skipped under PER_NUMBER");
    assert.equal(skippedSet.has(custFreshId), false);
  });

  test("4. partitionAudienceDetailed computes disjoint buckets, preserves global Meta holdbacks, and rejects foreign senderId", async () => {
    await db.client.update({ where: { id: clientAId }, data: { marketingGapScope: "PORTFOLIO" } });
    const pPort = await partitionAudienceDetailed(clientAId, TAG, { templateId: tplAId, senderId: numA2Id });
    assert.equal(pPort.ok, true);
    assert.equal(pPort.marketingGap.scope, "PORTFOLIO");
    assert.equal(pPort.marketingGap.thisNumberCount, 1);
    assert.equal(pPort.marketingGap.otherNumberCount, 1);
    assert.equal(pPort.marketingGap.unattributedCount, 1);
    assert.equal(pPort.marketingGap.count, 3);
    assert.equal(pPort.metaHoldback.count, 2);
    assert.equal(pPort.eligibleNow, 1); // custFreshId only
    assert.equal(pPort.total, pPort.eligibleNow + pPort.marketingGap.count + pPort.metaHoldback.count + pPort.excluded.total);

    await db.client.update({ where: { id: clientAId }, data: { marketingGapScope: "PER_NUMBER" } });
    const pPer = await partitionAudienceDetailed(clientAId, TAG, { templateId: tplAId, senderId: numA2Id });
    assert.equal(pPer.ok, true);
    assert.equal(pPer.marketingGap.scope, "PER_NUMBER");
    assert.equal(pPer.marketingGap.thisNumberCount, 1);
    assert.equal(pPer.marketingGap.otherNumberCount, 1);
    assert.equal(pPer.marketingGap.unattributedCount, 1);
    assert.equal(pPer.marketingGap.count, 2, "Only this number + legacy null block under PER_NUMBER");
    assert.equal(pPer.metaHoldback.count, 2, "131049 and 130472 stay global under PER_NUMBER");
    assert.equal(pPer.eligibleNow, 2, "custFreshId + custOtherId eligible under internal PER_NUMBER gap");
    assert.equal(pPer.total, pPer.eligibleNow + pPer.marketingGap.count + pPer.metaHoldback.count + pPer.excluded.total);

    const pBad = await partitionAudienceDetailed(clientAId, TAG, { templateId: tplAId, senderId: numB1Id });
    assert.equal(pBad.ok, false);
    assert.ok(pBad.senderResolutionError);

    // Non-marketing utility template ignores marketing gap & holdbacks
    const pUtil = await partitionAudienceDetailed(clientAId, TAG, { templateId: tplUtilAId, senderId: numA2Id });
    assert.equal(pUtil.ok, true);
    assert.equal(pUtil.marketingGap.count, 0);
    assert.equal(pUtil.metaHoldback.count, 0);
  });

  test("5. CampaignRun snapshots immutable sender/policy, rejects foreign sender, and split-child lineage blocks ONCE resend", async () => {
    await db.client.update({ where: { id: clientAId }, data: { marketingGapScope: "PER_NUMBER" } });

    // Cross-tenant sender must throw CampaignSenderQualityError
    const badCamp = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: `Bad Foreign Sender ${TAG}`,
        templateId: tplAId,
        senderId: numB1Id,
        audienceTag: TAG,
        scheduleType: "ONCE",
      },
      include: { template: true },
    });
    await assert.rejects(() => startRun(badCamp, new Date()), CampaignSenderQualityError);

    const pre = await validateCampaignPreflight(badCamp.id);
    assert.equal(pre.ok, false);
    assert.ok(pre.blockingIssues.some((b) => /another workspace/i.test(b)));

    // Parent ONCE campaign starts on A1 -> freezes effectiveSenderId=A1 & PER_NUMBER snapshot
    const parentCamp = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: `Parent ONCE ${TAG}`,
        templateId: tplAId,
        senderId: numA1Id,
        audienceTag: "cohort:frozen",
        includeIds: [custFreshId],
        scheduleType: "ONCE",
      },
      include: { template: true },
    });
    const run = await startRun(parentCamp, new Date());
    assert.equal(run.effectiveSenderId, numA1Id);
    assert.equal(run.marketingGapScopeSnapshot, "PER_NUMBER");
    assert.equal(run.marketingGapHoursSnapshot, 72);

    // Mutate campaign sender to A2 and client scope to PORTFOLIO mid-run; existing run snapshot stays frozen!
    await db.campaign.update({ where: { id: parentCamp.id }, data: { senderId: numA2Id } });
    await db.client.update({ where: { id: clientAId }, data: { marketingGapScope: "PORTFOLIO", marketingGapHours: 168 } });
    const reloadedRun = await db.campaignRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(reloadedRun.effectiveSenderId, numA1Id);
    assert.equal(reloadedRun.marketingGapScopeSnapshot, "PER_NUMBER");
    assert.equal(reloadedRun.marketingGapHoursSnapshot, 72);

    // Mark parent message SENT on custFreshId; child draft with originCampaignId=parentCamp.id must skip custFreshId!
    await db.message.updateMany({
      where: { runId: run.id, customerId: custFreshId },
      data: { status: "SENT", sentAt: new Date(), senderId: numA1Id, waMessageId: `wamid_parent_${TAG}` },
    });
    const childCamp = await db.campaign.create({
      data: {
        clientId: clientAId,
        originCampaignId: parentCamp.id,
        name: `Child Split ONCE ${TAG}`,
        templateId: tplAId,
        senderId: numA2Id,
        audienceTag: "cohort:frozen",
        includeIds: [custFreshId],
        scheduleType: "ONCE",
      },
      include: { template: true },
    });
    const childRun = await startRun(childCamp, new Date(Date.now() + 60_000));
    assert.equal(childRun.total, 0, "ONCE child sharing originCampaignId must not resend customer already reached by parent");

    // Verify alreadyReachedWhere matches family directly too
    const already = await db.customer.findMany({
      where: { AND: [{ id: custFreshId }, alreadyReachedWhere(childCamp.id, new Date(), childCamp.originCampaignId)] },
      select: { id: true },
    });
    assert.equal(already.length, 1);

    // Calling processRun on a run whose pinned sender was deleted/foreign pauses safely without silent fallback
    await db.campaignRun.update({ where: { id: run.id }, data: { effectiveSenderId: numB1Id, nextBatchAt: new Date(Date.now() - 1000) } });
    const res = await processRun(run.id, new Date(), Date.now() + 10_000);
    assert.equal(res.sent, 0);
    const pausedRun = await db.campaignRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(pausedRun.status, "WAITING_CONNECTION");
  });
});
