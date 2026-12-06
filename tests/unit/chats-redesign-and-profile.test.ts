import test from "node:test";
import assert from "node:assert/strict";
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
});
