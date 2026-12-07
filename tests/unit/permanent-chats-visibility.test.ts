import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import {
  clampChatThreadsLimit,
  getChatThreadByPick,
  listQualifyingChatThreads,
  parseChatThreadCursor,
} from "../../src/lib/chat-threads";

const DAY = 86_400_000;
const daysOld = (d: number) => new Date(Date.now() - d * DAY);

describe("Part A: Permanent historical chats visibility & keyset pagination", () => {
  let clientAId = "";
  let clientBId = "";
  let tplAId = "";
  let stephanId = "";
  let old180Id = "";
  let queuedOnlyId = "";
  let skippedOnlyId = "";
  let archivedId = "";
  let clientBCustId = "";
  const customerIdsA: string[] = [];

  before(async () => {
    const uniq = String(Date.now()).slice(-6);
    const [clientA, clientB] = await Promise.all([
      db.client.create({ data: { name: `ChatHist A ${uniq}` } }),
      db.client.create({ data: { name: `ChatHist B ${uniq}` } }),
    ]);
    clientAId = clientA.id;
    clientBId = clientB.id;

    const tplA = await db.template.create({
      data: {
        clientId: clientAId,
        name: `hist_offer_${uniq}`,
        language: "en",
        category: "MARKETING",
        body: "Special offer!",
        status: "APPROVED",
      },
    });
    tplAId = tplA.id;

    const camp = await db.campaign.create({
      data: { clientId: clientAId, name: `HistCamp ${uniq}`, templateId: tplAId, scheduleType: "ONCE", active: false },
    });
    const run = await db.campaignRun.create({
      data: { campaignId: camp.id, scheduledFor: daysOld(15), status: "COMPLETED", total: 95, completedAt: daysOld(15) },
    });

    // 1. Heavy multi-reply customer (120 replies for 1 customer must collapse to 1 thread)
    const stephan = await db.customer.create({
      data: { clientId: clientAId, name: `Stephan Burst ${uniq}`, phone: `91981${uniq}01` },
    });
    stephanId = stephan.id;
    customerIdsA.push(stephan.id);
    await db.reply.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        customerId: stephan.id,
        text: `Reply ${i}`,
        kind: "text",
        handled: i < 118,
        receivedAt: new Date(Date.now() - (i + 1) * 1000),
      })),
    });

    // 2. Old 180-day outbound-only customer + 85 distinct outbound-only customers (> 75 page limit)
    const old180 = await db.customer.create({
      data: { clientId: clientAId, name: `Old180 Customer ${uniq}`, phone: `91982${uniq}02` },
    });
    old180Id = old180.id;
    customerIdsA.push(old180.id);
    await db.message.create({
      data: {
        runId: run.id,
        customerId: old180.id,
        templateId: tplAId,
        templateName: tplA.name,
        status: "READ",
        sentAt: daysOld(180),
        readAt: daysOld(179),
        createdAt: daysOld(180),
        body: "180-day old campaign",
      },
    });

    for (let i = 0; i < 85; i++) {
      const cust = await db.customer.create({
        data: { clientId: clientAId, name: `Outbound Cust ${String(i).padStart(3, "0")} ${uniq}`, phone: `91983${uniq}${String(i).padStart(2, "0")}` },
      });
      customerIdsA.push(cust.id);
      await db.message.create({
        data: {
          runId: run.id,
          customerId: cust.id,
          templateId: tplAId,
          templateName: tplA.name,
          status: i % 3 === 0 ? "READ" : "DELIVERED",
          sentAt: new Date(daysOld(15).getTime() - i * 60_000),
          deliveredAt: new Date(daysOld(15).getTime() - i * 60_000 + 5000),
          ...(i % 3 === 0 ? { readAt: new Date(daysOld(15).getTime() - i * 60_000 + 10_000) } : {}),
          createdAt: new Date(daysOld(15).getTime() - i * 60_000),
          body: "Historical offer",
        },
      });
    }

    // 3. Archived customer with outbound message must stay visible
    const archived = await db.customer.create({
      data: { clientId: clientAId, name: `Archived Contact ${uniq}`, phone: `91984${uniq}03`, deletedAt: daysOld(10) },
    });
    archivedId = archived.id;
    customerIdsA.push(archived.id);
    await db.message.create({
      data: {
        runId: run.id,
        customerId: archived.id,
        templateId: tplAId,
        templateName: tplA.name,
        status: "DELIVERED",
        sentAt: daysOld(20),
        deliveredAt: daysOld(20),
        createdAt: daysOld(20),
        body: "Before archive",
      },
    });

    // 4. QUEUED-only & SKIPPED-only customers must NOT appear as active chat threads
    const qCust = await db.customer.create({
      data: { clientId: clientAId, name: `Queued Only ${uniq}`, phone: `91985${uniq}04` },
    });
    queuedOnlyId = qCust.id;
    await db.message.create({
      data: { runId: run.id, customerId: qCust.id, templateId: tplAId, templateName: tplA.name, status: "QUEUED" },
    });

    const sCust = await db.customer.create({
      data: { clientId: clientAId, name: `Skipped Only ${uniq}`, phone: `91986${uniq}05` },
    });
    skippedOnlyId = sCust.id;
    await db.message.create({
      data: { runId: run.id, customerId: sCust.id, templateId: tplAId, templateName: tplA.name, status: "SKIPPED", error: "Gap rule" },
    });

    // 5. Client B tenant isolation check
    const custB = await db.customer.create({
      data: { clientId: clientBId, name: `Tenant B Secret ${uniq}`, phone: `91987${uniq}06` },
    });
    clientBCustId = custB.id;
    await db.reply.create({ data: { customerId: custB.id, text: "Secret reply B", kind: "text" } });
  });

  after(async () => {
    await db.reply.deleteMany({ where: { customerId: { in: [...customerIdsA, queuedOnlyId, skippedOnlyId, clientBCustId] } } });
    await db.message.deleteMany({ where: { customerId: { in: [...customerIdsA, queuedOnlyId, skippedOnlyId, clientBCustId] } } });
    await db.campaign.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } });
    await db.template.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } });
    await db.customer.deleteMany({ where: { clientId: { in: [clientAId, clientBId] } } });
    await db.client.deleteMany({ where: { id: { in: [clientAId, clientBId] } } });
  });

  test("cursor & limit validation helpers reject invalid inputs safely", () => {
    assert.equal(clampChatThreadsLimit(undefined), 75);
    assert.equal(clampChatThreadsLimit(500), 100);
    assert.equal(clampChatThreadsLimit(0), 1);
    assert.equal(parseChatThreadCursor("not-a-date", "c1"), null);
    assert.equal(parseChatThreadCursor("2026-11-09T10:00:00Z", ""), null);
    assert.deepEqual(parseChatThreadCursor("2026-11-09T10:00:00.123456Z", "c1"), {
      lastActivityAt: "2026-11-09T10:00:00.123456Z",
      customerId: "c1",
    });
  });

  test("distinct customer deduplication + permanent history + complete keyset pagination (> 75)", async () => {
    const page1 = await listQualifyingChatThreads({ clientId: clientAId, limit: 75 });
    assert.equal(page1.totalAll, 88, "1 burst + 85 outbound + 1 old180 + 1 archived = 88 unique threads (QUEUED/SKIPPED excluded)");
    assert.equal(page1.totalFiltered, 88);
    assert.equal(page1.openCount, 1, "Only Stephan has unhandled replies");
    assert.equal(page1.items.length, 75, "Page 1 capped cleanly at 75");
    assert.ok(page1.nextCursor !== null, "Cursor emitted when remaining threads exist");

    // Stephan burst collapses to 1 row at top with exact openCount = 2
    assert.equal(page1.items[0].customerId, stephanId);
    assert.equal(page1.items[0].openCount, 2);

    const page2 = await listQualifyingChatThreads({ clientId: clientAId, cursor: page1.nextCursor, limit: 75 });
    assert.equal(page2.items.length, 13, "Remaining 88 - 75 = 13 unique threads on page 2");
    assert.equal(page2.nextCursor, null);

    const seenIds = [...page1.items, ...page2.items].map((i) => i.customerId);
    assert.equal(new Set(seenIds).size, 88, "Zero duplicate or missed customers across pages");
    assert.ok(seenIds.includes(old180Id), "180-day old outbound customer permanently included");
    assert.ok(seenIds.includes(archivedId), "Archived contact with history preserved");
    assert.ok(!seenIds.includes(queuedOnlyId), "QUEUED-only excluded");
    assert.ok(!seenIds.includes(skippedOnlyId), "SKIPPED-only excluded");
    assert.ok(!seenIds.includes(clientBCustId), "Tenant B strictly excluded");
  });

  test("engagement group counts reflect ALL qualifying threads, and segment + search run BEFORE pagination", async () => {
    const page = await listQualifyingChatThreads({ clientId: clientAId, limit: 75 });
    assert.ok(page.groups !== null);
    const sumGroups = page.groups.reduce((s, g) => s + g.count, 0);
    assert.equal(sumGroups, 88, "Group counts across Engaged/Seen/Reached/Dormant cover all 88 unique customers, not just 75");

    const seenOnly = await listQualifyingChatThreads({ clientId: clientAId, group: "seen", limit: 75 });
    assert.ok(seenOnly.items.some((i) => i.customerId === old180Id), "180-day READ customer reachable in Seen page");
    assert.equal(seenOnly.totalAll, 88, "All pill stays total across all groups");

    const searchOld = await listQualifyingChatThreads({ clientId: clientAId, q: "Old180", limit: 75 });
    assert.equal(searchOld.items.length, 1);
    assert.equal(searchOld.items[0].customerId, old180Id);
    assert.equal(searchOld.totalFiltered, 1);
  });

  test("deep-link lookup works beyond page 1 within tenant and denies cross-tenant picks", async () => {
    const ownPick = await getChatThreadByPick(clientAId, old180Id);
    assert.ok(ownPick !== null && ownPick.customerId === old180Id);
    const crossTenantPick = await getChatThreadByPick(clientAId, clientBCustId);
    assert.equal(crossTenantPick, null, "Client A must never resolve Client B customer");
  });
});
