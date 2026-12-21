import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import crypto from "node:crypto";
import fs from "node:fs";
import { NextRequest } from "next/server";

// Install shim before dynamically importing modules that pull next/navigation
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}

describe("Batches 2-4 Safety Outboxes & Crash Recovery", () => {
  const tag = `safety_${Date.now()}`;
  let db: typeof import("../../src/lib/db").db;
  let createSession: typeof import("../../src/lib/session").createSession;
  let setTestSessionToken: typeof import("../../src/lib/session").setTestSessionToken;
  let uploadChunk: typeof import("../../src/app/api/import/upload/chunk/route").POST;
  let purgeBatchDir: typeof import("../../src/lib/import-storage").purgeBatchDir;
  let resolveOutboundDecision: typeof import("../../src/lib/workspace-guard").resolveOutboundDecision;
  let markAiInFlight: typeof import("../../src/lib/engine/ai-quota").markAiInFlight;
  let reclaimAllExpiredAiLeases: typeof import("../../src/lib/engine/ai-quota").reclaimAllExpiredAiLeases;
  let reserveAiQuota: typeof import("../../src/lib/engine/ai-quota").reserveAiQuota;
  let processBotActionOutbox: typeof import("../../src/lib/engine/flow-runner").processBotActionOutbox;
  let queueSupersededSubscriptionsCancel: typeof import("../../src/lib/razorpay-billing").queueSupersededSubscriptionsCancel;

  let tenantLive = "";
  let tenantDemo = "";
  let tenantSuspended = "";
  let tenantOther = "";
  let managerId = "";
  let otherSenderId = "";
  let customerId = "";

  before(async () => {
    ({ db } = await import("../../src/lib/db"));
    ({ createSession, setTestSessionToken } = await import("../../src/lib/session"));
    ({ POST: uploadChunk } = await import("../../src/app/api/import/upload/chunk/route"));
    ({ purgeBatchDir } = await import("../../src/lib/import-storage"));
    ({ resolveOutboundDecision } = await import("../../src/lib/workspace-guard"));
    ({ markAiInFlight, reclaimAllExpiredAiLeases, reserveAiQuota } = await import("../../src/lib/engine/ai-quota"));
    ({ processBotActionOutbox } = await import("../../src/lib/engine/flow-runner"));
    ({ queueSupersededSubscriptionsCancel } = await import("../../src/lib/razorpay-billing"));

    const cLive = await db.client.create({
      data: { name: `${tag}_LIVE`, workspaceMode: "LIVE_ACTIVE", planRequired: false },
    });
    const cDemo = await db.client.create({
      data: { name: `DEMO_${tag}`, workspaceMode: "DEMO", planRequired: false },
    });
    const cSusp = await db.client.create({
      data: { name: `${tag}_SUSP`, workspaceMode: "SUSPENDED", planRequired: false },
    });
    const cOther = await db.client.create({
      data: { name: `${tag}_OTHER`, workspaceMode: "LIVE_ACTIVE", planRequired: false },
    });
    tenantLive = cLive.id;
    tenantDemo = cDemo.id;
    tenantSuspended = cSusp.id;
    tenantOther = cOther.id;

    const num = await db.whatsAppNumber.create({
      data: {
        clientId: tenantOther,
        label: "Other Main",
        businessAccountId: `waba_${tag}`,
        phoneNumberId: `pnid_${tag}`,
        displayPhone: "+91 90000 00001",
        isDefault: true,
      },
    });
    otherSenderId = num.id;

    const mgr = await db.user.create({
      data: {
        email: `${tag}@example.test`,
        name: "Safety Mgr",
        passwordHash: "unused",
        role: "CLIENT",
        access: "MANAGER",
        clientId: tenantLive,
      },
    });
    managerId = mgr.id;

    const cust = await db.customer.create({
      data: { clientId: tenantLive, name: "Safety Cust", phone: `9198${String(Date.now()).slice(-8)}` },
    });
    customerId = cust.id;
  });

  after(async () => {
    setTestSessionToken?.(null);
    await db?.razorpayRecord.deleteMany({ where: { clientId: { in: [tenantLive, tenantDemo, tenantSuspended, tenantOther] } } }).catch(() => {});
    await db?.user.deleteMany({ where: { id: managerId } }).catch(() => {});
    await db?.client.deleteMany({ where: { id: { in: [tenantLive, tenantDemo, tenantSuspended, tenantOther] } } }).catch(() => {});
  });

  test("1. Out-of-order import chunks never truncate chunk 1 and verify full contiguous receipts before UPLOADED", async () => {
    const token = await createSession(managerId);
    setTestSessionToken(token);

    const payload = Buffer.from("0123456789ABCDEF"); // 16 bytes -> two 8-byte chunks
    const chunk0 = payload.subarray(0, 8);
    const chunk1 = payload.subarray(8, 16);

    const batch = await db.importBatch.create({
      data: {
        clientId: tenantLive,
        userId: managerId,
        idempotencyKey: `ooo_${tag}`,
        optInSource: "store",
        totalFiles: 1,
        status: "UPLOADING",
        files: {
          create: {
            clientId: tenantLive,
            originalFileName: "ooo.csv",
            safeStoredFileName: "ooo.csv",
            fileFormat: "CSV",
            fileSize: payload.length,
            checksum: "",
            storagePath: "",
            status: "PENDING",
          },
        },
      },
      include: { files: true },
    });
    const fileId = batch.files[0].id;

    const sendChunk = async (idx: number, buf: Buffer) => {
      const fd = new FormData();
      fd.append("batchId", batch.id);
      fd.append("fileId", fileId);
      fd.append("chunkIndex", String(idx));
      fd.append("totalChunks", "2");
      fd.append("chunkSize", "8");
      fd.append("chunkChecksum", crypto.createHash("sha256").update(buf).digest("hex"));
      fd.append("chunk", new File([new Uint8Array(buf)], "part.bin"));
      const req = new NextRequest("http://localhost/api/import/upload/chunk", {
        method: "POST",
        headers: { origin: "http://localhost" },
        body: fd,
      });
      return uploadChunk(req);
    };

    try {
      const r1 = await sendChunk(1, chunk1);
      assert.equal(r1.status, 200);
      const j1 = await r1.json();
      assert.equal(j1.fileComplete, false, "Sparse file after chunk 1 alone MUST NOT complete");
      assert.equal(j1.batchComplete, false);

      const rConflict = await sendChunk(1, Buffer.from("ZZZZZZZZ"));
      assert.equal(rConflict.status, 409);

      const r0 = await sendChunk(0, chunk0);
      assert.equal(r0.status, 200);
      const j0 = await r0.json();
      assert.equal(j0.fileComplete, true);
      assert.equal(j0.batchComplete, true);

      const fileRow = await db.importFile.findUniqueOrThrow({ where: { id: fileId } });
      assert.equal(fileRow.status, "UPLOADED");
      assert.equal(fs.readFileSync(fileRow.storagePath).toString(), payload.toString());
    } finally {
      purgeBatchDir(tenantLive, batch.id);
      setTestSessionToken(null);
    }
  });

  test("2. resolveOutboundDecision cleanly separates DEMO (SIMULATED), SUSPENDED (BLOCKED), and foreign sender (BLOCKED)", async () => {
    const demo = await resolveOutboundDecision(tenantDemo, null);
    assert.equal(demo.mode, "SIMULATED");

    const susp = await resolveOutboundDecision(tenantSuspended, null);
    assert.equal(susp.mode, "BLOCKED");

    const foreign = await resolveOutboundDecision(tenantLive, otherSenderId);
    assert.equal(foreign.mode, "BLOCKED");
  });

  test("3. TenantAiReservation crash recovery frees slots without deadlocking and holds token budget for UNKNOWN", async () => {
    const t0 = new Date("2026-12-20T10:00:00Z");
    const tExpired = new Date("2026-12-20T10:05:00Z");

    const r1 = await reserveAiQuota({
      clientId: tenantLive,
      requestKey: `res1_${tag}`,
      estimatedTokens: 500,
      dailyTokenLimit: 1200,
      maxConcurrent: 1,
      leaseMs: 10_000,
      now: t0,
    });
    assert.equal(r1.ok, true);
    if (!r1.ok) return;

    const blocked = await reserveAiQuota({
      clientId: tenantLive,
      requestKey: `res2_${tag}`,
      estimatedTokens: 500,
      dailyTokenLimit: 1200,
      maxConcurrent: 1,
      leaseMs: 10_000,
      now: t0,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.reason, "concurrent_limit");

    const reclaimed1 = await reclaimAllExpiredAiLeases(tExpired);
    assert.ok(reclaimed1.released >= 1);

    const r3 = await reserveAiQuota({
      clientId: tenantLive,
      requestKey: `res3_${tag}`,
      estimatedTokens: 800,
      dailyTokenLimit: 1200,
      maxConcurrent: 1,
      leaseMs: 10_000,
      now: tExpired,
    });
    assert.equal(r3.ok, true);
    if (!r3.ok) return;
    await markAiInFlight(r3.reservation, tExpired);

    const tExpired2 = new Date("2026-12-20T10:10:00Z");
    await reclaimAllExpiredAiLeases(tExpired2);

    const r4 = await reserveAiQuota({
      clientId: tenantLive,
      requestKey: `res4_${tag}`,
      estimatedTokens: 600,
      dailyTokenLimit: 1200,
      maxConcurrent: 1,
      leaseMs: 10_000,
      now: tExpired2,
    });
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.equal(r4.reason, "daily_token_budget");

    const r5 = await reserveAiQuota({
      clientId: tenantLive,
      requestKey: `res5_${tag}`,
      estimatedTokens: 300,
      dailyTokenLimit: 1200,
      maxConcurrent: 1,
      leaseMs: 10_000,
      now: tExpired2,
    });
    assert.equal(r5.ok, true);
  });

  test("4. queueSupersededSubscriptionsCancel sets cycle_end for active and immediate for pending/authenticated", async () => {
    const subActive = `sub_act_${tag}`;
    const subAuth = `sub_auth_${tag}`;
    const subDone = `sub_done_${tag}`;
    await db.razorpayRecord.createMany({
      data: [
        { kind: "subscription", rzpId: subActive, purpose: "plan", clientId: tenantLive, amountPaise: 119900, status: "active" },
        { kind: "subscription", rzpId: subAuth, purpose: "plan", clientId: tenantLive, amountPaise: 119900, status: "authenticated" },
        { kind: "subscription", rzpId: subDone, purpose: "plan", clientId: tenantLive, amountPaise: 119900, status: "cancelled", cancelStatus: "CANCELLED" },
      ],
    });

    const n = await queueSupersededSubscriptionsCancel(tenantLive, "plan", `order_${tag}`, "Paid one-time");
    assert.equal(n, 2);

    const a = await db.razorpayRecord.findUniqueOrThrow({ where: { rzpId: subActive } });
    const b = await db.razorpayRecord.findUniqueOrThrow({ where: { rzpId: subAuth } });
    const c = await db.razorpayRecord.findUniqueOrThrow({ where: { rzpId: subDone } });
    assert.equal(a.cancelStatus, "CANCEL_REQUESTED");
    assert.equal(a.cancelMode, "cycle_end");
    assert.equal(b.cancelStatus, "CANCEL_REQUESTED");
    assert.equal(b.cancelMode, "immediate");
    assert.equal(c.cancelStatus, "CANCELLED");
  });

  test("5. Stale DISPATCHING BotActionOutbox rows move to UNKNOWN and are never blindly retried", async () => {
    const pastLease = new Date(Date.now() - 60_000);
    const outbox = await db.botActionOutbox.create({
      data: {
        clientId: tenantLive,
        jobId: `job_${tag}`,
        conversationId: `conv_${tag}`,
        customerId,
        sessionId: `sess_${tag}`,
        flowId: `flow_${tag}`,
        flowVersion: 1,
        nodeId: "n1",
        actionIndex: 0,
        actionKind: "text",
        payload: { action: { kind: "text", text: "hi", label: "Bot" } },
        idempotencyKey: `idem_outbox_${tag}`,
        status: "DISPATCHING",
        leaseUntil: pastLease,
      },
    });
    const res = await processBotActionOutbox(new Date(), 10);
    assert.ok(res.unknown >= 1);
    const after = await db.botActionOutbox.findUniqueOrThrow({ where: { id: outbox.id } });
    assert.equal(after.status, "UNKNOWN");
  });
});
