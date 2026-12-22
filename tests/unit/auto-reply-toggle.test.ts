import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { asMode, AUTO_REPLY_OFF_MODE, handleButtonTap, isAutoReplyOff } from "../../src/lib/engine/buttons";
import { runBotEngine } from "../../src/lib/engine/flow-runner";
import { clearAutomationModeCache } from "../../src/lib/provider";

describe("Global Workspace Auto-Reply Master Toggle (Zero DDL)", () => {
  const tag = `artoggle_${Date.now()}`;
  let clientId = "";
  let customerId = "";
  let numberId = "";

  before(async () => {
    const client = await db.client.create({
      data: { name: `AutoReply Test ${tag}`, automationMode: AUTO_REPLY_OFF_MODE },
    });
    clientId = client.id;
    const num = await db.whatsAppNumber.create({
      data: {
        clientId,
        label: "Main",
        phoneNumberId: `pn_${tag}`,
        businessAccountId: `waba_${tag}`,
        displayPhone: "+91 98765 00001",
      },
    });
    numberId = num.id;
    const cust = await db.customer.create({
      data: { clientId, name: "Tester", phone: `91987650${Math.floor(1000 + Math.random() * 8999)}` },
    });
    customerId = cust.id;
  });

  after(async () => {
    await db.customer.deleteMany({ where: { clientId } }).catch(() => {});
    await db.whatsAppNumber.deleteMany({ where: { clientId } }).catch(() => {});
    await db.client.deleteMany({ where: { id: clientId } }).catch(() => {});
  });

  test("isAutoReplyOff recognizes 'off' only and asMode safely falls back to legacy", () => {
    assert.equal(isAutoReplyOff("off"), true);
    assert.equal(isAutoReplyOff("legacy"), false);
    assert.equal(isAutoReplyOff("shadow"), false);
    assert.equal(isAutoReplyOff("engine"), false);
    assert.equal(isAutoReplyOff(null), false);
    assert.equal(asMode("off"), "legacy");
    clearAutomationModeCache(clientId);
  });

  test("handleButtonTap and runBotEngine immediately abort when automationMode is 'off'", async () => {
    const cust = await db.customer.findUniqueOrThrow({ where: { id: customerId } });
    const btnHandled = await handleButtonTap(
      cust,
      { id: `in_${tag}_1`, type: "button", button: { text: "Order now", payload: "tb:order" } },
      { inboundId: `in_${tag}_1`, phoneNumberId: `pn_${tag}`, signed: true },
    );
    assert.equal(btnHandled, false);

    const flowHandled = await runBotEngine(
      { id: cust.id, clientId: cust.clientId, phone: cust.phone, name: cust.name, optedOut: false, tags: [] },
      {
        kind: "text",
        rawType: "text",
        text: "Hi",
        buttonPayload: null,
        media: null,
        location: null,
        flowReply: null,
        providerMessageId: `in_${tag}_2`,
        providerTimestamp: Math.floor(Date.now() / 1000),
        referral: null,
      },
      { signed: true, phoneNumberId: `pn_${tag}` },
    );
    assert.equal(flowHandled, false);
  });

  test("verify webhook route guards legacy assistant, catalogue, and address prompts with autoReplyOff", async () => {
    const fs = await import("node:fs");
    const route = fs.readFileSync("src/app/api/webhook/route.ts", "utf8");
    assert.match(route, /isAutoReplyOff\(/);
    assert.match(route, /!autoReplyOff && !hasActiveFlowSession/);
    assert.match(route, /const skipLegacyAssistant = autoReplyOff \|\|/);
    assert.match(route, /if \(!autoReplyOff\)\s*\{\s*await replyOrdersElsewhere/);
    void numberId;
  });
});
