import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { campaignAudienceWhere } from "../../src/lib/audiences";
import { campaignResults, revenueReport, weeklyReport } from "../../src/lib/business-reports";
import { partitionAudienceDetailed } from "../../src/lib/campaign-preflight";
import { getChatThreadByPick, listQualifyingChatThreads } from "../../src/lib/chat-threads";
import { processRun, startRun } from "../../src/lib/dispatcher";
import { segmentSummary } from "../../src/lib/engagement-segments";
import { inboxPriority } from "../../src/lib/inbox-priority";
import { recordReply } from "../../src/lib/replies";
import { getComprehensiveReportData } from "../../src/lib/reports-data";
import { TEST_TAG } from "../../src/lib/schedule";
import { spendSummary } from "../../src/lib/spend";

describe("WhatsApp-style Archived Chats, Analytics Exclusions & Campaign Guards", () => {
  const ts = Date.now();
  const suffix = String(ts).slice(-5);

  let clientAId = "";
  let clientBId = "";
  let managerAId = "";
  let viewerAId = "";
  let managerBId = "";
  let numberAId = "";
  let templateMktId = "";
  let templateUtilId = "";

  let createSession!: (userId: string) => Promise<string>;
  let setTestSessionToken!: (token: string | null) => void;
  let archiveChatAction!: typeof import("../../src/app/(portal)/dashboard/replies/actions/archive-chat").archiveChatAction;
  let updateChatArchiveSettingsAction!: typeof import("../../src/app/(portal)/dashboard/replies/actions/archive-chat").updateChatArchiveSettingsAction;
  let unarchiveChatAction!: typeof import("../../src/app/(portal)/dashboard/replies/actions/archive-chat").unarchiveChatAction;
  let sendToCustomer!: typeof import("../../src/app/(portal)/dashboard/actions/send").sendToCustomer;
  let replyToCustomer!: typeof import("../../src/app/(portal)/dashboard/actions/send").replyToCustomer;
  let sendCampaignTest!: typeof import("../../src/app/(portal)/dashboard/actions/campaigns").sendCampaignTest;

  const realFetch = globalThis.fetch;
  let mockFailSend = false;
  let seq = 0;

  async function loginAs(userId: string) {
    const tok = await createSession(userId);
    setTestSessionToken(tok);
  }

  let phoneSeq = 100;
  async function mkCustomer(clientId: string, name: string, extraTags: string[] = []) {
    const phone = `9197${suffix}${String(++phoneSeq).padStart(4, "0")}`;
    return db.customer.create({
      data: {
        clientId,
        name,
        phone,
        tags: extraTags,
        optInAt: new Date("2026-01-01T00:00:00Z"),
        optInSource: "Store Buyer (Paper Order)",
      },
    });
  }

  before(async () => {
    const sessionMod = await import("../../src/lib/session");
    createSession = sessionMod.createSession;
    setTestSessionToken = sessionMod.setTestSessionToken;

    const archMod = await import("../../src/app/(portal)/dashboard/replies/actions/archive-chat");
    archiveChatAction = archMod.archiveChatAction;
    updateChatArchiveSettingsAction = archMod.updateChatArchiveSettingsAction;
    unarchiveChatAction = archMod.unarchiveChatAction;

    const sendMod = await import("../../src/app/(portal)/dashboard/actions/send");
    sendToCustomer = sendMod.sendToCustomer;
    replyToCustomer = sendMod.replyToCustomer;

    const campMod = await import("../../src/app/(portal)/dashboard/actions/campaigns");
    sendCampaignTest = campMod.sendCampaignTest;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/messages")) {
        if (mockFailSend) {
          return new Response(JSON.stringify({ error: { message: "Temporary failure", code: 131026 } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ messages: [{ id: `wamid.arch.${ts}.${++seq}` }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("health_status")) {
        return new Response(JSON.stringify({ id: `waba-${ts}`, health_status: { can_send_message: "AVAILABLE", entities: [] } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    await db.setting.upsert({ where: { id: 1 }, update: { provider: "META" }, create: { id: 1, provider: "META" } });

    const clientA = await db.client.create({
      data: {
        name: `Archive Tenant A ${ts}`,
        waToken: "token-a",
        billingMode: "direct",
        workspaceMode: "LIVE_ACTIVE",
        quietFrom: null,
        quietTo: null,
        marketingGapHours: 0,
      },
    });
    clientAId = clientA.id;

    const clientB = await db.client.create({
      data: {
        name: `Archive Tenant B ${ts}`,
        waToken: "token-b",
        billingMode: "direct",
        workspaceMode: "LIVE_ACTIVE",
      },
    });
    clientBId = clientB.id;

    managerAId = (
      await db.user.create({
        data: { email: `arch_mgr_a_${ts}@test.local`, name: "Mgr A", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientAId },
      })
    ).id;
    viewerAId = (
      await db.user.create({
        data: { email: `arch_view_a_${ts}@test.local`, name: "Viewer A", passwordHash: "h", role: "CLIENT", access: "VIEWER", clientId: clientAId },
      })
    ).id;
    managerBId = (
      await db.user.create({
        data: { email: `arch_mgr_b_${ts}@test.local`, name: "Mgr B", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientBId },
      })
    ).id;

    numberAId = (
      await db.whatsAppNumber.create({
        data: {
          clientId: clientAId,
          label: "Main",
          phoneNumberId: `pnid-arch-${ts}`,
          businessAccountId: `waba-arch-${ts}`,
          token: "tok-num-a",
          displayPhone: "+91 90000 00001",
          isDefault: true,
          messagingTier: "TIER_2K",
          qualityRating: "GREEN",
        },
      })
    ).id;

    templateMktId = (
      await db.template.create({
        data: {
          clientId: clientAId,
          name: `arch_offer_${ts}`,
          language: "en",
          category: "MARKETING",
          status: "APPROVED",
          body: "Hello {{1}}, special oil offer!",
          businessAccountId: `waba-arch-${ts}`,
        },
      })
    ).id;

    templateUtilId = (
      await db.template.create({
        data: {
          clientId: clientAId,
          name: `arch_util_${ts}`,
          language: "en",
          category: "UTILITY",
          status: "APPROVED",
          body: "Hello {{1}}, order update.",
          businessAccountId: `waba-arch-${ts}`,
        },
      })
    ).id;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    setTestSessionToken(null);
    await db.client.deleteMany({ where: { id: { in: [clientAId, clientBId] } } }).catch(() => {});
  });

  test("Archive, search, tag filter, RBAC, concurrency, and cross-tenant isolation", async () => {
    const custNormal = await mkCustomer(clientAId, "Real Buyer");
    const custTest = await mkCustomer(clientAId, "Internal QA Chat");
    const now = new Date();

    await db.reply.createMany({
      data: [
        { customerId: custNormal.id, senderId: numberAId, text: "Need 2L oil", kind: "text", receivedAt: now, handled: false },
        { customerId: custTest.id, senderId: numberAId, text: "qa ping message", kind: "text", receivedAt: now, handled: false },
      ],
    });

    // Viewer cannot archive
    await loginAs(viewerAId);
    const denied = await archiveChatAction({ customerId: custTest.id, label: "Test chat" });
    assert.equal(denied.ok, false);

    // Other tenant cannot archive
    await loginAs(managerBId);
    const crossTenant = await archiveChatAction({ customerId: custTest.id, label: "Test chat" });
    assert.equal(crossTenant.ok, false);
    assert.match(crossTenant.message, /not found/i);

    // Stale expectedUpdatedAt is rejected
    await loginAs(managerAId);
    const staleRes = await archiveChatAction({
      customerId: custTest.id,
      expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
      label: "Test chat",
    });
    assert.equal(staleRes.ok, false);
    assert.match(staleRes.message, /updated just now/i);

    // Default label + custom whitespace trimming
    const archOk = await archiveChatAction({
      customerId: custTest.id,
      label: "   Test   chat   ",
    });
    assert.equal(archOk.ok, true);
    assert.equal(archOk.archive?.label, "Test chat");

    // Active view excludes archived chat; Archived view includes it with count & tag chip
    const activePage = await listQualifyingChatThreads({ clientId: clientAId, view: "active" });
    assert.equal(activePage.items.some((x) => x.customerId === custTest.id), false);
    assert.equal(activePage.items.some((x) => x.customerId === custNormal.id), true);
    assert.equal(activePage.archivedCount, 1);
    assert.equal(activePage.archivedOpenCount, 1);
    assert.deepEqual(activePage.archivedLabels, [{ label: "Test chat", count: 1 }]);

    // Active search must NOT surface archived chat
    const activeSearch = await listQualifyingChatThreads({ clientId: clientAId, view: "active", q: "Internal QA" });
    assert.equal(activeSearch.items.length, 0);

    // Archived view search & tag filter find it case-insensitively
    const archivedTagFilter = await listQualifyingChatThreads({
      clientId: clientAId,
      view: "archived",
      archiveLabel: "test chat",
    });
    assert.equal(archivedTagFilter.items.length, 1);
    assert.equal(archivedTagFilter.items[0]?.customerId, custTest.id);
    assert.equal(archivedTagFilter.items[0]?.customer.chatArchive?.label, "Test chat");

    // Deep-link resolver works regardless of active/archived state
    const deep = await getChatThreadByPick(clientAId, custTest.id);
    assert.ok(deep?.customer.chatArchive);

    // Priority inbox skips archived chat even if reply.handled === false
    const prio = await inboxPriority({ customer: { clientId: clientAId } });
    assert.equal(prio.some((x) => x.customerId === custTest.id), false);
    assert.equal(prio.some((x) => x.customerId === custNormal.id), true);

    // Soft-deletion (`deletedAt`) stays strictly isolated
    await db.customer.update({ where: { id: custNormal.id }, data: { deletedAt: new Date() } });
    const archDeleted = await archiveChatAction({ customerId: custNormal.id });
    assert.equal(archDeleted.ok, false);

    // Restoring archived chat returns to Active without touching unrelated deletedAt customer
    const restored = await unarchiveChatAction({ customerId: custTest.id });
    assert.equal(restored.ok, true);
    const activeAfter = await listQualifyingChatThreads({ clientId: clientAId, view: "active" });
    assert.equal(activeAfter.items.some((x) => x.customerId === custTest.id), true);
    assert.equal(activeAfter.archivedCount, 0);

    const stillDeleted = await db.customer.findUniqueOrThrow({ where: { id: custNormal.id }, select: { deletedAt: true } });
    assert.ok(stillDeleted.deletedAt);
  });

  test("Analytics exclusion toggle hides and retroactively restores messages, replies, orders & campaign ROI", async () => {
    const clientAnl = await db.client.create({
      data: { name: `Analytics Isolation ${ts}`, waToken: "tok", billingMode: "direct", workspaceMode: "LIVE_ACTIVE" },
    });
    const mgrAnl = await db.user.create({
      data: { email: `anl_mgr_${ts}@test.local`, name: "Anl Mgr", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientAnl.id },
    });
    const tpl = await db.template.create({
      data: { clientId: clientAnl.id, name: `anl_tpl_${ts}`, language: "en", category: "MARKETING", status: "APPROVED", body: "Hi {{1}}" },
    });
    const camp = await db.campaign.create({
      data: { clientId: clientAnl.id, name: "Anl Camp", templateId: tpl.id, scheduleType: "ONCE", active: false },
    });
    const run = await db.campaignRun.create({ data: { campaignId: camp.id, status: "COMPLETED", total: 2, scheduledFor: new Date() } });

    const cReal = await mkCustomer(clientAnl.id, "Genuine Customer");
    const cTest = await mkCustomer(clientAnl.id, "Internal Test Number");
    const now = new Date();

    await db.message.createMany({
      data: [
        { customerId: cReal.id, runId: run.id, templateId: tpl.id, templateName: tpl.name, status: "READ", sentAt: now, readAt: now, billable: true, pricingCategory: "marketing" },
        { customerId: cTest.id, runId: run.id, templateId: tpl.id, templateName: tpl.name, status: "READ", sentAt: now, readAt: now, billable: true, pricingCategory: "marketing" },
      ],
    });
    await db.reply.createMany({
      data: [
        { customerId: cReal.id, text: "Real order yes", kind: "text", receivedAt: now },
        { customerId: cTest.id, text: "Test ping", kind: "text", receivedAt: now },
      ],
    });
    const ordReal = await db.order.create({
      data: { clientId: clientAnl.id, customerId: cReal.id, items: [{ name: "Oil", quantity: 1, price: 500 }], total: 500, status: "PAID", paidAt: now, paymentMethod: "upi" },
    });
    const ordTest = await db.order.create({
      data: { clientId: clientAnl.id, customerId: cTest.id, items: [{ name: "Test Oil", quantity: 1, price: 999 }], total: 999, status: "PAID", paidAt: now, paymentMethod: "upi" },
    });

    // Baseline: both included (₹1499 sales, 2 sent, 2 replies)
    const r0 = await getComprehensiveReportData(clientAnl.id);
    assert.equal(r0.overview.m.sent, 2);
    assert.equal(r0.overview.m.rep, 2);
    assert.equal(r0.overview.m.sales, 1499);
    const cr0 = await campaignResults(clientAnl.id, 30);
    assert.equal(cr0[0]?.sent, 2);
    assert.equal(cr0[0]?.revenue, 1499);
    const wr0 = await weeklyReport(clientAnl.id);
    assert.equal(wr0.cur.revenue, 1499);
    const rev0 = await revenueReport(clientAnl.id, { start: new Date(now.getTime() - 86_400_000), end: new Date(now.getTime() + 86_400_000) });
    assert.equal(rev0.paid, 1499);
    const seg0 = await segmentSummary(clientAnl.id);
    assert.equal(seg0.totals.customers, 2);

    // Archive test number with default excludeFromAnalytics = true
    await loginAs(mgrAnl.id);
    const archRes = await archiveChatAction({
      customerId: cTest.id,
      label: "Test chat",
      excludeFromAnalytics: true,
      excludeFromCampaigns: true,
      keepArchived: true,
    });
    assert.equal(archRes.ok, true);

    // Analytics must exclude cTest completely while real DB Order rows stay untouched
    const r1 = await getComprehensiveReportData(clientAnl.id);
    assert.equal(r1.overview.m.sent, 1);
    assert.equal(r1.overview.m.rep, 1);
    assert.equal(r1.overview.m.sales, 500);
    const cr1 = await campaignResults(clientAnl.id, 30);
    assert.equal(cr1[0]?.sent, 1);
    assert.equal(cr1[0]?.revenue, 500);
    const wr1 = await weeklyReport(clientAnl.id);
    assert.equal(wr1.cur.revenue, 500);
    const rev1 = await revenueReport(clientAnl.id, { start: new Date(now.getTime() - 86_400_000), end: new Date(now.getTime() + 86_400_000) });
    assert.equal(rev1.paid, 500);
    const sp1 = await spendSummary(clientAnl.id);
    assert.equal(sp1.monthOrdersCount, 1);
    assert.equal(sp1.monthOrderRevenue, 500);
    const seg1 = await segmentSummary(clientAnl.id);
    assert.equal(seg1.totals.customers, 1);

    // Actual order record in DB untouched
    assert.equal((await db.order.findMany({ where: { clientId: clientAnl.id } })).map((o) => o.id).sort().length, 2);
    assert.ok(await db.order.findUnique({ where: { id: ordTest.id } }));
    assert.ok(await db.order.findUnique({ where: { id: ordReal.id } }));

    // Toggle excludeFromAnalytics OFF while staying archived -> historical stats reappear
    const updRes = await updateChatArchiveSettingsAction({
      customerId: cTest.id,
      label: "Test chat",
      excludeFromAnalytics: false,
      excludeFromCampaigns: true,
      keepArchived: true,
    });
    assert.equal(updRes.ok, true);

    const r2 = await getComprehensiveReportData(clientAnl.id);
    assert.equal(r2.overview.m.sent, 2);
    assert.equal(r2.overview.m.sales, 1499);
    const seg2 = await segmentSummary(clientAnl.id);
    assert.equal(seg2.totals.customers, 2);

    // Chats list still keeps cTest in Archived (because chatArchiveKeepArchived = true)
    const chatsActive = await listQualifyingChatThreads({ clientId: clientAnl.id, view: "active" });
    assert.equal(chatsActive.totalAll, 1);
    const chatsArch = await listQualifyingChatThreads({ clientId: clientAnl.id, view: "archived" });
    assert.equal(chatsArch.totalAll, 1);

    await db.client.delete({ where: { id: clientAnl.id } }).catch(() => {});
  });

  test("Keep Archived rules across inbound replies, duplicate webhooks, failed sends, manual sends, and TEST_PREVIEW", async () => {
    await loginAs(managerAId);
    const keepOnCust = await mkCustomer(clientAId, "KeepOn Test");
    const keepOffCust = await mkCustomer(clientAId, "KeepOff Test", [TEST_TAG]);

    // Seed an inbound message in last 24h so both can take free replies too
    const wa1 = `wamid.in1.${ts}`;
    const wa2 = `wamid.in2.${ts}`;
    await recordReply({ phone: keepOnCust.phone, text: "Hello", kind: "text", waMessageId: wa1, phoneNumberId: `pnid-arch-${ts}` });
    await recordReply({ phone: keepOffCust.phone, text: "Hello", kind: "text", waMessageId: wa2, phoneNumberId: `pnid-arch-${ts}` });

    // 1. Archive both: KeepOn = true, KeepOff = false
    assert.equal((await archiveChatAction({ customerId: keepOnCust.id, label: "VIP Archive", keepArchived: true })).ok, true);
    assert.equal((await archiveChatAction({ customerId: keepOffCust.id, label: "Temp Archive", keepArchived: false })).ok, true);

    // Manual reply to KeepOn must succeed AND remain archived
    mockFailSend = false;
    const repKeepOn = await replyToCustomer(keepOnCust.id, "Manual msg inside archive");
    assert.equal(repKeepOn.ok, true);
    const cOn1 = await db.customer.findUniqueOrThrow({ where: { id: keepOnCust.id } });
    assert.ok(cOn1.chatArchivedAt, "KeepOn stays archived after manual outbound");

    // Inbound reply to KeepOn keeps it archived
    await recordReply({ phone: keepOnCust.phone, text: "Reply back", kind: "text", waMessageId: `wamid.in3.${ts}`, phoneNumberId: `pnid-arch-${ts}` });
    const cOn2 = await db.customer.findUniqueOrThrow({ where: { id: keepOnCust.id } });
    assert.ok(cOn2.chatArchivedAt, "KeepOn stays archived after inbound reply");

    // Test campaign for sendCampaignTest
    const testCamp = await db.campaign.create({
      data: { clientId: clientAId, name: "Preview Camp", templateId: templateUtilId, senderId: numberAId, scheduleType: "ONCE", active: false },
    });

    // TEST_PREVIEW via sendCampaignTest sends to keepOffCust ("test" tag) WITHOUT auto-unarchiving
    const testPreviewRes = await sendCampaignTest(testCamp.id);
    assert.equal(testPreviewRes.ok, true);
    const cOffAfterPreview = await db.customer.findUniqueOrThrow({ where: { id: keepOffCust.id } });
    assert.ok(cOffAfterPreview.chatArchivedAt, "sendCampaignTest must never auto-unarchive test contact");

    // Failed manual outbound reply on KeepOff does NOT auto-unarchive
    mockFailSend = true;
    const failedRep = await replyToCustomer(keepOffCust.id, "Will fail at Meta");
    assert.equal(failedRep.ok, false);
    const cOffAfterFail = await db.customer.findUniqueOrThrow({ where: { id: keepOffCust.id } });
    assert.ok(cOffAfterFail.chatArchivedAt, "Failed send must keep chat archived");

    // Successful manual outbound reply on KeepOff DOES auto-unarchive and reset defaults
    mockFailSend = false;
    const okRep = await replyToCustomer(keepOffCust.id, "Will succeed at Meta");
    assert.equal(okRep.ok, true);
    const cOffRestored = await db.customer.findUniqueOrThrow({ where: { id: keepOffCust.id } });
    assert.equal(cOffRestored.chatArchivedAt, null, "Accepted outbound restores KeepOff chat to Active");
    assert.equal(cOffRestored.chatArchiveLabel, null);
    assert.equal(cOffRestored.chatArchiveExcludeAnalytics, true);
    assert.equal(cOffRestored.chatArchiveExcludeCampaigns, true);

    // Re-archive KeepOff with keepArchived=false -> verify genuine new inbound reply restores it
    assert.equal((await archiveChatAction({ customerId: keepOffCust.id, keepArchived: false })).ok, true);
    const dupWamid = `wamid.dup.${ts}`;
    await recordReply({ phone: keepOffCust.phone, text: "Customer woke up", kind: "text", waMessageId: dupWamid, phoneNumberId: `pnid-arch-${ts}` });
    const cOffInbound = await db.customer.findUniqueOrThrow({ where: { id: keepOffCust.id } });
    assert.equal(cOffInbound.chatArchivedAt, null, "New inbound reply auto-restores KeepOff chat");

    // Duplicate webhook replay after re-archiving with keepArchived=false does NOT falsely unarchive
    assert.equal((await archiveChatAction({ customerId: keepOffCust.id, keepArchived: false })).ok, true);
    await recordReply({ phone: keepOffCust.phone, text: "Customer woke up", kind: "text", waMessageId: dupWamid, phoneNumberId: `pnid-arch-${ts}` });
    const cOffDup = await db.customer.findUniqueOrThrow({ where: { id: keepOffCust.id } });
    assert.ok(cOffDup.chatArchivedAt, "Duplicate webhook P2002 must not unarchive");
  });

  test("Campaign exclusions & dispatcher FOR UPDATE race check enforce excludeFromCampaigns", async () => {
    const clientCamp = await db.client.create({
      data: { name: `CampExcl ${ts}`, waToken: "tok", billingMode: "direct", workspaceMode: "LIVE_ACTIVE", marketingGapHours: 0, quietFrom: null, quietTo: null },
    });
    const mgr = await db.user.create({
      data: { email: `camp_excl_mgr_${ts}@test.local`, name: "Mgr", passwordHash: "h", role: "CLIENT", access: "MANAGER", clientId: clientCamp.id },
    });
    const num = await db.whatsAppNumber.create({
      data: {
        clientId: clientCamp.id,
        label: "Main",
        phoneNumberId: `pnid-camp-${ts}`,
        businessAccountId: `waba-camp-${ts}`,
        token: "tok",
        isDefault: true,
        messagingTier: "TIER_2K",
        qualityRating: "GREEN",
      },
    });
    const tpl = await db.template.create({
      data: { clientId: clientCamp.id, name: `camp_excl_tpl_${ts}`, language: "en", category: "MARKETING", status: "APPROVED", body: "Offer for {{1}}", businessAccountId: num.businessAccountId },
    });

    const cKeepIn = await mkCustomer(clientCamp.id, "Active Customer");
    const cArchOut = await mkCustomer(clientCamp.id, "Archived Campaign Out");
    const cArchQueuedRace = await mkCustomer(clientCamp.id, "Archived After Queue Race");

    await loginAs(mgr.id);
    assert.equal((await archiveChatAction({ customerId: cArchOut.id, excludeFromCampaigns: true })).ok, true);

    // 1. Audience & preflight exclude cArchOut, include cKeepIn & cArchQueuedRace
    const where = await campaignAudienceWhere(clientCamp.id, null, {}, { requirePositiveConsent: true });
    const matched = await db.customer.findMany({ where, select: { id: true } });
    const ids = new Set(matched.map((x) => x.id));
    assert.equal(ids.has(cKeepIn.id), true);
    assert.equal(ids.has(cArchQueuedRace.id), true);
    assert.equal(ids.has(cArchOut.id), false);

    const preflight = await partitionAudienceDetailed(clientCamp.id, null, { templateId: tpl.id });
    assert.equal(preflight.eligibleNow, 2);

    // 2. Start run (queues cKeepIn & cArchQueuedRace), then archive cArchQueuedRace BEFORE processRun claims it
    const campaign = await db.campaign.create({
      data: {
        clientId: clientCamp.id,
        name: "Race Safe Camp",
        templateId: tpl.id,
        senderId: num.id,
        scheduleType: "ONCE",
        batchSize: 50,
        intervalMinutes: 1,
        active: true,
      },
      include: { template: { select: { name: true, category: true, headerType: true, headerMediaUrl: true } } },
    });

    const run = await startRun(campaign, new Date());
    assert.equal(run.total, 2);

    // Race: archive cArchQueuedRace after queueing, before dispatcher claims
    assert.equal((await archiveChatAction({ customerId: cArchQueuedRace.id, excludeFromCampaigns: true })).ok, true);

    mockFailSend = false;
    const res = await processRun(run.id, new Date(), Date.now() + 20_000);
    assert.equal(res.sent, 1);

    const msgs = await db.message.findMany({ where: { runId: run.id } });
    const mKeep = msgs.find((m) => m.customerId === cKeepIn.id);
    const mRace = msgs.find((m) => m.customerId === cArchQueuedRace.id);
    assert.equal(mKeep?.status, "SENT");
    assert.equal(mRace?.status, "SKIPPED");
    assert.match(mRace?.error ?? "", /archived/i);

    // Zero delivery attempts should be created for skipped race customer
    const attemptsRace = await db.messageDeliveryAttempt.count({ where: { messageId: mRace!.id } });
    assert.equal(attemptsRace, 0);

    // Toggle excludeFromCampaigns OFF + keepArchived OFF -> eligible again and auto-unarchives when sent
    assert.equal(
      (await updateChatArchiveSettingsAction({
        customerId: cArchQueuedRace.id,
        excludeFromCampaigns: false,
        keepArchived: false,
      })).ok,
      true,
    );
    const campaign2 = await db.campaign.create({
      data: {
        clientId: clientCamp.id,
        name: "Eligible Archive Camp",
        templateId: tpl.id,
        senderId: num.id,
        audienceTag: null,
        includeIds: [cArchQueuedRace.id],
        scheduleType: "ONCE",
        batchSize: 50,
        intervalMinutes: 1,
        active: true,
      },
      include: { template: { select: { name: true, category: true, headerType: true, headerMediaUrl: true } } },
    });
    const where2 = await campaignAudienceWhere(clientCamp.id, null, { includeIds: [cArchQueuedRace.id], isCohortFrozen: true }, { requirePositiveConsent: true });
    const frozenMatched = await db.customer.findMany({ where: where2, select: { id: true } });
    assert.deepEqual(frozenMatched.map((x) => x.id), [cArchQueuedRace.id]);

    const run2 = await startRun(campaign2, new Date());
    await processRun(run2.id, new Date(), Date.now() + 20_000);
    const afterCampSend = await db.customer.findUniqueOrThrow({ where: { id: cArchQueuedRace.id } });
    assert.equal(afterCampSend.chatArchivedAt, null, "Eligible campaign send with keepArchived=false restores chat cleanly");

    // Ensure non-test sendToCustomer stays allowed when archived+keepArchived=true without throwing
    const keepDirect = await mkCustomer(clientCamp.id, "Direct Archived");
    assert.equal((await archiveChatAction({ customerId: keepDirect.id, keepArchived: true })).ok, true);
    const directRes = await sendToCustomer(keepDirect.id, tpl.id, num.id, true);
    assert.equal(directRes.ok, true);
    assert.ok((await db.customer.findUniqueOrThrow({ where: { id: keepDirect.id } })).chatArchivedAt);

    await db.client.delete({ where: { id: clientCamp.id } }).catch(() => {});
  });
});
