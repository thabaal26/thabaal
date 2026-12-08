import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { NextRequest } from "next/server";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { clientAccess } from "../../src/lib/plan-access";
import { PLAN_LOCKED_MESSAGE } from "../../src/lib/plan-lock-paths";
import { listQualifyingChatThreads } from "../../src/lib/chat-threads";
import { customersData } from "../../src/lib/customers-data";
import { paymentsData } from "../../src/lib/payments-data";
import { getComprehensiveReportData } from "../../src/lib/reports-data";
import { assertSenderHealthy, clientAccounts } from "../../src/lib/senders";
import { getCatalogWithProducts } from "../../src/lib/catalog";
import { recordOrder } from "../../src/lib/orders";
import { confirmPayment } from "../../src/lib/payments";
import { checkMultiAppSignature } from "../../src/lib/multi-app-webhook";

describe("Dedicated-App Tenant (Arumugam Medicals Shape) Full Section & Packet E2E", () => {
  const PHONE_ID = "1394431837999773";
  const WABA_ID = "1141102508999845";
  const DISPLAY_PHONE = "+91 96294 41333";
  const GUEST_PHONE = "918778613372";
  const APP_ID = `app_arumugam_${Date.now()}`;
  const APP_SECRET = "arumugam_dedicated_secret_32_hex";

  let clientId = "";
  let managerId = "";
  let numberId = "";
  let credId = "";

  let createSession: (userId: string) => Promise<string>;
  let setTestSessionToken: (token: string | null) => void;
  let webhookPost: (req: NextRequest) => Promise<Response>;
  let saveCustomer: (id: string | null, input: { name: string; phone: string; tags: string; optInSource?: string }) => Promise<{ ok: boolean; message?: string }>;
  let deleteCustomers: (ids: string[]) => Promise<{ ok: boolean; deletedCount?: number; message?: string }>;
  let restoreCustomers: (ids: string[]) => Promise<{ ok: boolean; restoredCount?: number; message?: string }>;
  let syncTemplates: () => Promise<{ ok: boolean; message?: string }>;
  let getClientWhatsAppConnection: (clientId?: string) => Promise<{ ok: boolean; data?: { connected: boolean; appId?: string; wabaId?: string; status?: string; phoneNumbers: unknown[] } }>;

  function signPayload(raw: string, secret = APP_SECRET) {
    return "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  }

  before(async () => {
    const session = await import("../../src/lib/session");
    createSession = session.createSession;
    setTestSessionToken = session.setTestSessionToken;

    const webhook = await import("../../src/app/api/webhook/route");
    webhookPost = webhook.POST;

    const custActions = await import("../../src/app/(portal)/dashboard/actions/customers");
    saveCustomer = custActions.saveCustomer;
    deleteCustomers = custActions.deleteCustomers;
    restoreCustomers = custActions.restoreCustomers;

    const tplActions = await import("../../src/app/(portal)/dashboard/actions/templates");
    syncTemplates = tplActions.syncTemplates;

    const waConnect = await import("../../src/app/(portal)/dashboard/actions/whatsapp-connect");
    getClientWhatsAppConnection = waConnect.getClientWhatsAppConnection;

    const ts = Date.now();
    // Exact mirror of Arumugam Medicals: Client has waToken + planRequired=true, null legacy phone/WABA IDs
    const client = await db.client.create({
      data: {
        name: `Arumugam E2E ${ts}`,
        waToken: "test-arumugam-long-access-token",
        planRequired: true,
        billingMode: "direct",
        workspaceMode: "LIVE_ACTIVE",
      },
    });
    clientId = client.id;

    const num = await db.whatsAppNumber.create({
      data: {
        clientId,
        label: "Main",
        phoneNumberId: PHONE_ID,
        businessAccountId: WABA_ID,
        displayPhone: DISPLAY_PHONE,
        verifiedName: "Arumugam medicals",
        qualityRating: "GREEN",
        messagingTier: "TIER_2K",
        isDefault: true,
      },
    });
    numberId = num.id;

    const cred = await db.metaAppCredential.create({
      data: {
        appId: APP_ID,
        appName: "Arumugam Medicals",
        appSecret: APP_SECRET,
        clientId,
        isPlatformApp: false,
      },
    });
    credId = cred.id;

    const mgr = await db.user.create({
      data: {
        email: `arumugam_e2e_${ts}@test.local`,
        name: "Arumugam",
        passwordHash: "hash",
        role: "CLIENT",
        access: "MANAGER",
        clientId,
      },
    });
    managerId = mgr.id;
  });

  after(async () => {
    setTestSessionToken(null);
    if (!clientId) return;
    await db.inboundEvent.deleteMany({ where: { clientId } }).catch(() => {});
    await db.paymentEvent.deleteMany({ where: { clientId } }).catch(() => {});
    await db.order.deleteMany({ where: { clientId } }).catch(() => {});
    await db.reply.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.message.deleteMany({ where: { customer: { clientId } } }).catch(() => {});
    await db.campaignRun.deleteMany({ where: { campaign: { clientId } } }).catch(() => {});
    await db.campaign.deleteMany({ where: { clientId } }).catch(() => {});
    await db.template.deleteMany({ where: { clientId } }).catch(() => {});
    await db.customer.deleteMany({ where: { clientId } }).catch(() => {});
    await db.planPurchase.deleteMany({ where: { clientId } }).catch(() => {});
    await db.metaAppCredential.deleteMany({ where: { id: credId } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { id: numberId } }).catch(() => {});
    await db.user.deleteMany({ where: { id: managerId } }).catch(() => {});
    await db.client.deleteMany({ where: { id: clientId } }).catch(() => {});
  });

  test("1. Payment gate locks write mutations before payment while Settings & WhatsApp status stay accessible", async () => {
    const access = await clientAccess(clientId);
    assert.equal(access.locked, true, "Unpaid client with planRequired=true must stay locked");

    setTestSessionToken(await createSession(managerId));

    const custBlock = await saveCustomer(null, { name: "Blocked Test", phone: "9888812345", tags: "", optInSource: "Store" });
    assert.equal(custBlock.ok, false);
    assert.equal(custBlock.message, PLAN_LOCKED_MESSAGE);

    const syncBlock = await syncTemplates();
    assert.equal(syncBlock.ok, false);
    assert.equal(syncBlock.message, PLAN_LOCKED_MESSAGE);

    // Settings > WhatsApp Integration still inspects real MetaAppCredential & WhatsAppNumber cleanly
    const conn = await getClientWhatsAppConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.data?.connected, true);
    assert.equal(conn.data?.status, "ACTIVE");
    assert.equal(conn.data?.wabaId, WABA_ID);
    assert.equal(conn.data?.appId, APP_ID, "Must surface dedicated MetaAppCredential.appId instead of global fallback");
    assert.equal(conn.data?.phoneNumbers.length, 1);
  });

  test("2. Multi-app webhook verifies both message packets and WABA-only template approval packets", async () => {
    // 2a. Simulate inbound customer text packet from guest number -> Chats UI receives it
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ messages: [{ id: `wamid.auto_${Date.now()}` }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    try {
      const inboundBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_ID,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: DISPLAY_PHONE, phone_number_id: PHONE_ID },
                contacts: [{ profile: { name: "Stephan" }, wa_id: GUEST_PHONE }],
                messages: [
                  {
                    from: GUEST_PHONE,
                    id: `wamid.test_in_${Date.now()}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    text: { body: "Paracetamol 500mg strip price?" },
                    type: "text",
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const msgSigCheck = await checkMultiAppSignature(inboundBody, signPayload(inboundBody));
    assert.equal(msgSigCheck.status, "signed");
    assert.equal(msgSigCheck.matchedAppId, APP_ID);

    const hookRes = await webhookPost(
      new NextRequest("http://localhost/api/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signPayload(inboundBody) },
        body: inboundBody,
      }),
    );
    assert.equal(hookRes.status, 200);
    assert.equal((await hookRes.json()).ok, true);

    // Chats UI backend query must now return the received message packet for frontend rendering
    const threads = await listQualifyingChatThreads({ clientId });
    assert.equal(threads.totalAll, 1);
    assert.equal(threads.items[0].customer.phone, GUEST_PHONE);
    assert.equal(threads.items[0].text, "Paracetamol 500mg strip price?");

    // 2b. Simulate WABA-only template status approval packet (NO metadata.phone_number_id)
    const tpl = await db.template.create({
      data: {
        clientId,
        businessAccountId: WABA_ID,
        name: "order_confirm_test",
        language: "en",
        category: "UTILITY",
        body: "Hi {{1}}, your order is confirmed.",
        status: "PENDING",
        metaId: "99887766554433",
      },
    });

    const wabaOnlyBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_ID,
          changes: [
            {
              field: "message_template_status_update",
              value: {
                event: "APPROVED",
                message_template_id: 99887766554433,
                message_template_name: "order_confirm_test",
                message_template_language: "en",
                reason: "NONE",
              },
            },
          ],
        },
      ],
    });

    const wabaSigCheck = await checkMultiAppSignature(wabaOnlyBody, signPayload(wabaOnlyBody));
    assert.equal(wabaSigCheck.status, "signed", "WABA-level webhook without phone_number_id must still resolve dedicated MetaAppCredential");
    assert.equal(wabaSigCheck.matchedAppId, APP_ID);

    const tplHookRes = await webhookPost(
      new NextRequest("http://localhost/api/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signPayload(wabaOnlyBody) },
        body: wabaOnlyBody,
      }),
    );
    assert.equal(tplHookRes.status, 200);

      const updatedTpl = await db.template.findUniqueOrThrow({ where: { id: tpl.id } });
      assert.equal(updatedTpl.status, "APPROVED");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("3. When plan is unlocked (simulated test DB only), Template Sync, Customers CRUD, Orders/Payments, Campaigns, Products, Reports all pass end-to-end", async () => {
    const now = new Date();
    await db.planPurchase.create({
      data: {
        clientId,
        plan: "starter",
        cycle: "m",
        amountPaise: 99900,
        status: "VERIFIED",
        startsAt: new Date(now.getTime() - 60_000),
        endsAt: new Date(now.getTime() + 30 * 86_400_000),
      },
    });
    assert.equal((await clientAccess(clientId)).locked, false);

    // Ensure META provider + mocked Graph API for syncTemplates without hitting external network
    await db.setting.upsert({
      where: { id: 1 },
      update: { provider: "META" },
      create: { id: 1, provider: "META" },
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(`/${WABA_ID}/message_templates`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "1881518950016505",
                name: "3p_direct_integration_test_template",
                status: "APPROVED",
                category: "UTILITY",
                language: "en_US",
                components: [{ type: "BODY", text: "Direct integration test message" }],
              },
              {
                id: "2966152490425623",
                name: "hello_world",
                status: "APPROVED",
                category: "UTILITY",
                language: "en_US",
                components: [{ type: "BODY", text: "Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API." }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/product_catalogs")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/messages") || url.includes("fields=quality_rating")) {
        return new Response(JSON.stringify({ messages: [{ id: `wamid.mock_${Date.now()}` }], quality_rating: "GREEN" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      setTestSessionToken(await createSession(managerId));

      // 3a. Templates Sync (uses WhatsAppNumber even with null Client.waBusinessAccountId)
      const accounts = await clientAccounts(clientId);
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].businessAccountId, WABA_ID);
      assert.equal(accounts[0].cfg.live, true);

      const syncRes = await syncTemplates();
      assert.equal(syncRes.ok, true, `syncTemplates failed: ${syncRes.message}`);
      const synced = await db.template.findMany({ where: { clientId } });
      assert.ok(synced.some((t) => t.name === "hello_world" && t.status === "APPROVED"));
      assert.ok(synced.some((t) => t.name === "3p_direct_integration_test_template" && t.status === "APPROVED"));

      // 3b. Customers CRUD (create, delete, restore)
      const addCust = await saveCustomer(null, { name: "Test Pharmacy Buyer", phone: "9888811122", tags: "medical", optInSource: "Counter POS" });
      assert.equal(addCust.ok, true);
      const custDir = await customersData(clientId);
      const added = custDir.customers.find((c) => c.phone === "919888811122");
      assert.ok(added, "Newly created customer must appear in active customer directory");

      const delRes = await deleteCustomers([added.id]);
      assert.equal(delRes.ok, true);
      assert.equal((await customersData(clientId)).customers.some((c) => c.id === added.id), false);

      const restRes = await restoreCustomers([added.id]);
      assert.equal(restRes.ok, true);
      assert.equal((await customersData(clientId)).customers.some((c) => c.id === added.id), true);

      // 3c. Orders & Payments CRUD
      const guestCust = await db.customer.findFirstOrThrow({ where: { clientId, phone: GUEST_PHONE } });
      const order = await recordOrder(
        { id: guestCust.id, clientId },
        `wamid.order_${Date.now()}`,
        { order: { product_items: [{ product_retailer_id: "MED-01", quantity: 2, item_price: 150, currency: "INR" }] } },
      );
      assert.ok(order, "Order packet must record cleanly");
      await confirmPayment(order.id, "TXN_E2E_01", { method: "upi", source: "manual" });
      const paySummary = await paymentsData(clientId, "t");
      assert.equal(paySummary.receivedToday, order.total);

      // 3d. Campaigns Preflight health (GREEN number + active credentials)
      await assertSenderHealthy(clientId, null, "MARKETING");

      // 3e. Products Catalogue graceful handling when 0 Meta catalogs linked
      const catalog = await getCatalogWithProducts(clientId);
      assert.notEqual(catalog.readError, true, "Live Meta catalog check should succeed cleanly with 0 catalogs");
      assert.equal(catalog.isLive, false);
      assert.deepEqual(catalog.products, []);

      // 3f. Comprehensive Reports (Overview + Customers + Campaigns + Products)
      const report = await getComprehensiveReportData(clientId);
      assert.ok(report.overview.m.sales >= 300);
      assert.ok(report.overview.m.paid >= 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
