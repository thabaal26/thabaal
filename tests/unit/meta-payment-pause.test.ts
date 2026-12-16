import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, beforeEach, describe, test } from "node:test";
import type { NextRequest } from "next/server";
import { db } from "../../src/lib/db";
import { runDueCampaigns, startRun } from "../../src/lib/dispatcher";
import {
  classifyMetaAccountIssue,
  completeCampaignRunSafely,
  countPaymentRecoverableMessages,
  decodeAttemptCallbackData,
  encodeAttemptCallbackData,
  getActiveMetaPaymentPauses,
  META_HOLD_UNTIL_RESUME,
  META_PAYMENT_PAUSE_REASON,
} from "../../src/lib/meta-payment";
import { classifyMetaDeliveryError } from "../../src/lib/whatsapp/error-policy";

describe("Meta WABA payment pause, recovery, canary, and attempt isolation", () => {
  const APP_SECRET = process.env.META_APP_SECRET || "test-meta-app-secret";
  const ts = Date.now();
  const suffix = String(ts).slice(-5);

  let clientAId = "";
  let clientBId = "";
  let managerAId = "";
  let numWabaAId = "";
  let numWabaBId = "";
  let numTenantBId = "";
  let tplWabaAId = "";
  let tplWabaBId = "";
  let tplTenantBId = "";

  const WABA_A = `waba-pay-a-${ts}`;
  const WABA_B = `waba-pay-b-${ts}`;
  const WABA_TENANT_B = `waba-pay-tb-${ts}`;
  const PNID_A = `pnid-pay-a-${ts}`;
  const PNID_B = `pnid-pay-b-${ts}`;
  const PNID_TENANT_B = `pnid-pay-tb-${ts}`;

  const realFetch = globalThis.fetch;
  let createSession!: (userId: string) => Promise<string>;
  let setTestSessionToken!: (token: string | null) => void;
  let resumeMetaPaymentCampaign!: (id: string, opts?: { confirmed?: boolean; runId?: string }) => Promise<{ ok: boolean; message?: string }>;
  let toggleCampaign!: (id: string, active: boolean) => Promise<{ ok: boolean; message?: string }>;
  let webhookPost!: (req: NextRequest) => Promise<Response>;

  // Dynamic fake Meta behavior controlled per test
  let mockHealthBehavior: (wabaId: string) => { status: number; body: Record<string, unknown> } = () => ({
    status: 200,
    body: {
      id: WABA_A,
      health_status: { can_send_message: "AVAILABLE", entities: [] },
    },
  });
  let mockSendBehavior: (to: string, payload: Record<string, unknown>) => { status: number; body: Record<string, unknown> } = () => ({
    status: 200,
    body: { messages: [{ id: `wamid.ok.${++wamidSeq}` }] },
  });

  let wamidSeq = 0;
  const fetchCalls: { url: string; method: string; body: Record<string, unknown> | null }[] = [];

  function signPayload(raw: string, secret = APP_SECRET) {
    return "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
  }

  async function postMetaWebhook(payload: Record<string, unknown>) {
    const raw = JSON.stringify(payload);
    const req = new Request("http://localhost:3000/api/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-hub-signature-256": signPayload(raw),
      },
      body: raw,
    }) as unknown as NextRequest;
    const res = await webhookPost(req);
    assert.equal(res.status, 200, "Webhook must acknowledge 200");
  }

  const createdCustomerIds: string[] = [];
  let phoneCounter = 100;
  async function mkCustomer(clientId: string, name: string, tag: string) {
    const num = `9199${suffix}${String(++phoneCounter).padStart(4, "0")}`;
    const c = await db.customer.create({
      data: {
        clientId,
        name,
        phone: num,
        tags: [tag],
        optInAt: new Date("2026-01-01T00:00:00Z"),
        optInSource: "Store Buyer (Paper Order)",
      },
    });
    createdCustomerIds.push(c.id);
    return c;
  }

  before(async () => {
    const sessionMod = await import("../../src/lib/session");
    createSession = sessionMod.createSession;
    setTestSessionToken = sessionMod.setTestSessionToken;

    const campActions = await import("../../src/app/(portal)/dashboard/actions/campaigns");
    resumeMetaPaymentCampaign = campActions.resumeMetaPaymentCampaign;
    toggleCampaign = campActions.toggleCampaign;

    const webhookMod = await import("../../src/app/api/webhook/route");
    webhookPost = webhookMod.POST;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      const parsedBody = init?.body && typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      fetchCalls.push({ url, method, body: parsedBody });

      if (url.includes("health_status")) {
        const wabaMatch = url.match(/\/([^/?]+)\?fields=/);
        const waba = decodeURIComponent(wabaMatch?.[1] ?? "");
        const r = mockHealthBehavior(waba);
        return new Response(JSON.stringify(r.body), {
          status: r.status,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.endsWith("/messages")) {
        const to = String(parsedBody?.to ?? "");
        const r = mockSendBehavior(to, parsedBody ?? {});
        return new Response(JSON.stringify(r.body), {
          status: r.status,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.endsWith("/media")) {
        return new Response(JSON.stringify({ id: "media-test-1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    await db.setting.upsert({ where: { id: 1 }, update: { provider: "META" }, create: { id: 1, provider: "META" } });

    const clientA = await db.client.create({
      data: {
        name: `PayPause Medical A ${ts}`,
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
        name: `PayPause Shop B ${ts}`,
        waToken: "token-b",
        billingMode: "direct",
        workspaceMode: "LIVE_ACTIVE",
        quietFrom: null,
        quietTo: null,
        marketingGapHours: 0,
      },
    });
    clientBId = clientB.id;

    const mgr = await db.user.create({
      data: {
        email: `paypause_mgr_${ts}@test.local`,
        name: "Owner A",
        passwordHash: "hash",
        role: "CLIENT",
        access: "MANAGER",
        clientId: clientAId,
      },
    });
    managerAId = mgr.id;

    numWabaAId = (
      await db.whatsAppNumber.create({
        data: {
          clientId: clientAId,
          label: "Main WABA-A",
          phoneNumberId: PNID_A,
          businessAccountId: WABA_A,
          token: "token-waba-a",
          isDefault: true,
          messagingTier: "TIER_2K",
          qualityRating: "GREEN",
        },
      })
    ).id;

    numWabaBId = (
      await db.whatsAppNumber.create({
        data: {
          clientId: clientAId,
          label: "Second WABA-B",
          phoneNumberId: PNID_B,
          businessAccountId: WABA_B,
          token: "token-waba-b",
          isDefault: false,
          messagingTier: "TIER_2K",
          qualityRating: "GREEN",
        },
      })
    ).id;

    numTenantBId = (
      await db.whatsAppNumber.create({
        data: {
          clientId: clientBId,
          label: "Tenant B Main",
          phoneNumberId: PNID_TENANT_B,
          businessAccountId: WABA_TENANT_B,
          token: "token-tb",
          isDefault: true,
          messagingTier: "TIER_2K",
          qualityRating: "GREEN",
        },
      })
    ).id;

    tplWabaAId = (
      await db.template.create({
        data: {
          clientId: clientAId,
          businessAccountId: WABA_A,
          name: `promo_a_${ts}`,
          category: "MARKETING",
          status: "APPROVED",
          language: "en",
          headerType: "NONE",
          body: "Refill reminder v1",
          buttons: [],
        },
      })
    ).id;

    tplWabaBId = (
      await db.template.create({
        data: {
          clientId: clientAId,
          businessAccountId: WABA_B,
          name: `promo_b_${ts}`,
          category: "MARKETING",
          status: "APPROVED",
          language: "en",
          headerType: "NONE",
          body: "Secondary WABA notice",
          buttons: [],
        },
      })
    ).id;

    tplTenantBId = (
      await db.template.create({
        data: {
          clientId: clientBId,
          businessAccountId: WABA_TENANT_B,
          name: `promo_tb_${ts}`,
          category: "MARKETING",
          status: "APPROVED",
          language: "en",
          headerType: "NONE",
          body: "Tenant B offer",
          buttons: [],
        },
      })
    ).id;
  });

  beforeEach(() => {
    fetchCalls.length = 0;
    mockHealthBehavior = (wabaId) => ({
      status: 200,
      body: { id: wabaId, health_status: { can_send_message: "AVAILABLE", entities: [] } },
    });
    mockSendBehavior = () => ({
      status: 200,
      body: { messages: [{ id: `wamid.ok.${++wamidSeq}` }] },
    });
  });

  after(async () => {
    setTestSessionToken(null);
    globalThis.fetch = realFetch;
    for (const cid of [clientAId, clientBId].filter(Boolean)) {
      await db.messageDeliveryAttempt.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.sentTemplateSnapshot.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.message.deleteMany({ where: { customer: { clientId: cid } } }).catch(() => {});
      await db.campaignRun.deleteMany({ where: { campaign: { clientId: cid } } }).catch(() => {});
      await db.campaign.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.template.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.customer.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.whatsAppNumber.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.user.deleteMany({ where: { clientId: cid } }).catch(() => {});
      await db.client.delete({ where: { id: cid } }).catch(() => {});
    }
  });

  test("1. Pure classifiers strictly distinguish Meta billing (131042/141006) from Business Verification (141010) and round-trip att: callbacks", () => {
    assert.equal(classifyMetaAccountIssue(131042), "PAYMENT_ELIGIBILITY");
    assert.equal(classifyMetaAccountIssue(141006), "PAYMENT_ELIGIBILITY");
    assert.equal(classifyMetaAccountIssue(141010), "BUSINESS_VERIFICATION");
    assert.equal(classifyMetaAccountIssue(131048), "ACCOUNT_RESTRICTED");

    const p131042 = classifyMetaDeliveryError(131042);
    assert.equal(p131042.action, "PAUSE_PAYMENT");
    assert.equal(p131042.retryAllowed, true);

    const encoded = encodeAttemptCallbackData("cmatt_test_987");
    assert.equal(encoded, "att:cmatt_test_987");
    assert.deepEqual(decodeAttemptCallbackData(encoded), { kind: "attempt", attemptId: "cmatt_test_987" });
    assert.deepEqual(decodeAttemptCallbackData("cmmsg_legacy_123"), { kind: "message", messageId: "cmmsg_legacy_123" });
    assert.equal(decodeAttemptCallbackData("   "), null);
  });

  test("2. Pre-batch health check pauses WABA on 131042 with 0 sends & preserves weekly schedule, while 141010 uses WAITING_CONNECTION", async () => {
    const tag1 = `pre-pay-${ts}`;
    const c1 = await mkCustomer(clientAId, "PrePay 1", tag1);
    const tpl1 = await db.template.findUniqueOrThrow({ where: { id: tplWabaAId } });

    const campPay = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "PreCheck Billing",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "10:00",
        runAt: new Date("2098-05-01T05:00:00Z"),
        nextRunAt: null,
        active: false,
        audienceTag: tag1,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runPay = await startRun({ ...campPay, template: tpl1 }, new Date("2098-05-01T05:00:00Z"), { allowResend: true });
    assert.equal(c1.id.length > 0, true);

    // Mock WABA-A BLOCKED with 131042 so processRun pauses runPay before sending anything
    mockHealthBehavior = () => ({
      status: 200,
      body: {
        id: WABA_A,
        health_status: {
          can_send_message: "BLOCKED",
          entities: [{ entity_type: "WABA", can_send_message: "BLOCKED", errors: [{ error_code: 131042, error_description: "Payment method issue" }] }],
        },
      },
    });

    const tick1 = await runDueCampaigns(new Date(), 20_000, [clientAId]);
    assert.equal(tick1.sent, 0);
    assert.equal(fetchCalls.filter((f) => f.url.endsWith("/messages")).length, 0, "Zero messages sent when pre-batch health check detects 131042");

    const updatedPayRun = await db.campaignRun.findUniqueOrThrow({ where: { id: runPay.id } });
    assert.equal(updatedPayRun.status, "WAITING_FUNDS");
    assert.equal(updatedPayRun.pauseReason, META_PAYMENT_PAUSE_REASON);
    assert.equal(updatedPayRun.pausedErrorCode, 131042);
    assert.equal(updatedPayRun.pausedWabaId, WABA_A);
    assert.equal(updatedPayRun.nextBatchAt?.toISOString(), META_HOLD_UNTIL_RESUME.toISOString());

    // Now create a due weekly campaign on the same WABA: startDueCampaigns must defer it WITHOUT advancing nextRunAt
    const weeklyDue = new Date(Date.now() - 60_000);
    const campWeekly = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Weekly Preserved",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "WEEKLY",
        daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
        sendTime: "10:00",
        nextRunAt: weeklyDue,
        active: true,
        audienceTag: tag1,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });

    await runDueCampaigns(new Date(), 20_000, [clientAId]);
    const weeklyCheck = await db.campaign.findUniqueOrThrow({ where: { id: campWeekly.id } });
    assert.equal(weeklyCheck.nextRunAt?.getTime(), weeklyDue.getTime(), "Weekly nextRunAt must NOT advance during WABA payment pause");
    assert.equal(await db.campaignRun.count({ where: { campaignId: campWeekly.id } }), 0, "Weekly campaign must not queue runs while WABA is paused");

    // Disable weekly camp and clean up paused runs before testing 141010 verification separation
    await db.campaign.update({ where: { id: campWeekly.id }, data: { active: false, nextRunAt: null } });
    await db.campaignRun.updateMany({
      where: { campaign: { clientId: clientAId }, status: { not: "COMPLETED" } },
      data: { status: "CANCELLED", pauseReason: null, pausedAt: null, completedAt: new Date() },
    });

    const campVerify = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "PreCheck Verification 141010",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "10:00",
        runAt: new Date("2098-05-02T05:00:00Z"),
        nextRunAt: null,
        active: false,
        audienceTag: tag1,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runVerify = await startRun({ ...campVerify, template: tpl1 }, new Date("2098-05-02T05:00:00Z"), { allowResend: true });

    mockHealthBehavior = () => ({
      status: 200,
      body: {
        id: WABA_A,
        health_status: {
          can_send_message: "BLOCKED",
          entities: [{ entity_type: "BUSINESS", can_send_message: "BLOCKED", errors: [{ error_code: 141010, error_description: "Business verification required" }] }],
        },
      },
    });

    await runDueCampaigns(new Date(), 20_000, [clientAId]);
    const verifyRunAfter = await db.campaignRun.findUniqueOrThrow({ where: { id: runVerify.id } });
    assert.equal(verifyRunAfter.status, "WAITING_CONNECTION");
    assert.equal(verifyRunAfter.pauseReason, null, "141010 Business Verification must NOT be tagged as META_PAYMENT");

    await db.campaignRun.update({ where: { id: runVerify.id }, data: { status: "CANCELLED", completedAt: new Date() } });
  });

  test("3. Sync 131042 immediately stops batch, pauses sibling WABA-A runs, isolates WABA-B & Tenant B, blocks wallet wakeup & unconfirmed resume", async () => {
    const tagA = `sync-a-${ts}`;
    const tagB = `sync-b-${ts}`;
    const tagTB = `sync-tb-${ts}`;

    for (let i = 0; i < 15; i++) await mkCustomer(clientAId, `SyncA ${i}`, tagA);
    await mkCustomer(clientAId, "MultiWabaB 1", tagB);
    await mkCustomer(clientBId, "TenantB 1", tagTB);

    const tplA = await db.template.findUniqueOrThrow({ where: { id: tplWabaAId } });
    const tplB = await db.template.findUniqueOrThrow({ where: { id: tplWabaBId } });
    const tplTB = await db.template.findUniqueOrThrow({ where: { id: tplTenantBId } });

    const campA1 = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Sync Primary WABA-A",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "11:00",
        runAt: new Date("2098-06-01T05:00:00Z"),
        active: false,
        audienceTag: tagA,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runA1 = await startRun({ ...campA1, template: tplA }, new Date("2098-06-01T05:00:00Z"), { allowResend: true });

    // Future-scheduled sibling on WABA-A (already RUNNING waiting for batch)
    const campA2 = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Sync Sibling WABA-A",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "12:00",
        runAt: new Date("2098-06-01T06:00:00Z"),
        active: false,
        audienceTag: tagA,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runA2 = await startRun({ ...campA2, template: tplA }, new Date("2098-06-01T06:00:00Z"), { allowResend: true });
    await db.campaignRun.update({ where: { id: runA2.id }, data: { nextBatchAt: new Date(Date.now() + 600_000) } });

    // Multi-WABA campaign on WABA-B belonging to SAME tenant Client A
    const campWabaB = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Healthy WABA-B Same Tenant",
        templateId: tplWabaBId,
        senderId: numWabaBId,
        scheduleType: "ONCE",
        sendTime: "11:00",
        runAt: new Date("2098-06-01T05:00:00Z"),
        active: false,
        audienceTag: tagB,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runWabaB = await startRun({ ...campWabaB, template: tplB }, new Date("2098-06-01T05:00:00Z"), { allowResend: true });
    await db.campaignRun.update({ where: { id: runWabaB.id }, data: { nextBatchAt: new Date(Date.now() + 600_000) } });

    // Unrelated Tenant B campaign
    const campTB = await db.campaign.create({
      data: {
        clientId: clientBId,
        name: "Tenant B Campaign",
        templateId: tplTenantBId,
        senderId: numTenantBId,
        scheduleType: "ONCE",
        sendTime: "11:00",
        runAt: new Date("2098-06-01T05:00:00Z"),
        active: false,
        audienceTag: tagTB,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const runTB = await startRun({ ...campTB, template: tplTB }, new Date("2098-06-01T05:00:00Z"), { allowResend: true });

    // Inject synchronous 131042 error for WABA-A customers, while Tenant B succeeds
    mockSendBehavior = (_to, payload) => {
      const tName = (payload.template as { name?: string } | undefined)?.name;
      if (tName?.startsWith("promo_a_")) {
        return {
          status: 400,
          body: {
            error: {
              message: "Business eligibility payment issue",
              code: 131042,
              fbtrace_id: "trace_sync_131042",
            },
          },
        };
      }
      return { status: 200, body: { messages: [{ id: `wamid.tb.${++wamidSeq}` }] } };
    };

    // Only run due runs cleanly
    await runDueCampaigns(new Date(), 25_000, [clientAId, clientBId]);

    const a1After = await db.campaignRun.findUniqueOrThrow({ where: { id: runA1.id } });
    const a2After = await db.campaignRun.findUniqueOrThrow({ where: { id: runA2.id } });
    const bAfter = await db.campaignRun.findUniqueOrThrow({ where: { id: runWabaB.id } });
    const tbAfter = await db.campaignRun.findUniqueOrThrow({ where: { id: runTB.id } });

    assert.equal(a1After.status, "WAITING_FUNDS");
    assert.equal(a1After.pauseReason, META_PAYMENT_PAUSE_REASON);
    assert.equal(a1After.pausedWabaId, WABA_A);
    assert.ok(a1After.pausedAt, "pausedAt stamped");

    assert.equal(a2After.status, "WAITING_FUNDS", "Sibling run on WABA-A must also be paused");
    assert.equal(a2After.pauseReason, META_PAYMENT_PAUSE_REASON);

    assert.equal(bAfter.status, "RUNNING", "WABA-B on same tenant must stay isolated and unaffected");
    assert.equal(bAfter.pauseReason, null);
    assert.equal(tbAfter.status, "COMPLETED", "Tenant B completed cleanly unaffected");

    const queuedLeft = await db.message.count({ where: { runId: runA1.id, status: "QUEUED" } });
    const failed131042 = await db.message.count({ where: { runId: runA1.id, status: "FAILED", errorCode: 131042 } });
    assert.ok(failed131042 >= 1 && failed131042 <= 10);
    assert.ok(queuedLeft >= 5, "Remaining batch messages stayed QUEUED instead of failing whole batch");

    const attFailed = await db.messageDeliveryAttempt.findFirst({
      where: { clientId: clientAId, message: { runId: runA1.id }, status: "FAILED" },
    });
    assert.equal(attFailed?.errorCode, 131042);
    assert.equal(attFailed?.fbtraceId, "trace_sync_131042");

    // Verify legacy wallet wake-up query excludes META_PAYMENT runs
    const woken = await db.campaignRun.updateMany({
      where: { status: "WAITING_FUNDS", pauseReason: null, campaign: { clientId: clientAId } },
      data: { nextBatchAt: new Date() },
    });
    assert.equal(woken.count, 0, "Wallet recharge wakeup filter must never touch META_PAYMENT runs");

    // Verify UI pause feed lists both WABA-A runs
    const pausesFeed = await getActiveMetaPaymentPauses(clientAId);
    assert.equal(pausesFeed.some((p) => p.runId === runA1.id), true);
    assert.equal(pausesFeed.some((p) => p.runId === runA2.id), true);

    // Verify unconfirmed resume and toggleCampaign bypass are refused
    setTestSessionToken(await createSession(managerAId));
    const toggleBypass = await toggleCampaign(campA1.id, true);
    assert.equal(toggleBypass.ok, false);
    const unconfirmed = await resumeMetaPaymentCampaign(campA1.id, { confirmed: false });
    assert.equal(unconfirmed.ok, false);

    // Verify BLOCKED WABA health still refuses confirmed resume
    mockHealthBehavior = () => ({
      status: 200,
      body: {
        id: WABA_A,
        health_status: {
          can_send_message: "BLOCKED",
          entities: [{ entity_type: "WABA", can_send_message: "BLOCKED", errors: [{ error_code: 131042 }] }],
        },
      },
    });
    const blockedResume = await resumeMetaPaymentCampaign(campA1.id, { confirmed: true });
    assert.equal(blockedResume.ok, false);
    assert.match(blockedResume.message ?? "", /billing|eligibility|AVAILABLE/i);

    // Cleanup WABA-A pause state for subsequent isolated test
    await db.campaignRun.updateMany({
      where: { id: { in: [runA1.id, runA2.id, runWabaB.id] } },
      data: { status: "CANCELLED", pauseReason: null, pausedAt: null, completedAt: new Date() },
    });
  });

  test("4. Async 131042 webhook reopens COMPLETED run, recovery preserves immutable SentTemplateSnapshot, runs 1-msg canary, keeps 1 bubble & blocks stale wamid replay", async () => {
    const tag = `async-rec-${ts}`;
    const cFail = await mkCustomer(clientAId, "AsyncFail Recip", tag);
    const cQueue1 = await mkCustomer(clientAId, "Queued Recip 1", tag);
    const cQueue2 = await mkCustomer(clientAId, "Queued Recip 2", tag);
    assert.ok(cQueue1 && cQueue2);

    const tpl = await db.template.findUniqueOrThrow({ where: { id: tplWabaAId } });
    const camp = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Async Recovery Arumugam Simulation",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "14:00",
        runAt: new Date("2098-07-01T05:00:00Z"),
        active: false,
        audienceTag: tag,
        batchSize: 1, // send 1 synchronously first, leaving 2 QUEUED or test 1-msg COMPLETED
        intervalMinutes: 15,
      },
    });

    // Test Case 4A: Run sends 1 msg synchronously (200 OK), then batch leaves 2 in WAITING/completed simulation:
    // Actually simulate 1-recipient COMPLETED run to prove async webhook reopens COMPLETED -> WAITING_FUNDS!
    const tagSolo = `async-solo-${ts}`;
    await db.customer.update({ where: { id: cFail.id }, data: { tags: [tag, tagSolo] } });
    const soloCamp = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Solo Async Completed Run",
        templateId: tplWabaAId,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "14:05",
        runAt: new Date("2098-07-01T05:05:00Z"),
        active: false,
        audienceTag: tagSolo,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });
    const soloRun = await startRun({ ...soloCamp, template: tpl }, new Date("2098-07-01T05:05:00Z"), { allowResend: true });

    let capturedAttCallback = "";
    const wamidFirst = `wamid.async.first.${ts}`;
    mockSendBehavior = (_to, payload) => {
      capturedAttCallback = String(payload.biz_opaque_callback_data ?? "");
      return { status: 200, body: { messages: [{ id: wamidFirst }] } };
    };

    await runDueCampaigns(new Date(), 20_000, [clientAId]);
    assert.ok(capturedAttCallback.startsWith("att:"), `Expected att:<id> callback payload, got: ${capturedAttCallback}`);

    const afterSync = await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } });
    assert.equal(afterSync.status, "COMPLETED", "Sync 200 OK marked single-recipient run COMPLETED");

    const origMsg = await db.message.findFirstOrThrow({ where: { runId: soloRun.id, customerId: cFail.id } });
    const origSnap = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: origMsg.id } });

    // Deliver delayed Meta 131042 failure webhook
    await postMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_A,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "919000000000", phone_number_id: PNID_A },
                statuses: [
                  {
                    id: wamidFirst,
                    status: "failed",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: cFail.phone,
                    biz_opaque_callback_data: capturedAttCallback,
                    errors: [
                      {
                        code: 131042,
                        title: "Business eligibility payment issue",
                        error_data: { details: "There was an issue with your payment method." },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const reopenedRun = await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } });
    assert.equal(reopenedRun.status, "WAITING_FUNDS", "Async 131042 webhook must reopen COMPLETED run into WAITING_FUNDS");
    assert.equal(reopenedRun.pauseReason, META_PAYMENT_PAUSE_REASON);
    assert.equal(reopenedRun.completedAt, null);

    // completeCampaignRunSafely race check: MUST NOT overwrite WAITING_FUNDS with COMPLETED!
    const raceComplete = await completeCampaignRunSafely(soloRun.id, clientAId, WABA_A);
    assert.equal(raceComplete.completed, false);
    assert.equal((await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } })).status, "WAITING_FUNDS");

    // Verify recoverable count before adding extra queued recipients to same run
    const recMapBefore = await countPaymentRecoverableMessages([soloRun.id]);
    assert.equal(recMapBefore.get(soloRun.id), 1);

    // Add 2 extra queued rows to soloRun so we verify 1-message controlled canary + settle window
    await db.message.createMany({
      data: [
        { runId: soloRun.id, customerId: cQueue1.id, templateId: tplWabaAId, templateName: tpl.name, status: "QUEUED" },
        { runId: soloRun.id, customerId: cQueue2.id, templateId: tplWabaAId, templateName: tpl.name, status: "QUEUED" },
      ],
    });
    await db.campaignRun.update({ where: { id: soloRun.id }, data: { total: 3 } });

    // Owner fixed Meta billing: WABA health is AVAILABLE
    const wamidRetry = `wamid.retry.canary.${ts}`;
    let retryCallbacks: string[] = [];
    let sendCallsCount = 0;
    mockSendBehavior = (_to, payload) => {
      sendCallsCount++;
      const cb = String(payload.biz_opaque_callback_data ?? "");
      retryCallbacks.push(cb);
      return {
        status: 200,
        body: { messages: [{ id: sendCallsCount === 1 ? wamidRetry : `wamid.rest.${++wamidSeq}` }] },
      };
    };

    setTestSessionToken(await createSession(managerAId));
    const resumeRes = await resumeMetaPaymentCampaign(soloCamp.id, { confirmed: true, runId: soloRun.id });
    assert.equal(resumeRes.ok, true, `Expected resume ok, got: ${resumeRes.message}`);
    assert.equal(sendCallsCount, 1, "Controlled recovery canary MUST send only 1 message initially");

    const runAfterCanary = await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } });
    assert.equal(runAfterCanary.status, "RUNNING");
    assert.equal(runAfterCanary.pauseReason, null);
    assert.ok(
      runAfterCanary.nextBatchAt && runAfterCanary.nextBatchAt.getTime() > Date.now() + 9_000,
      "Next batch must be delayed by settle window after canary",
    );

    // Single logical Message row for cFail (1 bubble in Chats, immutable SentTemplateSnapshot!)
    const cFailMsgs = await db.message.findMany({ where: { runId: soloRun.id, customerId: cFail.id } });
    assert.equal(cFailMsgs.length, 1, "Chats must see 1 logical Message row per recipient");
    assert.equal(cFailMsgs[0].id, origMsg.id, "Same Message.id reused cleanly when template unchanged");
    assert.equal(cFailMsgs[0].status, "SENT");
    assert.equal(cFailMsgs[0].waMessageId, wamidRetry);

    const snapAfter = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: origMsg.id } });
    assert.equal(snapAfter.id, origSnap.id, "SentTemplateSnapshot id must stay 100% immutable");
    assert.equal(snapAfter.renderSha256, origSnap.renderSha256, "SentTemplateSnapshot renderSha256 unchanged");

    // Attempt ledger check: Attempt 1 FAILED (wamidFirst), Attempt 2 ACCEPTED (wamidRetry)
    const attempts = await db.messageDeliveryAttempt.findMany({
      where: { messageId: origMsg.id },
      orderBy: { attemptNumber: "asc" },
    });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].attemptNumber, 1);
    assert.equal(attempts[0].status, "FAILED");
    assert.equal(attempts[0].providerMessageId, wamidFirst);
    assert.equal(attempts[1].attemptNumber, 2);
    assert.equal(attempts[1].status, "ACCEPTED");
    assert.equal(attempts[1].providerMessageId, wamidRetry);
    assert.notEqual(retryCallbacks[0], capturedAttCallback, "Retry attempt uses a distinct attempt callback id");

    // Stale wamidFirst delayed webhook arrives AFTER Attempt #2 succeeded: MUST NOT downgrade Message or re-pause!
    await postMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_A,
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "919000000000", phone_number_id: PNID_A },
                statuses: [
                  {
                    id: wamidFirst,
                    status: "failed",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: cFail.phone,
                    biz_opaque_callback_data: capturedAttCallback,
                    errors: [{ code: 131042, title: "Late duplicate webhook from attempt 1" }],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    const msgAfterStale = await db.message.findUniqueOrThrow({ where: { id: origMsg.id } });
    const runAfterStale = await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } });
    assert.equal(msgAfterStale.status, "SENT", "Stale wamidFirst callback must NOT overwrite Attempt 2 SENT state");
    assert.equal(msgAfterStale.waMessageId, wamidRetry);
    assert.equal(runAfterStale.status, "RUNNING", "Stale wamidFirst callback must NOT re-pause the resumed campaign");
    assert.equal(runAfterStale.pauseReason, null);

    // Advance nextBatchAt past settle delay and drain remaining queued recipients
    await db.campaignRun.update({ where: { id: soloRun.id }, data: { nextBatchAt: new Date(Date.now() - 1000) } });
    const restRes = await runDueCampaigns(new Date(), 20_000, [clientAId]);
    assert.equal(restRes.sent, 2);

    const finalSoloRun = await db.campaignRun.findUniqueOrThrow({ where: { id: soloRun.id } });
    assert.equal(finalSoloRun.status, "COMPLETED");
    assert.equal((await countPaymentRecoverableMessages([soloRun.id])).size, 0);
    assert.equal((await getActiveMetaPaymentPauses(clientAId)).length, 0);

    // Avoid unused camp variable lint notice
    await db.campaign.delete({ where: { id: camp.id } });
  });

  test("5. Template edited before resume creates replacement Message & leaves historical SentTemplateSnapshot 100% immutable", async () => {
    const tagEdit = `tpl-edit-${ts}`;
    const cEdit = await mkCustomer(clientAId, "EditedTpl Cust", tagEdit);

    const tpl = await db.template.create({
      data: {
        clientId: clientAId,
        businessAccountId: WABA_A,
        name: `edited_tpl_${ts}`,
        category: "MARKETING",
        status: "APPROVED",
        language: "en",
        headerType: "NONE",
        body: "Original text v1",
        buttons: [],
      },
    });

    const camp = await db.campaign.create({
      data: {
        clientId: clientAId,
        name: "Template Edited Recovery",
        templateId: tpl.id,
        senderId: numWabaAId,
        scheduleType: "ONCE",
        sendTime: "15:00",
        runAt: new Date("2098-08-01T05:00:00Z"),
        active: false,
        audienceTag: tagEdit,
        batchSize: 50,
        intervalMinutes: 15,
      },
    });

    const run = await startRun({ ...camp, template: tpl }, new Date("2098-08-01T05:00:00Z"), { allowResend: true });
    await runDueCampaigns(new Date(), 20_000, [clientAId]);

    const origMsg = await db.message.findFirstOrThrow({ where: { runId: run.id, customerId: cEdit.id } });
    const origSnap = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: origMsg.id } });

    // Simulate async 131042 webhook
    await postMetaWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: WABA_A,
          changes: [
            {
              field: "messages",
              value: {
                statuses: [
                  {
                    id: origMsg.waMessageId!,
                    status: "failed",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    recipient_id: cEdit.phone,
                    errors: [{ code: 131042, title: "Payment method problem" }],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    // Now edit template body BEFORE merchant resumes!
    await db.template.update({
      where: { id: tpl.id },
      data: { body: "Updated text v2 after edit" },
    });

    setTestSessionToken(await createSession(managerAId));
    const res = await resumeMetaPaymentCampaign(camp.id, { confirmed: true, runId: run.id });
    assert.equal(res.ok, true);

    const allMsgs = await db.message.findMany({ where: { runId: run.id, customerId: cEdit.id }, orderBy: { createdAt: "asc" } });
    assert.equal(allMsgs.length, 2, "Superseded failed row preserved as SKIPPED; fresh Message created for edited template");
    assert.equal(allMsgs[0].id, origMsg.id);
    assert.equal(allMsgs[0].status, "SKIPPED");
    assert.equal(allMsgs[1].status, "SENT");
    assert.equal(allMsgs[1].body, "Updated text v2 after edit");

    const origSnapAfter = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: origMsg.id } });
    assert.equal(origSnapAfter.renderSha256, origSnap.renderSha256, "Historical snapshot stays untouched");

    const newSnap = await db.sentTemplateSnapshot.findUniqueOrThrow({ where: { messageId: allMsgs[1].id } });
    assert.notEqual(newSnap.renderSha256, origSnap.renderSha256);
  });
});
