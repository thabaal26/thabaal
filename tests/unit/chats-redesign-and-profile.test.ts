import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as any).createContext = () => ({ Provider: () => null, Consumer: () => null });
}
import {
  buildQuotedPreviewMap,
  classifyOutboundMessage,
  isTemplateMessageRecord,
  mergeChatCustomerTags,
  parseLocationReply,
  parseSharedContactsReply,
  resolveLinkedOrder,
  stripInboundMediaPrefix,
} from "../../src/lib/conversation/normalize";
import { safeHistoricalUrl } from "../../src/lib/chat/url-sanitizer";
import { db } from "../../src/lib/db";
import { runDueCampaigns } from "../../src/lib/dispatcher";
import { deliver } from "../../src/lib/provider";
import { findUnresolvedTemplateVariables, resolveTemplateWithAudit } from "../../src/lib/template";
import { buildPreparedTemplateSnapshot, createSentTemplateMessage, persistTemplateSnapshotIdempotent } from "../../src/lib/whatsapp/template-dispatch";
import { resolveHistoricalTemplate, sha256Json, type TemplateRenderSnapshotV1 } from "../../src/lib/whatsapp/template-snapshot";

test("CHATS REDESIGN: Normalized routing, rich cards, quote scoping, and tag RBAC", async (t) => {
  await t.test("1. Freeform replies never route to template cards and preserve media/caption", () => {
    for (const freeName of ["Typed reply", "Media reply", "AI auto-reply", "Catalogue", "Payment request"]) {
      assert.equal(
        isTemplateMessageRecord({ templateId: null, templateName: freeName }),
        false,
        `${freeName} must not be classified as template`,
      );
    }

    const imgReply = classifyOutboundMessage({
      templateId: null,
      templateName: "Media reply",
      body: "Here is your invoice\n[Media: https://www.thabaal.in/api/upload/abc123.jpg]",
    });
    assert.equal(imgReply.isTemplate, false);
    assert.equal(imgReply.displayKind, "IMAGE");
    assert.equal(imgReply.cleanText, "Here is your invoice");
    assert.equal(imgReply.mediaUrl, "https://www.thabaal.in/api/upload/abc123.jpg");
    assert.equal(imgReply.historicalTemplate, undefined);

    const pdfReply = classifyOutboundMessage({
      templateId: null,
      templateName: "Media reply",
      body: "[Media: https://www.thabaal.in/api/upload/receipt.pdf]",
    });
    assert.equal(pdfReply.displayKind, "DOCUMENT");
    assert.equal(pdfReply.documentName, "receipt.pdf");
  });

  await t.test("2. Genuine template messages always classify as TEMPLATE and honor snapshot integrity", () => {
    assert.equal(
      isTemplateMessageRecord({ templateId: null, templateName: "shevest_summit_early_bird_2026" }),
      true,
    );

    const snap: TemplateRenderSnapshotV1 = {
      schemaVersion: 1,
      template: { name: "shevest_summit_early_bird_2026", language: "en", category: "MARKETING" },
      header: {
        kind: "IMAGE",
        media: { storageKey: "https://www.thabaal.in/api/upload/summit.jpg", filename: "summit.jpg" },
      },
      body: { text: "Welcome to *SheVest Summit*!", parameters: [] },
      footer: { text: "Finforte" },
      buttons: [{ index: 0, type: "URL", label: "Book Seat", resolvedUrl: "https://example.com/seat" }],
    };

    const resolved = resolveHistoricalTemplate(
      { schemaVersion: 1, renderSnapshot: snap, renderSha256: sha256Json(snap) },
      null,
    );
    assert.equal(resolved.source, "SNAPSHOT");
    if (resolved.source === "SNAPSHOT") {
      assert.equal(safeHistoricalUrl(resolved.snapshot.header?.media?.storageKey), "https://www.thabaal.in/api/upload/summit.jpg");
      assert.equal(resolved.snapshot.buttons[0].label, "Book Seat");
    }
  });

  await t.test("3. [UPI payment / WhatsApp card] never fabricates Order or Payment data", () => {
    const order = resolveLinkedOrder(
      { waMessageId: "wamid.other", text: "[UPI payment / WhatsApp card]" },
      [
        {
          id: "ord_1",
          number: 1001,
          ref: "FM-1001",
          waMessageId: "wamid.cart_1",
          total: 1695,
          currency: "INR",
          status: "CONFIRMED",
          items: [{ id: "1", name: "Summit Pass", quantity: 1, price: 1695 }],
          paidAt: null,
          paymentClaimedAt: null,
          paymentMethod: null,
        },
      ],
    );
    assert.equal(order, null, "Unmatched unsupported card must not bind to an arbitrary order");

    const matchedCart = resolveLinkedOrder(
      { waMessageId: "wamid.cart_1", text: "Placed an order from the catalogue (1 item)" },
      [
        {
          id: "ord_1",
          number: 1001,
          ref: "FM-1001",
          waMessageId: "wamid.cart_1",
          total: 1695,
          currency: "INR",
          status: "CONFIRMED",
          items: [{ id: "1", name: "Summit Pass", quantity: 1, price: 1695 }],
          paidAt: null,
          paymentClaimedAt: null,
          paymentMethod: null,
        },
      ],
    );
    assert.equal(matchedCart?.ref, "FM-1001");
    assert.equal(matchedCart?.items[0].name, "Summit Pass");
  });

  await t.test("4. Location, shared contacts, media caption stripping, and single-chat quotes", () => {
    const loc = parseLocationReply("Location: Shop 4, Anna Nagar (https://maps.google.com/?q=13.0850,80.2101)");
    assert.equal(loc?.label, "Shop 4, Anna Nagar");
    assert.equal(loc?.latitude, 13.085);
    assert.equal(loc?.longitude, 80.2101);

    const contacts = parseSharedContactsReply("Shared contact: Arjun, Karthik");
    assert.deepEqual(contacts?.names, ["Arjun", "Karthik"]);

    assert.equal(stripInboundMediaPrefix("[Photo]", "image"), "");
    assert.equal(stripInboundMediaPrefix("Photo: GPay done", "image"), "GPay done");

    const quotes = buildQuotedPreviewMap([
      { id: "m1", direction: "OUTBOUND", waMessageId: "wamid.out1", kind: "TEMPLATE", text: "Hello from store" },
    ]);
    assert.equal(quotes.get("wamid.out1")?.label, "You");
    assert.equal(quotes.get("wamid.other_tenant"), undefined);
  });

  await t.test("5. Tag preservation strictly protects loyalty ledger & system tags", () => {
    const existing = [
      "thenan-oils",
      "customer",
      "lapsed",
      "loyalty-bonus:referral:cust_2:2026-11",
      "loyalty-adj:50:1795000:Manual",
      "vip",
    ];
    // Staff attempts to clear everything, add "wholesale", and inject a fake loyalty bonus
    const merged = mergeChatCustomerTags(
      existing,
      ["wholesale", "loyalty-bonus:fake:999", "loyalty-adj:5000:hack", "VIP"],
      "Thenan Oils",
    );
    assert.equal(merged.includes("loyalty-bonus:referral:cust_2:2026-11"), true);
    assert.equal(merged.includes("loyalty-adj:50:1795000:Manual"), true);
    assert.equal(merged.includes("customer"), true);
    assert.equal(merged.includes("lapsed"), true);
    assert.equal(merged.includes("thenan-oils"), true);
    assert.equal(merged.includes("wholesale"), true);
    assert.equal(merged.includes("vip"), true);
    assert.equal(merged.some((t) => t.includes("fake") || t.includes("hack")), false);
  });

  await t.test("6. Real DB template snapshot persistence is atomic and retry-idempotent", async () => {
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const client = await db.client.create({
      data: { name: `Chat Snap Test ${uniq}`, orderPrefix: `CS${uniq.slice(-3).toUpperCase()}` },
    });
    try {
      const customer = await db.customer.create({
        data: { clientId: client.id, name: "Kavi", phone: `9198${String(Date.now()).slice(-8)}` },
      });
      const template = await db.template.create({
        data: {
          clientId: client.id,
          name: `snap_promo_${uniq.slice(-4)}`,
          category: "MARKETING",
          status: "APPROVED",
          language: "en",
          headerType: "IMAGE",
          headerMediaUrl: "/brands/thenan/hero.jpg",
          body: "Hello {{1}}, special pack ready!",
          footer: "Test footer",
          buttons: [{ type: "URL", text: "Order Now", url: "https://example.com/{{1}}" }],
          variables: { "1": { source: "name" }, b0: { source: "phone" } },
        },
      });
      const cfg = {
        live: false,
        own: false,
        clientId: client.id,
        notConnected: false,
        token: "",
        phoneNumberId: `pn_${uniq}`,
        wabaId: `waba_${uniq}`,
        appId: undefined,
        version: "v23.0",
      };
      const created = await createSentTemplateMessage({
        clientId: client.id,
        messageData: {
          customerId: customer.id,
          templateId: template.id,
          templateName: template.name,
          body: "Hello Kavi, special pack ready!",
          status: "SENT",
          provider: "META",
          sentAt: new Date(),
        },
        template,
        customer,
        cfg,
        renderedText: "Hello Kavi, special pack ready!",
      });

      const stored = await db.sentTemplateSnapshot.findUnique({ where: { messageId: created.id } });
      assert.ok(stored, "Snapshot row must be atomically stored with the sent Message");
      assert.equal(stored.clientId, client.id);

      const preparedAgain = await buildPreparedTemplateSnapshot({
        clientId: client.id,
        messageId: created.id,
        template,
        customer,
        cfg,
        renderedText: "Hello Kavi, special pack ready!",
      });
      await db.$transaction(async (tx) => {
        await persistTemplateSnapshotIdempotent(tx, preparedAgain);
      });
      const count = await db.sentTemplateSnapshot.count({ where: { messageId: created.id } });
      assert.equal(count, 1, "Idempotent retry must not fail P2002 or create duplicate snapshots");
    } finally {
      await db.sentTemplateSnapshot.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.message.deleteMany({ where: { customer: { clientId: client.id } } }).catch(() => {});
      await db.template.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.customer.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.client.delete({ where: { id: client.id } }).catch(() => {});
    }
  });

  await t.test("7. Template variable audit prevents sending unresolved placeholders and keeps preview === payload", async () => {
    const templateDef = {
      category: "UTILITY" as const,
      headerType: "NONE" as const,
      headerText: "",
      body: "Hello {{1}}, thank you for your order. Items: {{2}}. Total: Rs {{3}}.",
      footer: "",
      variables: { "1": { source: "name" as const } },
      buttons: [],
      codeExpiryMins: null,
      securityNote: false,
    };
    const cust = { name: "Aarthi", phone: "919800001122", location: "Sellur", purchases: null };

    assert.deepEqual(findUnresolvedTemplateVariables(["Hello Aarthi, {{2}} {{3}}"]), [2, 3]);
    const unresolvedAudit = resolveTemplateWithAudit(templateDef, cust);
    assert.deepEqual(unresolvedAudit.unresolved, [2, 3], "Unmapped {{2}}, {{3}} must stay unresolved (never invented)");
    assert.equal(unresolvedAudit.body.includes("{{2}}"), true);
    assert.equal(unresolvedAudit.body.includes("{{3}}"), true);

    const overrides = { "2": "Gingelly Oil 2L", "3": "840" };
    const resolvedAudit = resolveTemplateWithAudit(templateDef, cust, undefined, overrides);
    assert.deepEqual(resolvedAudit.unresolved, []);
    assert.equal(resolvedAudit.body, "Hello Aarthi, thank you for your order. Items: Gingelly Oil 2L. Total: Rs 840.");

    // Verify provider deliver() refuses unresolved, and uses IDENTICAL values when supplied
    const settings = { id: 1, provider: "META", wahaUrl: null, wahaApiKey: null, wahaSession: null, wabaId: null, updatedAt: new Date(), lastDispatchAt: null, planAccessMode: "PAID" } as any;
    const sendable = { ...templateDef, clientId: "cl_dummy", name: "order_confirmation", language: "en", headerMediaUrl: null };
    const cfg = { live: false, own: false, clientId: null, notConnected: false, token: "", phoneNumberId: undefined, wabaId: undefined, appId: undefined, version: "v23.0" };

    await assert.rejects(() => deliver(settings, sendable, cust, cfg), /has no value set for \{\{2\}\}, \{\{3\}\}/);
    const delivered = await deliver(settings, sendable, cust, cfg, undefined, { variableOverrides: overrides });
    assert.equal(delivered.text, resolvedAudit.body, "Preview and provider payload body must match verbatim");
  });

  await t.test("8. Snapshot P2002 payload mismatch & P2021/P2022 fail-closed checks + sendToCustomer unresolved rejection", async () => {
    const { createSession, setTestSessionToken } = await import("../../src/lib/session");
    const { sendToCustomer } = await import("../../src/app/(portal)/dashboard/actions/send");
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const client = await db.client.create({
      data: { name: `Snap Guard ${uniq}`, orderPrefix: `SG${uniq.slice(-3).toUpperCase()}`, workspaceMode: "LIVE_ACTIVE" },
    });
    const user = await db.user.create({
      data: {
        email: `mgr_${uniq}@example.com`,
        name: "Manager",
        passwordHash: "hash",
        role: "CLIENT",
        clientId: client.id,
        access: "MANAGER",
      },
    });
    const token = await createSession(user.id);
    try {
      const cust = await db.customer.create({
        data: { clientId: client.id, name: "Selvi", phone: `9197${String(Date.now()).slice(-8)}` },
      });
      const tpl = await db.template.create({
        data: {
          clientId: client.id,
          name: `order_conf_${uniq.slice(-4)}`,
          category: "UTILITY",
          status: "APPROVED",
          language: "en",
          body: "Hi {{1}}, items: {{2}}, total: {{3}}",
          variables: { "1": { source: "name" } },
        },
      });
      await db.whatsAppNumber.create({
        data: { clientId: client.id, label: "Main", phoneNumberId: `pn_sg_${uniq}`, businessAccountId: `waba_sg_${uniq}`, token: "tok", isDefault: true },
      });

      setTestSessionToken(token);
      const refused = await sendToCustomer(cust.id, tpl.id, null);
      assert.equal(refused.ok, false);
      assert.match(refused.message, /unresolved variable/i);

      // P2021 & P2022 must FAIL CLOSED (never return silently)
      const dummyPrepared: any = {
        tenantId: client.id,
        messageId: "msg_missing_tbl",
        wabaId: "w",
        phoneNumberId: "p",
        graphApiVersion: "v23.0",
        templateName: tpl.name,
        languageCode: "en",
        templateDefinition: {},
        requestPayload: {},
        renderSnapshot: {
          schemaVersion: 1,
          template: { name: tpl.name, language: "en", category: "UTILITY" },
          body: { text: "Hello", parameters: [] },
          buttons: [],
        },
      };
      const fakeP2021Tx: any = {
        sentTemplateSnapshot: {
          findUnique: async () => {
            const err: any = new Error("Table missing");
            err.code = "P2021";
            throw err;
          },
        },
      };
      await assert.rejects(() => persistTemplateSnapshotIdempotent(fakeP2021Tx, dummyPrepared), /Snapshot persistence unavailable: P2021/);

      const fakeP2022Tx: any = {
        sentTemplateSnapshot: {
          findUnique: async () => null,
          create: async () => {
            const err: any = new Error("Column missing");
            err.code = "P2022";
            throw err;
          },
        },
      };
      await assert.rejects(() => persistTemplateSnapshotIdempotent(fakeP2022Tx, dummyPrepared), /Snapshot persistence unavailable: P2022/);

      // P2002 conflict with different renderSha256 MUST throw payload mismatch
      const fakeMismatchTx: any = {
        sentTemplateSnapshot: {
          findUnique: async () => ({ id: "snap_1", renderSha256: "different_hash_value" }),
        },
      };
      await assert.rejects(() => persistTemplateSnapshotIdempotent(fakeMismatchTx, dummyPrepared), /Snapshot uniqueness conflict: payload mismatch/);
    } finally {
      setTestSessionToken(null);
      await db.sentTemplateSnapshot.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.message.deleteMany({ where: { customer: { clientId: client.id } } }).catch(() => {});
      await db.template.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.customer.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.whatsAppNumber.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.user.delete({ where: { id: user.id } }).catch(() => {});
      await db.client.delete({ where: { id: client.id } }).catch(() => {});
    }
  });

  await t.test("9. Dispatch recovery: committed SENT message + snapshot is never re-dispatched as duplicate", async () => {
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const realFetch = globalThis.fetch;
    let outboundCalls = 0;
    const client = await db.client.create({
      data: { name: `Recovery ${uniq}`, orderPrefix: `RC${uniq.slice(-3).toUpperCase()}`, workspaceMode: "LIVE_ACTIVE", quietFrom: null, quietTo: null },
    });
    try {
      globalThis.fetch = (async (url: string | URL | Request) => {
        if (String(url).endsWith("/messages")) outboundCalls++;
        return new Response(JSON.stringify({ messages: [{ id: `wamid.rec_${outboundCalls}` }] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch;

      await db.whatsAppNumber.create({
        data: { clientId: client.id, label: "Main", phoneNumberId: `pn_rec_${uniq}`, businessAccountId: `waba_rec_${uniq}`, token: "tok", isDefault: true, messagingTier: "TIER_1K" },
      });
      const tpl = await db.template.create({
        data: { clientId: client.id, businessAccountId: `waba_rec_${uniq}`, name: `rec_tpl_${uniq.slice(-4)}`, category: "UTILITY", status: "APPROVED", language: "en", body: "Order ready" },
      });
      const cust = await db.customer.create({
        data: { clientId: client.id, name: "Malar", phone: `9196${String(Date.now()).slice(-8)}` },
      });
      const camp = await db.campaign.create({
        data: { clientId: client.id, name: "Recovery Camp", templateId: tpl.id, scheduleType: "ONCE", active: true, batchSize: 10, intervalMinutes: 5 },
      });
      const run = await db.campaignRun.create({
        data: { campaignId: camp.id, scheduledFor: new Date(Date.now() - 60_000), status: "RUNNING", nextBatchAt: new Date(Date.now() - 30_000), total: 1 },
      });
      const cfg = { live: true, own: true, clientId: client.id, notConnected: false, token: "tok", phoneNumberId: `pn_rec_${uniq}`, wabaId: `waba_rec_${uniq}`, appId: undefined, version: "v23.0" };
      // Message already committed SENT + snapshot before simulated recovery pass
      await createSentTemplateMessage({
        clientId: client.id,
        messageData: { runId: run.id, customerId: cust.id, templateId: tpl.id, templateName: tpl.name, status: "SENT", waMessageId: "wamid.already_committed", body: "Order ready", sentAt: new Date() },
        template: tpl,
        customer: cust,
        cfg,
        renderedText: "Order ready",
      });

      await runDueCampaigns(new Date(), undefined, [client.id]);
      assert.equal(outboundCalls, 0, "Recovery run must never send a duplicate when Message + Snapshot already committed as SENT");
      const finalRun = await db.campaignRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(finalRun.status, "COMPLETED");
    } finally {
      globalThis.fetch = realFetch;
      await db.sentTemplateSnapshot.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.message.deleteMany({ where: { customer: { clientId: client.id } } }).catch(() => {});
      await db.campaignRun.deleteMany({ where: { campaign: { clientId: client.id } } }).catch(() => {});
      await db.campaign.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.template.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.customer.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.whatsAppNumber.deleteMany({ where: { clientId: client.id } }).catch(() => {});
      await db.client.delete({ where: { id: client.id } }).catch(() => {});
    }
  });

  await t.test("10. Direct server-action Chat Profile RBAC & Multi-Tenant Matrix (STAFF vs MANAGER vs ADMIN vs VIEWER)", async () => {
    const { createSession, setTestSessionToken } = await import("../../src/lib/session");
    const { updateChatCustomerProfile } = await import("../../src/app/(portal)/dashboard/replies/actions/chat-customer-profile");
    const uniq = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const clientA = await db.client.create({ data: { name: `RBAC Store A ${uniq}`, orderPrefix: `RA${uniq.slice(-3).toUpperCase()}` } });
    const clientB = await db.client.create({ data: { name: `RBAC Store B ${uniq}`, orderPrefix: `RB${uniq.slice(-3).toUpperCase()}` } });
    const staff = await db.user.create({ data: { email: `staff_${uniq}@example.com`, name: "Staff", passwordHash: "h", role: "CLIENT", clientId: clientA.id, access: "STAFF" } });
    const manager = await db.user.create({ data: { email: `mgr_${uniq}@example.com`, name: "Manager", passwordHash: "h", role: "CLIENT", clientId: clientA.id, access: "MANAGER" } });
    const viewer = await db.user.create({ data: { email: `view_${uniq}@example.com`, name: "Viewer", passwordHash: "h", role: "CLIENT", clientId: clientA.id, access: "VIEWER" } });
    const admin = await db.user.create({ data: { email: `adm_${uniq}@example.com`, name: "Admin", passwordHash: "h", role: "ADMIN" } });

    const [tStaff, tManager, tViewer, tAdmin] = await Promise.all([
      createSession(staff.id),
      createSession(manager.id),
      createSession(viewer.id),
      createSession(admin.id),
    ]);

    try {
      const custA = await db.customer.create({
        data: {
          clientId: clientA.id,
          name: "Priya",
          phone: `9195${String(Date.now()).slice(-8)}`,
          tags: ["customer", "loyalty-bonus:ref:1:2026-12", "vip"],
          optedOut: false,
          optInAt: new Date(),
          optInSource: "Inbound WhatsApp Chat",
        },
      });
      const custB = await db.customer.create({
        data: { clientId: clientB.id, name: "Foreign Cust", phone: `9194${String(Date.now()).slice(-8)}` },
      });

      // VIEWER cannot mutate
      setTestSessionToken(tViewer);
      const rViewer = await updateChatCustomerProfile({ customerId: custA.id, profile: { name: "Hacked" } });
      assert.equal(rViewer.ok, false);

      // Cross-tenant MANAGER cannot mutate Client B customer
      setTestSessionToken(tManager);
      const rCross = await updateChatCustomerProfile({ customerId: custB.id, profile: { name: "Cross" } });
      assert.equal(rCross.ok, false);

      // STAFF CAN update conversational fields + tags (preserving loyalty) & CANNOT touch phone/archive/opt-in
      setTestSessionToken(tStaff);
      const rStaffProfile = await updateChatCustomerProfile({
        customerId: custA.id,
        profile: { name: "Priya K", location: "Anna Nagar", purchases: "Cold-pressed oil 1L", tags: ["wholesale", "loyalty-bonus:fake:999"] },
      });
      assert.equal(rStaffProfile.ok, true, rStaffProfile.message);

      const afterStaff = await db.customer.findUniqueOrThrow({ where: { id: custA.id } });
      assert.equal(afterStaff.name, "Priya K");
      assert.equal(afterStaff.purchases, "Cold-pressed oil 1L");
      assert.equal(afterStaff.tags.includes("loyalty-bonus:ref:1:2026-12"), true);
      assert.equal(afterStaff.tags.includes("wholesale"), true);
      assert.equal(afterStaff.tags.includes("loyalty-bonus:fake:999"), false);

      const rStaffPhone = await updateChatCustomerProfile({ customerId: custA.id, identity: { phone: "919999999999" } });
      assert.equal(rStaffPhone.ok, false, "STAFF must be rejected from changing primary phone");

      const rStaffArchive = await updateChatCustomerProfile({ customerId: custA.id, archive: { action: "ARCHIVE" } });
      assert.equal(rStaffArchive.ok, false, "STAFF must be rejected from archiving customer");

      // STAFF CAN mark optedOut: true, CANNOT opt back in
      const rStaffOptOut = await updateChatCustomerProfile({ customerId: custA.id, consent: { optedOut: true } });
      assert.equal(rStaffOptOut.ok, true);
      const rStaffOptIn = await updateChatCustomerProfile({ customerId: custA.id, consent: { optedOut: false, optInSource: "Inbound chat" } });
      assert.equal(rStaffOptIn.ok, false, "STAFF must be rejected from opting customer back in");

      // MANAGER requires valid consent source for opt-in
      setTestSessionToken(tManager);
      const rMgrMissingConsent = await updateChatCustomerProfile({ customerId: custA.id, consent: { optedOut: false, optInSource: "  " } });
      assert.equal(rMgrMissingConsent.ok, false);

      const rMgrOptIn = await updateChatCustomerProfile({ customerId: custA.id, consent: { optedOut: false, optInSource: "Customer replied YES on WhatsApp" } });
      assert.equal(rMgrOptIn.ok, true, rMgrOptIn.message);

      const rMgrPhone = await updateChatCustomerProfile({
        customerId: custA.id,
        identity: { phone: `9193${String(Date.now()).slice(-8)}`, otherPhones: `9192${String(Date.now()).slice(-8)}` },
      });
      assert.equal(rMgrPhone.ok, true, rMgrPhone.message);

      // ADMIN identity/archive/restore succeeds cleanly across tenant scope
      setTestSessionToken(tAdmin);
      const rAdmin = await updateChatCustomerProfile({ customerId: custA.id, profile: { region: "Madurai city" } });
      assert.equal(rAdmin.ok, true, rAdmin.message);

      setTestSessionToken(tManager);
      const rArch = await updateChatCustomerProfile({ customerId: custA.id, archive: { action: "ARCHIVE" } });
      assert.equal(rArch.ok, true);
      const archivedRow = await db.customer.findUniqueOrThrow({ where: { id: custA.id } });
      assert.ok(archivedRow.deletedAt);
      const rRestore = await updateChatCustomerProfile({ customerId: custA.id, archive: { action: "RESTORE" } });
      assert.equal(rRestore.ok, true);
      const restoredRow = await db.customer.findUniqueOrThrow({ where: { id: custA.id } });
      assert.equal(restoredRow.deletedAt, null);
    } finally {
      setTestSessionToken(null);
      await db.customer.deleteMany({ where: { clientId: { in: [clientA.id, clientB.id] } } }).catch(() => {});
      await db.user.deleteMany({ where: { id: { in: [staff.id, manager.id, viewer.id, admin.id] } } }).catch(() => {});
      await db.client.deleteMany({ where: { id: { in: [clientA.id, clientB.id] } } }).catch(() => {});
    }
  });
});
