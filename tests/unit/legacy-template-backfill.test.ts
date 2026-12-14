import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  classifyBackfillCandidate,
  matchesHistoricalTemplateBody,
  resolveHistoricalTemplateBody,
  type HistoricalMessageInput,
  type HistoricalTemplateInput,
} from "../../src/lib/whatsapp/legacy-template-backfill";
import { resolveHistoricalTemplate, sha256Json } from "../../src/lib/whatsapp/template-snapshot";

function makeTemplate(overrides: Partial<HistoricalTemplateInput> = {}): HistoricalTemplateInput {
  return {
    id: "tpl_1",
    clientId: "client_1",
    metaId: "meta_1",
    name: "shevest_summit_early_bird_2026",
    language: "en",
    category: "MARKETING",
    headerType: "IMAGE",
    headerText: null,
    headerMediaUrl: "/api/upload/shevest_summit_2026_header.jpg",
    body: "Join Shevest Summit 2026 in Chennai.",
    footer: null,
    buttons: [{ type: "URL", text: "Book your seat", url: "https://shevest.zohobackstage.in/Shevest2026" }],
    updatedAt: new Date("2026-11-16T14:37:49.581Z"),
    ...overrides,
  };
}

function makeMessage(overrides: Partial<HistoricalMessageInput> = {}): HistoricalMessageInput {
  return {
    id: "msg_1",
    customerClientId: "client_1",
    templateId: "tpl_1",
    templateName: "shevest_summit_early_bird_2026",
    body: "Join Shevest Summit 2026 in Chennai.",
    sentAt: new Date("2026-11-17T08:00:00.000Z"),
    status: "READ",
    hasExistingSnapshot: false,
    wabaId: "waba_1",
    phoneNumberId: "pnid_1",
    ...overrides,
  };
}

test("Historical template backfill integrity", async (t) => {
  await t.test("1. preserves exact static message bodies", () => {
    const res = classifyBackfillCandidate({
      message: makeMessage(),
      template: makeTemplate(),
      mediaAvailable: true,
    });
    assert.equal(res.eligible, true);
    if (res.eligible) {
      assert.equal(res.matchMethod, "EXACT_BODY");
      assert.equal(res.prepared.renderSnapshot.body.text, "Join Shevest Summit 2026 in Chennai.");
      assert.equal(
        res.prepared.renderSnapshot.header?.media?.storageKey,
        "https://www.thabaal.in/api/upload/shevest_summit_2026_header.jpg",
      );
      assert.equal(res.prepared.renderSnapshot.buttons[0].label, "Book your seat");
      assert.equal(res.prepared.renderSnapshot.provenance?.kind, "LEGACY_TEMPLATE_BACKFILL");
    }
  });

  await t.test("2. strips only the exact double-newline footer suffix & preserves separate footer", () => {
    const tpl = makeTemplate({
      name: "new_template_finforte",
      body: "You take care of everyone.",
      footer: "Reply STOP to unsubscribe",
    });
    const originalMsgBody = "You take care of everyone.\n\nReply STOP to unsubscribe";
    const msg = makeMessage({ body: originalMsgBody, templateName: tpl.name });

    const res = classifyBackfillCandidate({
      message: msg,
      template: tpl,
      mediaAvailable: true,
    });
    assert.equal(res.eligible, true);
    if (res.eligible) {
      assert.equal(res.matchMethod, "BODY_WITH_APPENDED_FOOTER");
      assert.equal(res.prepared.renderSnapshot.body.text, "You take care of everyone.");
      assert.equal(res.prepared.renderSnapshot.footer?.text, "Reply STOP to unsubscribe");
      // Never modifies caller's Message.body string
      assert.equal(msg.body, originalMsgBody);
    }
  });

  await t.test("3. resolves parameterized body plus appended footer cleanly without swallowing footer into variable", () => {
    const tpl = makeTemplate({
      name: "thenan_brand_intro",
      body: "Hello {{1}},\n\nPure cold pressed oils from Thenan.",
      footer: "Thenan Oils | Chekku cold pressed since 2018",
    });
    const msg = makeMessage({
      templateName: tpl.name,
      body: "Hello Ravi,\n\nPure cold pressed oils from Thenan.\n\nThenan Oils | Chekku cold pressed since 2018",
    });

    const res = classifyBackfillCandidate({
      message: msg,
      template: tpl,
      mediaAvailable: true,
    });
    assert.equal(res.eligible, true);
    if (res.eligible) {
      assert.equal(res.matchMethod, "BODY_WITH_APPENDED_FOOTER");
      assert.equal(res.prepared.renderSnapshot.body.text, "Hello Ravi,\n\nPure cold pressed oils from Thenan.");
      assert.equal(res.prepared.renderSnapshot.footer?.text, "Thenan Oils | Chekku cold pressed since 2018");
      assert.deepEqual(res.prepared.renderSnapshot.body.parameters, [
        { index: 1, type: "text", resolvedValue: "Ravi" },
      ]);
    }
  });

  await t.test("4. rejects footer-like text when surrounding body does not match & never trims single newline", () => {
    const singleNewline = resolveHistoricalTemplateBody(
      "You take care of everyone.",
      "You take care of everyone.\nReply STOP to unsubscribe",
      "Reply STOP to unsubscribe",
    );
    assert.equal(singleNewline.matched, false);

    const changedBody = resolveHistoricalTemplateBody(
      "You take care of everyone.",
      "Different promotional text.\n\nReply STOP to unsubscribe",
      "Reply STOP to unsubscribe",
    );
    assert.equal(changedBody.matched, false);
  });

  await t.test("5. preserves parameterized text-only order templates", () => {
    const tpl = makeTemplate({
      name: "thenan_order_confirmation",
      category: "UTILITY",
      headerType: "NONE",
      headerMediaUrl: null,
      body: "Hello {{1}}, order {{2}} total {{3}}.",
      footer: "Thenan Oils | Established 2018",
      buttons: [],
    });
    const msg = makeMessage({
      templateName: tpl.name,
      body: "Hello Kanchana, order 1 x Oil total ₹400.00.",
    });

    const res = classifyBackfillCandidate({ message: msg, template: tpl, mediaAvailable: false });
    assert.equal(res.eligible, true);
    if (res.eligible) {
      assert.equal(res.matchMethod, "EXACT_BODY");
      assert.equal(res.mediaDisposition, "NONE");
      assert.equal(res.prepared.renderSnapshot.header, undefined);
      assert.equal(res.prepared.renderSnapshot.body.text, "Hello Kanchana, order 1 x Oil total ₹400.00.");
      assert.equal(res.prepared.renderSnapshot.footer?.text, "Thenan Oils | Established 2018");
    }
  });

  await t.test("6. excludes templates edited at or after sentAt", () => {
    const editedAfter = classifyBackfillCandidate({
      message: makeMessage({ sentAt: new Date("2026-11-15T12:00:00.000Z") }),
      template: makeTemplate({ updatedAt: new Date("2026-11-16T14:37:49.581Z") }),
      mediaAvailable: true,
    });
    assert.deepEqual(editedAfter, { eligible: false, reason: "TEMPLATE_UPDATED_AT_OR_AFTER_SEND" });

    const exactEqual = classifyBackfillCandidate({
      message: makeMessage({ sentAt: new Date("2026-11-16T14:37:49.581Z") }),
      template: makeTemplate({ updatedAt: new Date("2026-11-16T14:37:49.581Z") }),
      mediaAvailable: true,
    });
    assert.deepEqual(exactEqual, { eligible: false, reason: "TEMPLATE_UPDATED_AT_OR_AFTER_SEND" });
  });

  await t.test("7. excludes messages without sentAt, tenant mismatches, and existing snapshots", () => {
    assert.deepEqual(
      classifyBackfillCandidate({
        message: makeMessage({ sentAt: null, status: "SKIPPED" }),
        template: makeTemplate(),
        mediaAvailable: true,
      }),
      { eligible: false, reason: "MISSING_SENT_AT" },
    );

    assert.deepEqual(
      classifyBackfillCandidate({
        message: makeMessage({ customerClientId: "other_client" }),
        template: makeTemplate({ clientId: "client_1" }),
        mediaAvailable: true,
      }),
      { eligible: false, reason: "TENANT_MISMATCH" },
    );

    assert.deepEqual(
      classifyBackfillCandidate({
        message: makeMessage({ hasExistingSnapshot: true }),
        template: makeTemplate(),
        mediaAvailable: true,
      }),
      { eligible: false, reason: "ALREADY_SNAPSHOTTED" },
    );
  });

  await t.test("8. omits missing media while keeping IMAGE header identity and verified buttons", () => {
    const tpl = makeTemplate({
      name: "thenan_products_en",
      headerMediaUrl: "https://www.thabaal.in/api/upload/284c75827ab02253db0b0014.jpg",
      buttons: [
        { type: "PHONE_NUMBER", text: "Call to Order", phone: "+918925390439" },
        { type: "QUICK_REPLY", text: "View Price List" },
      ],
    });
    const res = classifyBackfillCandidate({
      message: makeMessage({ templateName: tpl.name }),
      template: tpl,
      mediaAvailable: false,
    });
    assert.equal(res.eligible, true);
    if (res.eligible) {
      assert.equal(res.mediaDisposition, "MISSING_AT_BACKFILL");
      assert.equal(res.prepared.renderSnapshot.header?.kind, "IMAGE");
      assert.equal(res.prepared.renderSnapshot.header?.media, undefined);
      assert.equal(res.prepared.renderSnapshot.provenance?.mediaDisposition, "MISSING_AT_BACKFILL");
      assert.equal(res.prepared.renderSnapshot.buttons.length, 2);
      assert.equal(res.prepared.renderSnapshot.buttons[0].phoneNumber, "+918925390439");
    }
  });

  await t.test("9. rejects ambiguous adjacent placeholders & inconsistent repeated tokens", () => {
    assert.equal(matchesHistoricalTemplateBody("Hi {{1}}{{2}}", "Hi AliceBob").matched, false);
    assert.equal(
      matchesHistoricalTemplateBody("Hi {{1}}, confirm {{1}}", "Hi Alice, confirm Bob").matched,
      false,
    );
    assert.equal(
      matchesHistoricalTemplateBody("Hi {{1}}, confirm {{1}}", "Hi Alice, confirm Alice").matched,
      true,
    );
  });

  await t.test("10. SHA-256 verification succeeds via resolveHistoricalTemplate and detects tampering", () => {
    const res = classifyBackfillCandidate({
      message: makeMessage(),
      template: makeTemplate(),
      mediaAvailable: true,
    });
    assert.equal(res.eligible, true);
    if (!res.eligible) return;

    const ok = resolveHistoricalTemplate(
      {
        schemaVersion: 1,
        renderSnapshot: res.prepared.renderSnapshot,
        renderSha256: res.renderSha256,
      },
      null,
    );
    assert.equal(ok.source, "SNAPSHOT");

    const tampered = resolveHistoricalTemplate(
      {
        schemaVersion: 1,
        renderSnapshot: {
          ...res.prepared.renderSnapshot,
          body: { text: "Tampered body", parameters: [] },
        },
        renderSha256: res.renderSha256,
      },
      null,
    );
    assert.equal(tampered.source, "INTEGRITY_ERROR");
  });

  await t.test("11. UI removes developer inline disclaimer, handles 404 onError, and gates info icon strictly to legacy provenance", () => {
    const convSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/conversation.tsx"),
      "utf8",
    );
    assert.ok(!convSource.includes("Sent before template snapshot archive"));
    assert.ok(convSource.includes("HistoricalTemplateImage"));
    assert.ok(convSource.includes("onError={() => setFailedUrl(src)}"));
    assert.ok(convSource.includes("MISSING_AT_BACKFILL"));
    assert.ok(convSource.includes("wa-history-info"));
    assert.ok(convSource.includes("LEGACY_TEMPLATE_BACKFILL"));
  });

  await t.test("12. CSS provides flush promotional card rules and multi-viewport ratio-adaptive sizing without empty bars or cropping", () => {
    const cssSource = fs.readFileSync(
      path.resolve(process.cwd(), "src/app/(portal)/dashboard/replies/chats.css"),
      "utf8",
    );
    assert.ok(cssSource.includes(".wa-b--template"));
    assert.ok(cssSource.includes(".wa-template-media-fallback"));
    assert.ok(cssSource.includes(".wa-history-info"));
    assert.ok(cssSource.includes(".wa-template-media img{display:block;width:100%;height:auto"));
    assert.ok(cssSource.includes("--tpl-img-ratio"));
    assert.ok(cssSource.includes("@media (min-width:1800px)"));
    assert.ok(cssSource.includes("@media (max-width:374px)"));
  });

  await t.test("13. resolveHistoricalTemplate deterministically preserves sha256Json parity across re-runs", () => {
    const a = classifyBackfillCandidate({
      message: makeMessage(),
      template: makeTemplate(),
      mediaAvailable: true,
    });
    const b = classifyBackfillCandidate({
      message: makeMessage(),
      template: makeTemplate(),
      mediaAvailable: true,
    });
    assert.equal(a.eligible && b.eligible, true);
    if (a.eligible && b.eligible) {
      assert.equal(a.renderSha256, b.renderSha256);
      assert.equal(a.definitionSha256, sha256Json(b.prepared.templateDefinition));
    }
  });
});
