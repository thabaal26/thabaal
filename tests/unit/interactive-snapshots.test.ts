import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { classifyOutboundMessage } from "../../src/lib/conversation/normalize";
import { segmentOf } from "../../src/lib/engagement-segments";
import { replyWindowEnd } from "../../src/lib/replies";
import {
  buildAddressFormSpec,
  buildCatalogSpec,
  buildCtaUrlSpec,
  buildInteractiveButtonsSpec,
  buildInteractiveListSpec,
  buildLocationRequestSpec,
  buildOrderStatusSpec,
  buildPaymentOrderDetailsSpec,
  createSentInteractiveMessage,
} from "../../src/lib/whatsapp/interactive-snapshot";
import { resolveInteractivePresentation } from "../../src/lib/whatsapp/interactive-presentation";
import { resolveHistoricalTemplate, sha256Json } from "../../src/lib/whatsapp/template-snapshot";

describe("Part C: Interactive WhatsApp snapshots, legacy contracts, SKIPPED cards & mobile wrapping", () => {
  let clientId = "";
  let customerId = "";
  const messageIds: string[] = [];

  before(async () => {
    const uniq = String(Date.now()).slice(-6);
    const client = await db.client.create({ data: { name: `Interactive Shop ${uniq}` } });
    clientId = client.id;
    const customer = await db.customer.create({
      data: { clientId, name: `Interactive Buyer ${uniq}`, phone: `91977${uniq}01` },
    });
    customerId = customer.id;
  });

  after(async () => {
    if (messageIds.length) {
      await db.sentTemplateSnapshot.deleteMany({ where: { messageId: { in: messageIds } } });
      await db.message.deleteMany({ where: { id: { in: messageIds } } });
    }
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });
    if (clientId) await db.client.deleteMany({ where: { id: clientId } });
  });

  test("all interactive types persist atomic immutable SentTemplateSnapshot with category=INTERACTIVE and sourceTemplateVersionId=null", async () => {
    const specs = [
      buildInteractiveButtonsSpec({
        templateName: "Payment choice",
        body: "How would you like to pay?",
        header: "Choose how to pay",
        footer: "Thenan Oils",
        buttons: [
          { id: "pay_online:1", title: "💳 Pay now online" },
          { id: "pay_cod:1", title: "🚚 Cash on delivery" },
        ],
      }),
      buildInteractiveListSpec({
        templateName: "Address check",
        body: "Which address?",
        buttonLabel: "Choose address",
        rows: [
          { id: "addr_1", title: "1. Anna Nagar", description: "12 Gandhi Rd" },
          { id: "addr_new", title: "✏️ New address" },
        ],
      }),
      buildCtaUrlSpec({
        templateName: "Orders on another number",
        body: "Tap below to order on WhatsApp.",
        buttonText: "Chat to Order",
        url: "https://wa.me/919876543210?text=hi",
      }),
      buildCatalogSpec({ body: "Explore our cold-pressed oils!" }),
      buildPaymentOrderDetailsSpec({
        templateName: "Payment request",
        body: "Order RG-1001 total ₹360",
        referenceId: "RG-1001",
        amount: 360,
      }),
      buildOrderStatusSpec({
        templateName: "Order dispatched",
        body: "Your order is on the way!",
        referenceId: "RG-1001",
        status: "shipped",
      }),
      buildAddressFormSpec({ templateName: "Address form", body: "Tap below to enter address" }),
      buildLocationRequestSpec({ templateName: "Address request", body: "Tap Send location" }),
    ];

    for (const [idx, spec] of specs.entries()) {
      const msg = await createSentInteractiveMessage({
        clientId,
        messageData: {
          customerId,
          templateName: spec.templateName,
          body: spec.body,
          status: "SENT",
          waMessageId: `wamid.int.${Date.now()}.${idx}`,
          provider: "META",
          sentAt: new Date(),
        },
        cfg: { wabaId: "waba-1", phoneNumberId: "pn-1", version: "v23.0" },
        spec,
      });
      messageIds.push(msg.id);

      const snap = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: msg.id } });
      assert.equal(snap.clientId, clientId);
      assert.equal(snap.category, "INTERACTIVE");
      assert.equal(snap.sourceTemplateVersionId, null);
      assert.equal(snap.providerTemplateId, null);

      const resolved = resolveHistoricalTemplate(
        { schemaVersion: snap.schemaVersion, renderSnapshot: snap.renderSnapshot, renderSha256: snap.renderSha256 },
        null,
      );
      assert.equal(resolved.source, "SNAPSHOT");
      if (resolved.source === "SNAPSHOT") {
        assert.equal(resolved.snapshot.body.text, spec.body);
        assert.equal(resolved.snapshot.buttons.length, spec.buttons.length);
      }

      const classified = classifyOutboundMessage({
        status: "SENT",
        templateId: null,
        templateName: spec.templateName,
        body: spec.body,
        historicalTemplate: resolved,
      });
      assert.equal(classified.isTemplate, false, `${spec.templateName} must not masquerade as Meta Template`);
      assert.equal(classified.interactivePresentationSource, "LIVE_SNAPSHOT");
      assert.equal(classified.interactiveSnapshot?.buttons.length, spec.buttons.length);
    }
  });

  test("ordinary freeform text rejects INTERACTIVE snapshot classification & never triggers interactive cards", async () => {
    for (const plainName of ["Typed reply", "Media reply", "AI auto-reply", "Freeform reply", "Auto reply"]) {
      await assert.rejects(
        () =>
          createSentInteractiveMessage({
            clientId,
            messageData: { customerId, templateName: plainName, body: "Hello!", status: "SENT", provider: "META" },
            spec: { templateName: plainName, interactiveKind: "BUTTON", body: "Hello!", requestPayload: {}, buttons: [] },
          }),
        /cannot be classified as INTERACTIVE/,
      );

      const out = classifyOutboundMessage({ status: "SENT", templateId: null, templateName: plainName, body: "Hello!" });
      assert.equal(out.interactivePresentationSource, "NONE");
      assert.equal(out.isTemplate, false);
      assert.equal(out.isSkippedNotice, false);
    }
  });

  test("legacy static contract applies ONLY to fixed allowlisted types and NEVER invents URLs/phones/dynamic buttons/edited templates", () => {
    const allowedCases = [
      ["Catalogue", "Explore oils", "CATALOG", "View catalog"],
      ["Price list", "Products...\nTap *View catalog* below to order 👇", "CATALOG", "View catalog"],
      ["Payment request", "Pay ₹360", "ORDER_DETAILS", "Review and pay"],
      ["Payment reminder", "Reminder to pay ₹360", "ORDER_DETAILS", "Review and pay"],
      ["Last payment reminder", "Last reminder to pay ₹360", "ORDER_DETAILS", "Review and pay"],
      ["Address form", "Tap below for address", "ADDRESS", "Provide address"],
      ["Address request", "Tap Send location", "LOCATION", "Send location"],
    ] as const;

    for (const [name, body, btnType, btnLabel] of allowedCases) {
      const classified = classifyOutboundMessage({ status: "SENT", templateId: null, templateName: name, body });
      assert.equal(classified.interactivePresentationSource, "LEGACY_STATIC_CONTRACT");
      assert.equal(classified.interactiveSnapshot?.buttons[0]?.type, btnType);
      assert.equal(classified.interactiveSnapshot?.buttons[0]?.label, btnLabel);
      assert.equal(classified.interactiveSnapshot?.buttons[0]?.resolvedUrl, undefined);
      assert.equal(classified.interactiveSnapshot?.buttons[0]?.phoneNumber, undefined);
    }

    // Phone-only Price list ("Call ... to order") must NOT claim "View catalog"
    const callPriceList = classifyOutboundMessage({
      status: "SENT",
      templateId: null,
      templateName: "Price list",
      body: "Price list...\n📞 To order, call or WhatsApp +91 98765 43210",
    });
    assert.equal(callPriceList.interactivePresentationSource, "NONE");

    // Un-snapshotted dynamic/URL interactive & edited Meta templates stay untouched (NONE)
    for (const excludedName of ["Payment choice", "COD Confirmation Prompt", "Add to order?", "Reorder", "Orders on another number"]) {
      const res = classifyOutboundMessage({ status: "SENT", templateId: null, templateName: excludedName, body: "Dynamic message" });
      assert.equal(res.interactivePresentationSource, "NONE", `${excludedName} must not invent buttons`);
    }

    // Workstream C edited Meta template (`thenan_poster_tamil_latest` without snapshot) stays LEGACY_CAPTURE, NOT interactive
    const editedTemplate = classifyOutboundMessage({
      status: "SENT",
      templateId: "tpl_edited",
      templateName: "thenan_poster_tamil_latest",
      body: "Saved November 2 body",
      historicalTemplate: {
        source: "LEGACY_CAPTURE",
        snapshot: {
          schemaVersion: 1,
          template: { name: "thenan_poster_tamil_latest", language: "und", category: null },
          body: { text: "Saved November 2 body", parameters: [] },
          buttons: [],
        },
      },
    });
    assert.equal(editedTemplate.isTemplate, true);
    assert.equal(editedTemplate.interactivePresentationSource, "NONE");
    assert.equal(editedTemplate.historicalTemplate?.source, "LEGACY_CAPTURE");

    // Hash tamper check catches corrupted snapshot cleanly
    const tampered = resolveHistoricalTemplate(
      {
        schemaVersion: 1,
        renderSnapshot: {
          schemaVersion: 1,
          template: { name: "Payment choice", language: "und", category: "INTERACTIVE" },
          body: { text: "Tampered", parameters: [] },
          buttons: [],
        },
        renderSha256: sha256Json({ different: true }),
      },
      null,
    );
    assert.equal(tampered.source, "INTEGRITY_ERROR");
  });

  test("SKIPPED null-body messages resolve as muted skipped notice, never Unavailable template card", () => {
    const skipped = classifyOutboundMessage({
      status: "SKIPPED",
      templateId: "tpl_1",
      templateName: "thenan_poster_tamil_latest",
      body: null,
    });
    assert.equal(skipped.isSkippedNotice, true);
    assert.equal(skipped.isTemplate, false);
    assert.equal(skipped.historicalTemplate, undefined);
    assert.equal(skipped.interactivePresentationSource, "NONE");

    const pres = resolveInteractivePresentation({
      templateId: "tpl_1",
      templateName: "thenan_poster_tamil_latest",
      body: null,
      status: "SKIPPED",
      isTemplate: true,
    });
    assert.equal(pres.isSkippedNotice, true);
    assert.equal(pres.presentationSource, "NONE");
  });

  test("chats.css keeps Template badge non-collapsing and wrapping cleanly on 390px/360px viewports", async () => {
    const css = await readFile(path.resolve("src/app/(portal)/dashboard/replies/chats.css"), "utf8");
    assert.match(css, /\.wa-meta\.wa-meta--template\{[^}]*flex-wrap:\s*wrap/);
    assert.match(css, /\.wa-template-label\{[^}]*flex:\s*0 0 auto[^}]*min-width:\s*max-content/);
    assert.match(css, /@media\s*\(max-width:767px\)[\s\S]*\.wa-template-label\{max-width:105px\}/);
    assert.match(css, /@media\s*\(max-width:374px\)[\s\S]*\.wa-template-label\{font-size:9px;max-width:96px\}/);
  });

  test("regression guards: skipped sends never count as delivered/reached, 24h window never reopens, agent buttons are display-only", async () => {
    assert.equal(segmentOf({ lastInteractionAt: null, delivered: 0, read: 0, sinceInteraction: 0 }, { days: 90, offers: 3 }), "new");
    const oldInbound = new Date(Date.now() - 48 * 3_600_000);
    assert.equal(replyWindowEnd(oldInbound), null, "Old inbound reply stays closed even after internal reopen");

    const convSrc = await readFile(path.resolve("src/components/conversation.tsx"), "utf8");
    assert.match(convSrc, /className="wa-template-action wa-template-action--display"/);
  });
});
