import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { displayCustomerTags, matchesExtraFilters } from "../../src/lib/customer-tags";
import { customersData } from "../../src/lib/customers-data";
import { customerFilters, customerWhere } from "../../src/lib/customer-query";
import { readFilters } from "../../src/lib/filters";
import { filterOptions, scopedCustomerIds } from "../../src/lib/filter-scope";
import { audienceWhere, describeFilter } from "../../src/lib/audiences";
import { chatNumberCounts, getChatThreadByPick, listQualifyingChatThreads } from "../../src/lib/chat-threads";
import { replyContext } from "../../src/lib/payments";
import { createCatalogProductItem, deleteCatalogProductItem, getCatalogWithProducts, updateCatalogProductItem } from "../../src/lib/catalog";

describe("Dynamic Excel filters, multi-number Chats filter & multi-number Catalogue sync", () => {
  const uniq = `${Date.now()}`.slice(-6);
  let clientId = "";
  let clientOtherId = "";
  let mainNumId = "";
  let secNumId = "";
  let otherNumId = "";

  const custIds: string[] = [];

  before(async () => {
    const [client, clientOther] = await Promise.all([
      db.client.create({
        data: {
          name: `MultiStore ${uniq}`,
          waToken: "test-token",
          customFields: [
            { key: "doctor", label: "Doctor", scopes: ["customer"], type: "text" },
            { key: "batch_col", label: "Batch Column", scopes: ["customer"], type: "text" },
          ],
        },
      }),
      db.client.create({
        data: { name: `OtherTenant ${uniq}`, waToken: "other-token" },
      }),
    ]);
    clientId = client.id;
    clientOtherId = clientOther.id;

    const [mainNum, secNum, otherNum] = await Promise.all([
      db.whatsAppNumber.create({
        data: {
          clientId,
          label: "Main",
          phoneNumberId: `pn_main_${uniq}`,
          businessAccountId: `waba1_${uniq}`,
          displayPhone: "+91 90000 00001",
          isDefault: true,
        },
      }),
      db.whatsAppNumber.create({
        data: {
          clientId,
          label: "Secondary",
          phoneNumberId: `pn_sec_${uniq}`,
          businessAccountId: `waba2_${uniq}`,
          displayPhone: "+91 90000 00002",
          isDefault: false,
        },
      }),
      db.whatsAppNumber.create({
        data: {
          clientId: clientOtherId,
          label: "Other",
          phoneNumberId: `pn_other_${uniq}`,
          businessAccountId: `waba3_${uniq}`,
          displayPhone: "+91 90000 00003",
          isDefault: true,
        },
      }),
    ]);
    mainNumId = mainNum.id;
    secNumId = secNum.id;
    otherNumId = otherNum.id;

    // Seed 38 "Group 4" Excel customers + 2 "Group 2" customers
    const batchData = Array.from({ length: 38 }, (_, i) => ({
      clientId,
      name: `Group4 User ${i + 1}`,
      phone: `9197${uniq}${String(i + 1).padStart(2, "0")}`,
      location: i < 20 ? "Madurai" : "Chennai",
      tags: ["Group 4", "product:Sample Diaper"],
      extra: {
        doctor: i < 15 ? "Dr. Arul" : "Dr. Meena",
        batch_col: "Batch-4",
      },
      optInSource: "IMPORT",
      optInAt: new Date(),
    }));
    await db.customer.createMany({ data: batchData });
    await db.customer.createMany({
      data: [
        {
          clientId,
          name: `Group2 One ${uniq}`,
          phone: `9196${uniq}88`,
          location: "Madurai",
          tags: ["Group 2", "loyalty-adj:50:1:bonus"],
          extra: { doctor: "Dr. Arul", batch_col: "Batch-2" },
          optInSource: "IMPORT",
          optInAt: new Date(),
        },
        {
          clientId,
          name: `Group2 Two ${uniq}`,
          phone: `9196${uniq}89`,
          location: "Trichy",
          tags: ["Group 2"],
          extra: { doctor: "Dr. Siva", batch_col: "Batch-2" },
          optInSource: "IMPORT",
          optInAt: new Date(),
        },
      ],
    });

    const created = await db.customer.findMany({ where: { clientId }, orderBy: { createdAt: "asc" } });
    custIds.push(...created.map((c) => c.id));
  });

  after(async () => {
    await db.reply.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.message.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId: { in: [clientId, clientOtherId] } } }).catch(() => {});
    await db.client.deleteMany({ where: { id: { in: [clientId, clientOtherId] } } }).catch(() => {});
  });

  test("1. Customer Excel tag + custom-column dynamic filters across Customers, FilterOptions, ScopedIds & Audiences", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    try {
      assert.deepEqual(displayCustomerTags(["Group 4", "product:Oil", "loyalty-adj:50:1:x", "Group 4"]), ["Group 4"]);
      assert.equal(matchesExtraFilters({ doctor: "Dr. Arul" }, { doctor: ["Dr. Arul"] }), true);
      assert.equal(matchesExtraFilters({ doctor: "Dr. Meena" }, { doctor: ["Dr. Arul"] }), false);

      const { customers } = await customersData(clientId, { clientName: `MultiStore ${uniq}` });
      const g4 = customers.filter((c) => c.tags.includes("Group 4"));
      assert.equal(g4.length, 38, "All 38 Group 4 Excel rows must carry tag cleanly without internal tags");
      assert.equal(customers.some((c) => c.tags.some((t) => t.startsWith("product:") || t.startsWith("loyalty-adj:"))), false);
      assert.equal(g4.filter((c) => c.extra.doctor === "Dr. Arul").length, 15);

      const opts = await filterOptions(clientId);
      const group4Opt = opts.tags.find((t) => t.value === "Group 4");
      assert.ok(group4Opt, "Dynamic filterOptions must discover Group 4 tag");
      assert.equal(group4Opt.hint, "38 customers");
      const docField = opts.customFields?.find((f) => f.key === "doctor");
      assert.ok(docField, "Dynamic filterOptions must discover Excel custom column values");
      assert.equal(docField.values.find((v) => v.value === "Dr. Arul")?.hint, "16 customers");

      const urlFilters = readFilters({ tag: "Group 4", cf_doctor: "Dr. Arul" }, "all");
      const scoped = await scopedCustomerIds(clientId, urlFilters);
      assert.equal(scoped?.length, 15, "scopedCustomerIds must intersect Excel tag + custom column");

      const parsed = customerFilters({ tag: ["Group 4"], cf_doctor: "Dr. Arul" });
      const where = await customerWhere({ clientId }, parsed);
      assert.equal(await db.customer.count({ where }), 15);

      const audWhere = await audienceWhere(clientId, { tags: ["Group 4"], extra: { doctor: ["Dr. Arul"] } });
      assert.equal(await db.customer.count({ where: audWhere }), 15, "Audience filter must preserve case for Group 4 and filter JSONB extra");
      assert.ok(describeFilter({ tags: ["Group 4"], extra: { doctor: ["Dr. Arul"] } }).includes("tagged Group 4"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("2. Multi-number Chats filter + per-number unread counts + independent 24h windows", async () => {
    const mainOnlyCust = custIds[0];
    const secOnlyCust = custIds[1];
    const bothCust = custIds[2];

    const now = Date.now();
    await db.reply.createMany({
      data: [
        { customerId: mainOnlyCust, senderId: mainNumId, text: "Hello Main 1", kind: "text", handled: false, receivedAt: new Date(now - 60_000) },
        { customerId: secOnlyCust, senderId: secNumId, text: "Hello Sec 1", kind: "text", handled: false, receivedAt: new Date(now - 30_000) },
        { customerId: secOnlyCust, senderId: secNumId, text: "Hello Sec 2", kind: "text", handled: false, receivedAt: new Date(now - 20_000) },
        // bothCust texted Main 40h ago (closed on Main) and Secondary 2h ago (open on Secondary)
        { customerId: bothCust, senderId: mainNumId, text: "Old Main msg", kind: "text", handled: true, receivedAt: new Date(now - 40 * 3_600_000) },
        { customerId: bothCust, senderId: secNumId, text: "Fresh Sec msg", kind: "text", handled: false, receivedAt: new Date(now - 2 * 3_600_000) },
      ],
    });
    await db.message.create({
      data: {
        customerId: custIds[3],
        senderId: mainNumId,
        templateName: "Outbound campaign",
        body: "Sent on Main",
        status: "DELIVERED",
        sentAt: new Date(now - 3 * 3_600_000),
      },
    });

    const summary = await chatNumberCounts(clientId);
    assert.equal(summary.length, 2);
    const mainSum = summary.find((s) => s.id === mainNumId)!;
    const secSum = summary.find((s) => s.id === secNumId)!;
    assert.equal(mainSum.openReplies, 1);
    assert.equal(mainSum.threadCount, 3, "mainOnlyCust + bothCust + outbound custIds[3]");
    assert.equal(secSum.openReplies, 3, "2 on secOnlyCust + 1 on bothCust");
    assert.equal(secSum.threadCount, 2, "secOnlyCust + bothCust");

    const allPage = await listQualifyingChatThreads({ clientId });
    assert.equal(allPage.totalAll, 4);

    const secPage = await listQualifyingChatThreads({ clientId, senderId: secNumId });
    assert.equal(secPage.totalAll, 2);
    assert.deepEqual(secPage.items.map((x) => x.customerId).sort(), [secOnlyCust, bothCust].sort());
    assert.equal(secPage.openCount, 2);

    const mainPage = await listQualifyingChatThreads({ clientId, senderId: mainNumId });
    assert.equal(mainPage.totalAll, 3);
    assert.equal(mainPage.items.some((x) => x.customerId === secOnlyCust), false, "Secondary-only chat must NOT leak into Main filter");

    const pickedMainView = await getChatThreadByPick(clientId, bothCust, mainNumId);
    assert.equal(pickedMainView?.senderId, mainNumId);
    assert.equal(pickedMainView?.handled, true);

    const [winMain, winSec] = await Promise.all([
      replyContext({ id: bothCust, clientId }, mainNumId),
      replyContext({ id: bothCust, clientId }, secNumId),
    ]);
    assert.equal(winMain.open, false, "24h window on Main closed 40h ago");
    assert.equal(winSec.open, true, "24h window on Secondary is open 2h ago");
    assert.equal(winSec.number?.id, secNumId);
    assert.notEqual(winMain.number?.id, otherNumId);
  });

  test("3. Multi-number Catalog read per sender & edits auto-sync across all WABA catalogues", async () => {
    const batchCalls: { catalogId: string; method: string; retailerId: string }[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`waba1_${uniq}/product_catalogs`)) {
        return new Response(JSON.stringify({ data: [{ id: "CAT_WABA1" }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes(`waba2_${uniq}/product_catalogs`)) {
        return new Response(JSON.stringify({ data: [{ id: "CAT_WABA2" }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/products?")) {
        const cat = url.includes("CAT_WABA2") ? "CAT_WABA2" : "CAT_WABA1";
        const body = url.includes("filter=")
          ? { data: [{ id: `meta_${cat}`, retailer_id: "AVM-TEST-1", name: "Test Product" }] }
          : { data: Array.from({ length: 14 }, (_, i) => ({ id: `${cat}_${i}`, retailer_id: `SKU-${i + 1}`, name: `Item ${i + 1}`, price: "₹ 100.00", availability: "in stock" })) };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/items_batch")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { requests?: { method: string; data?: { id?: string } }[] };
        const cat = url.includes("CAT_WABA2") ? "CAT_WABA2" : "CAT_WABA1";
        for (const r of parsed.requests ?? []) {
          batchCalls.push({ catalogId: cat, method: r.method, retailerId: r.data?.id ?? "" });
        }
        return new Response(JSON.stringify({ handles: [`h_${cat}`] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("check_batch_request_status")) {
        return new Response(JSON.stringify({ data: [{ status: "finished", errors_total_count: 0, errors: [] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const [c1, c2] = await Promise.all([
        getCatalogWithProducts(clientId, mainNumId),
        getCatalogWithProducts(clientId, secNumId),
      ]);
      assert.equal(c1.catalogId, "CAT_WABA1");
      assert.equal(c1.products.length, 14);
      assert.equal(c2.catalogId, "CAT_WABA2");
      assert.equal(c2.products.length, 14);

      const upd = await updateCatalogProductItem(clientId, {
        id: "AVM-TEST-1",
        retailerId: "AVM-TEST-1",
        priceAmount: 399,
        inStock: true,
      });
      assert.equal(upd.ok, true);
      assert.equal(upd.metaUpdated, true);
      assert.equal(
        batchCalls.filter((b) => b.method === "UPDATE" && b.retailerId === "AVM-TEST-1").length,
        2,
        "UPDATE must sync to BOTH WABA1 and WABA2 Meta catalogues",
      );

      const del = await deleteCatalogProductItem(clientId, "AVM-TEST-1");
      assert.equal(del.ok, true);
      assert.equal(
        batchCalls.filter((b) => b.method === "DELETE" && b.retailerId === "AVM-TEST-1").length,
        2,
        "DELETE must remove from BOTH WABA1 and WABA2 Meta catalogues",
      );

      // Verify createCatalogProductItem requires SKU & works when SKU absent
      const createErr = await createCatalogProductItem(clientId, {
        retailerId: "BAD SKU!",
        name: "Bad",
        priceAmount: 10,
        inStock: true,
        description: "",
        imageUrl: null,
        brand: "AVM",
        link: "https://example.com",
      });
      assert.equal(createErr.ok, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
