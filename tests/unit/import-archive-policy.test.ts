// Tests the permanent archived-customer reconciliation, policy handling, idempotency,
// deterministic intra-file deduplication, consent/archive preservation, and reserved-key stripping.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, describe, test } from "node:test";
import Excel from "exceljs";
import { db } from "../../src/lib/db";
import {
  commitImportBatch,
  getImportBatchReconciliation,
  normalizeArchivedPolicy,
  stageImportFile,
} from "../../src/lib/import-engine";
import { fieldKey, readFields, RESERVED_FIELD_KEYS } from "../../src/lib/custom-fields";

const NAME_A = "Import Archive Policy Tenant A";
const NAME_B = "Import Archive Policy Tenant B";
let tenantA: { id: string };
let tenantB: { id: string };

async function makeBatch(clientId: string, opts: { overwriteNames?: boolean; overwriteAreas?: boolean; defaultTags?: string[] } = {}) {
  return db.importBatch.create({
    data: {
      clientId,
      userId: "policy-test-user",
      idempotencyKey: `arch_policy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      optInSource: "New Spreadsheet Upload",
      defaultTags: opts.defaultTags ?? [],
      overwriteNames: opts.overwriteNames ?? false,
      overwriteAreas: opts.overwriteAreas ?? false,
      status: "STAGED",
      files: {
        create: {
          clientId,
          originalFileName: "reupload.xlsx",
          safeStoredFileName: "reupload.xlsx",
          fileFormat: "XLSX",
          fileSize: 1024,
          checksum: "chk",
          storagePath: "/tmp/reupload.xlsx",
          status: "UPLOADED",
        },
      },
    },
    include: { files: true },
  });
}

async function cleanupTenants() {
  const clients = await db.client.findMany({ where: { name: { in: [NAME_A, NAME_B] } }, select: { id: true } });
  const ids = clients.map((c) => c.id);
  if (!ids.length) return;
  await db.importStagingRecord.deleteMany({ where: { clientId: { in: ids } } }).catch(() => {});
  await db.importBatch.deleteMany({ where: { clientId: { in: ids } } }).catch(() => {});
  await db.order.deleteMany({ where: { clientId: { in: ids } } }).catch(() => {});
  await db.customer.deleteMany({ where: { clientId: { in: ids } } }).catch(() => {});
  await db.client.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
}

before(async () => {
  await cleanupTenants();
  tenantA = await db.client.create({ data: { name: NAME_A, homeCity: "Madurai" } });
  tenantB = await db.client.create({ data: { name: NAME_B, homeCity: "Chennai" } });
});

after(async () => {
  await cleanupTenants();
});

describe("Archived customer import policy & reconciliation", () => {
  test("normalizeArchivedPolicy defaults empty to KEEP_ARCHIVED and rejects invalid values", () => {
    assert.equal(normalizeArchivedPolicy(undefined), "KEEP_ARCHIVED");
    assert.equal(normalizeArchivedPolicy(null), "KEEP_ARCHIVED");
    assert.equal(normalizeArchivedPolicy(""), "KEEP_ARCHIVED");
    assert.equal(normalizeArchivedPolicy("KEEP_ARCHIVED"), "KEEP_ARCHIVED");
    assert.equal(normalizeArchivedPolicy("RESTORE_AND_UPDATE"), "RESTORE_AND_UPDATE");
    assert.equal(normalizeArchivedPolicy("SKIP_ARCHIVED"), "SKIP_ARCHIVED");
    assert.equal(normalizeArchivedPolicy("AUTO_RESTORE_ALL"), null);
    assert.equal(normalizeArchivedPolicy(123), null);
  });

  test("RESERVED_FIELD_KEYS blocks snake_case consent and archive columns", () => {
    for (const raw of ["opted_out", "opt_in_source", "opt_in_at", "deleted_at", "deleted_by", "delete_reason", "chat_archived_at", "automation"]) {
      const k = fieldKey(raw);
      assert.ok(RESERVED_FIELD_KEYS.has(k), `Expected ${k} to be reserved`);
    }
    const filtered = readFields([
      { key: "opted_out", label: "Opted Out", type: "text", on: "customer" },
      { key: "deleted_at", label: "Deleted At", type: "text", on: "customer" },
      { key: "chat_archived_at", label: "Chat Archived", type: "text", on: "customer" },
      { key: "store_branch", label: "Store Branch", type: "text", on: "customer" },
    ]);
    assert.deepEqual(filtered.map((f) => f.key), ["store_branch"]);
  });

  test("reconciliation reports unique-phone counts & overlapping subsets accurately with masked phones", async () => {
    const oldDate = new Date("2026-11-01T10:00:00Z");
    const active = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919111100001",
        name: "Active Person",
        chatArchivedAt: oldDate,
      },
    });
    const archivedOptOutAndUnreach = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919111100002",
        name: "Archived Risky",
        deletedAt: new Date("2026-12-20T08:00:00Z"),
        deletedBy: "mgr",
        deleteReason: "cleanup",
        optedOut: true,
        unreachable: true,
        chatArchivedAt: oldDate,
      },
    });
    const archivedClean = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919111100003",
        name: "Archived Clean",
        deletedAt: new Date("2026-12-20T09:00:00Z"),
      },
    });
    // Also create a customer in tenantB sharing a phone to confirm strict tenant isolation
    await db.customer.create({
      data: {
        clientId: tenantB.id,
        phone: "919111100004",
        name: "Tenant B Row",
        deletedAt: new Date("2026-12-20T09:00:00Z"),
      },
    });

    const batch = await makeBatch(tenantA.id);
    const fid = batch.files[0].id;
    await db.importStagingRecord.createMany({
      data: [
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 2, sourceIdentity: `${fid}:S:2`, normalizedPhone: active.phone, name: "Active Person", tags: ["t1"], classification: "VALID_SINGLE_EXISTING" },
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 3, sourceIdentity: `${fid}:S:3`, normalizedPhone: archivedOptOutAndUnreach.phone, name: "Archived Risky", tags: ["t1"], classification: "VALID_SINGLE_EXISTING" },
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 4, sourceIdentity: `${fid}:S:4`, normalizedPhone: archivedClean.phone, name: "Archived Clean", tags: ["t1"], classification: "VALID_SINGLE_EXISTING" },
        // Duplicate of archivedClean with different location -> counted in duplicatePhoneRows & duplicateConflictRows
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 5, sourceIdentity: `${fid}:S:5`, normalizedPhone: archivedClean.phone, name: "Archived Clean", location: "Anna Nagar", tags: ["t2"], classification: "INTRA_FILE_DUPLICATE" },
        // Fresh for tenantA even though it exists archived in tenantB!
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 6, sourceIdentity: `${fid}:S:6`, normalizedPhone: "919111100004", name: "New For A", tags: ["t1"], classification: "VALID_SINGLE_NEW" },
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 7, sourceIdentity: `${fid}:S:7`, normalizedPhone: null, name: "Bad", tags: [], classification: "INVALID_RECORD" },
      ],
    });

    const rec = await getImportBatchReconciliation(batch.id, tenantA.id);
    assert.equal(rec.totalRows, 6);
    assert.equal(rec.uniqueValidPhones, 4);
    assert.equal(rec.newCount, 1);
    assert.equal(rec.activeExistingCount, 1);
    assert.equal(rec.archivedExistingCount, 2);
    assert.equal(rec.invalidRows, 1);
    assert.equal(rec.duplicatePhoneRows, 1);
    assert.equal(rec.archivedOptedOutCount, 1);
    assert.equal(rec.archivedUnreachableCount, 1);
    assert.equal(rec.archivedChatCount, 1);
    assert.equal(rec.activeChatArchivedCount, 1);
    assert.equal(rec.archivedSamples.length, 2);
    assert.ok(rec.archivedSamples.every((s) => s.maskedPhone.includes("•") && !s.maskedPhone.includes("9191111")));
  });

  test("KEEP_ARCHIVED (default) updates tags safely without clearing deletedAt or consent", async () => {
    const cust = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919222200001",
        name: "Keep Archived Person",
        tags: ["old-tag"],
        deletedAt: new Date("2026-12-19T12:00:00Z"),
        deletedBy: "owner",
        deleteReason: "manual",
        optedOut: true,
        optInSource: "Original POS",
      },
    });
    const batch = await makeBatch(tenantA.id);
    const fid = batch.files[0].id;
    await db.importStagingRecord.create({
      data: {
        batchId: batch.id,
        fileId: fid,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${fid}:S:2`,
        normalizedPhone: cust.phone,
        name: "Keep Archived Person",
        tags: ["DIABETIC"],
        extra: { opted_out: "false", deleted_at: "", store: "VP" },
        classification: "VALID_SINGLE_EXISTING",
      },
    });

    const res = await commitImportBatch(batch.id, tenantA.id);
    assert.equal(res.archivedPolicy, "KEEP_ARCHIVED");
    assert.equal(res.committedUpdated, 1);
    assert.equal(res.keptArchivedCount, 1);
    assert.equal(res.restoredCount, 0);
    assert.equal(res.skippedArchivedCount, 0);
    assert.equal(res.optedOutPreservedCount, 1);

    const after = await db.customer.findUniqueOrThrow({ where: { id: cust.id } });
    assert.ok(after.deletedAt !== null, "KEEP_ARCHIVED must preserve deletedAt");
    assert.equal(after.deletedBy, "owner");
    assert.equal(after.deleteReason, "manual");
    assert.equal(after.optedOut, true);
    assert.equal(after.optInSource, "Original POS");
    assert.deepEqual(after.tags.sort(), ["DIABETIC", "old-tag"].sort());
    assert.deepEqual(after.extra, { store: "VP" }, "Reserved keys must be stripped from extra JSONB");
  });

  test("RESTORE_AND_UPDATE clears ONLY deletedAt/deletedBy/deleteReason and preserves opt-out, unreachable, consent, chatArchived, orders & snapshots", async () => {
    const optInAt = new Date("2026-02-01T00:00:00Z");
    const chatArchivedAt = new Date("2026-05-01T00:00:00Z");
    const cust = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919222200002",
        name: "Restore Protected Person",
        tags: ["store-1"],
        deletedAt: new Date("2026-12-20T08:00:00Z"),
        deletedBy: "owner",
        deleteReason: "bulk_cleanup",
        optedOut: true,
        unreachable: true,
        optInSource: "Shop Counter",
        optInAt,
        chatArchivedAt,
        chatArchivedBy: "mgr",
        chatArchiveLabel: "resolved",
        extra: { automation: { paused: true }, city_code: "MDU" },
      },
    });
    const order = await db.order.create({
      data: {
        clientId: tenantA.id,
        customerId: cust.id,
        items: [{ name: "Oil 1L", qty: 1, price: 300 }],
        total: 300,
        status: "PAID",
      },
    });

    const batch = await makeBatch(tenantA.id);
    const fid = batch.files[0].id;
    await db.importStagingRecord.create({
      data: {
        batchId: batch.id,
        fileId: fid,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${fid}:S:2`,
        normalizedPhone: cust.phone,
        name: "Restore Protected Person",
        tags: ["DIABETIC"],
        extra: { automation: { paused: false }, opted_out: "false", branch: "JP" },
        classification: "VALID_SINGLE_EXISTING",
      },
    });

    const res = await commitImportBatch(batch.id, tenantA.id, {
      archivedPolicy: "RESTORE_AND_UPDATE",
      actorUserId: "admin-1",
    });
    assert.equal(res.archivedPolicy, "RESTORE_AND_UPDATE");
    assert.equal(res.restoredCount, 1);
    assert.equal(res.optedOutPreservedCount, 1);
    assert.equal(res.unreachablePreservedCount, 1);
    assert.ok(Array.isArray(res.restoredRecords) && res.restoredRecords.length === 1);
    assert.equal(res.restoredRecords![0].customerId, cust.id);
    assert.equal(res.restoredRecords![0].previousDeletedBy, "owner");
    assert.equal(res.restoredRecords![0].previousDeleteReason, "bulk_cleanup");
    assert.equal(res.restoredRecords![0].preservedOptedOut, true);
    assert.equal(res.restoredRecords![0].preservedUnreachable, true);
    assert.equal(res.restoredRecords![0].preservedChatArchived, true);
    assert.ok(res.restoredRecords![0].previousDeletedAt !== null);

    // Durable copy persisted on ImportBatch.commitSummary
    const storedBatch = await db.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
    const storedJson = storedBatch.commitSummary as { restoredRecords?: Array<{ customerId: string; previousDeleteReason: string }> };
    assert.equal(storedJson.restoredRecords?.[0]?.customerId, cust.id);
    assert.equal(storedJson.restoredRecords?.[0]?.previousDeleteReason, "bulk_cleanup");

    const after = await db.customer.findUniqueOrThrow({ where: { id: cust.id } });
    assert.equal(after.deletedAt, null);
    assert.equal(after.deletedBy, null);
    assert.equal(after.deleteReason, null);
    assert.equal(after.optedOut, true, "optedOut must stay true after restore");
    assert.equal(after.unreachable, true, "unreachable must stay true after restore");
    assert.equal(after.optInSource, "Shop Counter");
    assert.equal(after.optInAt?.toISOString(), optInAt.toISOString());
    assert.equal(after.chatArchivedAt?.toISOString(), chatArchivedAt.toISOString());
    assert.equal(after.chatArchivedBy, "mgr");
    assert.equal(after.chatArchiveLabel, "resolved");
    assert.deepEqual(after.tags.sort(), ["DIABETIC", "store-1"].sort());
    assert.deepEqual(after.extra, { automation: { paused: true }, city_code: "MDU", branch: "JP" });

    const orderAfter = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(orderAfter.status, "PAID");
    assert.equal(orderAfter.total, 300);

    // Idempotent duplicate commit returns stored summary without re-running mutation
    await db.customer.update({ where: { id: cust.id }, data: { tags: ["after-commit-tag"] } });
    const replay = await commitImportBatch(batch.id, tenantA.id, { archivedPolicy: "KEEP_ARCHIVED" });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.archivedPolicy, "RESTORE_AND_UPDATE");
    assert.equal(replay.restoredCount, 1);
    const afterReplay = await db.customer.findUniqueOrThrow({ where: { id: cust.id } });
    assert.deepEqual(afterReplay.tags, ["after-commit-tag"], "Idempotent replay must not re-merge tags");
  });

  test("SKIP_ARCHIVED leaves archived records untouched while updating active and inserting new", async () => {
    const oldUpdatedAt = new Date("2026-10-01T00:00:00Z");
    const archived = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919222200003",
        name: "Untouched Archived",
        tags: ["orig"],
        deletedAt: new Date("2026-12-20T07:00:00Z"),
      },
    });
    await db.$executeRaw`UPDATE "Customer" SET "updatedAt" = ${oldUpdatedAt} WHERE "id" = ${archived.id}`;
    const archBefore = await db.customer.findUniqueOrThrow({ where: { id: archived.id } });
    const active = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919222200004",
        name: "Active To Update",
        tags: ["orig"],
      },
    });

    const batch = await makeBatch(tenantA.id);
    const fid = batch.files[0].id;
    await db.importStagingRecord.createMany({
      data: [
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 2, sourceIdentity: `${fid}:S:2`, normalizedPhone: archived.phone, name: "Overwrite Attempt", tags: ["new-tag"], classification: "VALID_SINGLE_EXISTING" },
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 3, sourceIdentity: `${fid}:S:3`, normalizedPhone: active.phone, name: "Active To Update", tags: ["new-tag"], classification: "VALID_SINGLE_EXISTING" },
        { batchId: batch.id, fileId: fid, clientId: tenantA.id, sourceRowNumber: 4, sourceIdentity: `${fid}:S:4`, normalizedPhone: "919222200005", name: "Brand New", tags: ["new-tag"], classification: "VALID_SINGLE_NEW" },
      ],
    });

    const res = await commitImportBatch(batch.id, tenantA.id, { archivedPolicy: "SKIP_ARCHIVED" });
    assert.equal(res.committedNew, 1);
    assert.equal(res.committedUpdated, 1);
    assert.equal(res.activeUpdatedCount, 1);
    assert.equal(res.skippedArchivedCount, 1);
    assert.equal(res.restoredCount, 0);

    const archAfter = await db.customer.findUniqueOrThrow({ where: { id: archived.id } });
    assert.ok(archAfter.deletedAt !== null);
    assert.deepEqual(archAfter.tags, ["orig"], "SKIP_ARCHIVED must not touch archived tags");
    assert.equal(archAfter.updatedAt.toISOString(), archBefore.updatedAt.toISOString());

    const actAfter = await db.customer.findUniqueOrThrow({ where: { id: active.id } });
    assert.deepEqual(actAfter.tags.sort(), ["new-tag", "orig"].sort());
  });

  test("commit revalidates live deletedAt state if customer was archived AFTER staging/review", async () => {
    const cust = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919222200006",
        name: "Mid Review Archive",
        tags: ["initial"],
      },
    });
    const batch = await makeBatch(tenantA.id);
    const fid = batch.files[0].id;
    await db.importStagingRecord.create({
      data: {
        batchId: batch.id,
        fileId: fid,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${fid}:S:2`,
        normalizedPhone: cust.phone,
        name: "Mid Review Archive",
        tags: ["later-tag"],
        classification: "VALID_SINGLE_EXISTING",
      },
    });

    // Archive customer AFTER staging, BEFORE commit!
    await db.customer.update({
      where: { id: cust.id },
      data: { deletedAt: new Date("2026-12-21T09:00:00Z"), deletedBy: "other-mgr" },
    });

    const res = await commitImportBatch(batch.id, tenantA.id, { archivedPolicy: "SKIP_ARCHIVED" });
    assert.equal(res.skippedArchivedCount, 1, "Must recheck live deletedAt inside commit transaction");
    assert.equal(res.committedUpdated, 0);
    const after = await db.customer.findUniqueOrThrow({ where: { id: cust.id } });
    assert.deepEqual(after.tags, ["initial"]);
  });

  test("duplicate phones inside same Excel deterministically merge to 1 customer with unioned tags and earliest non-empty fields", async () => {
    const tmpXlsx = path.join(os.tmpdir(), `dup_merge_${Date.now()}.xlsx`);
    const wb = new Excel.Workbook();
    const ws = wb.addWorksheet("Contacts");
    ws.addRow(["Phone", "Name", "Area", "Tags"]);
    ws.addRow(["9876500111", "", "KK Nagar", "DIABETIC"]);
    ws.addRow(["+91 98765 00111", "Karthik S", "Anna Nagar", "VIP"]);
    await wb.xlsx.writeFile(tmpXlsx);

    const batch = await makeBatch(tenantA.id, { defaultTags: ["DEC-UPLOAD"] });
    try {
      const stageRes = await stageImportFile(
        batch.id,
        batch.files[0].id,
        tenantA.id,
        tmpXlsx,
        "XLSX",
        0,
        { phone: 0, name: 1, location: 2, tags: 3 },
        ["DEC-UPLOAD"],
        "Contacts"
      );
      assert.equal(stageRes.total, 2);
      assert.equal(stageRes.valid, 1);

      const batchStaged = await db.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
      assert.equal(batchStaged.intraFileDups, 1);

      const commitRes = await commitImportBatch(batch.id, tenantA.id);
      assert.equal(commitRes.committedNew, 1);
      assert.equal(commitRes.committedUpdated, 0, "Newly inserted customer must NOT be re-updated or double-counted");
      assert.equal(commitRes.duplicatePhoneRows, 1);

      const created = await db.customer.findUniqueOrThrow({
        where: { clientId_phone: { clientId: tenantA.id, phone: "919876500111" } },
      });
      assert.equal(created.name, "Karthik S", "Earliest non-empty non-placeholder name must win");
      assert.equal(created.location, "KK Nagar", "Earliest non-empty location must win deterministically");
      assert.deepEqual(created.tags.sort(), ["DEC-UPLOAD", "DIABETIC", "VIP"].sort());
    } finally {
      if (fs.existsSync(tmpXlsx)) fs.unlinkSync(tmpXlsx);
    }
  });

  test("rejects invalid archivedPolicy and cross-tenant commit", async () => {
    const batch = await makeBatch(tenantA.id);
    await assert.rejects(
      () => commitImportBatch(batch.id, tenantA.id, { archivedPolicy: "INVALID" as never }),
      /Invalid archivedPolicy/
    );
    await assert.rejects(
      () => commitImportBatch(batch.id, tenantB.id, { archivedPolicy: "RESTORE_AND_UPDATE" }),
      /Batch not found or unauthorized/
    );
  });

  test("concurrent two-batch commit for the same brand-new phone serializes via advisory lock and merges both tags", async () => {
    const sharedNewPhone = "919333300099";
    const batch1 = await makeBatch(tenantA.id);
    const batch2 = await makeBatch(tenantA.id);
    await db.importStagingRecord.create({
      data: {
        batchId: batch1.id,
        fileId: batch1.files[0].id,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${batch1.files[0].id}:S:2`,
        normalizedPhone: sharedNewPhone,
        name: "Race Person",
        tags: ["BATCH-ONE"],
        classification: "VALID_SINGLE_NEW",
      },
    });
    await db.importStagingRecord.create({
      data: {
        batchId: batch2.id,
        fileId: batch2.files[0].id,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${batch2.files[0].id}:S:2`,
        normalizedPhone: sharedNewPhone,
        name: "Race Person",
        tags: ["BATCH-TWO"],
        classification: "VALID_SINGLE_NEW",
      },
    });

    const [r1, r2] = await Promise.all([
      commitImportBatch(batch1.id, tenantA.id),
      commitImportBatch(batch2.id, tenantA.id),
    ]);
    assert.equal(r1.committedNew + r2.committedNew, 1, "Exactly one batch must insert the new phone");
    assert.equal(r1.committedUpdated + r2.committedUpdated, 1, "Second serialized batch must update the inserted row");

    const matches = await db.customer.findMany({ where: { clientId: tenantA.id, phone: sharedNewPhone } });
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].tags.sort(), ["BATCH-ONE", "BATCH-TWO"]);
  });

  test("legacy batch compatibility: NULL policy STAGED defaults to KEEP_ARCHIVED, COMMITTING locked, legacy COMPLETED never re-runs", async () => {
    // 1. Old STAGED batch with archivedPolicy = null
    const arch = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919333300100",
        name: "Legacy Batch Customer",
        tags: ["old"],
        deletedAt: new Date("2026-12-18T00:00:00Z"),
      },
    });
    const oldStaged = await makeBatch(tenantA.id);
    await db.importBatch.update({ where: { id: oldStaged.id }, data: { archivedPolicy: null, commitSummary: undefined } });
    await db.importStagingRecord.create({
      data: {
        batchId: oldStaged.id,
        fileId: oldStaged.files[0].id,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${oldStaged.files[0].id}:S:2`,
        normalizedPhone: arch.phone,
        name: "Legacy Batch Customer",
        tags: ["legacy-tag"],
        classification: "VALID_SINGLE_EXISTING",
      },
    });
    const oldStagedRes = await commitImportBatch(oldStaged.id, tenantA.id);
    assert.equal(oldStagedRes.archivedPolicy, "KEEP_ARCHIVED");
    assert.ok((await db.customer.findUniqueOrThrow({ where: { id: arch.id } })).deletedAt !== null);

    // 2. COMMITTING batch refuses concurrent policy change
    const committing = await makeBatch(tenantA.id);
    await db.importBatch.update({ where: { id: committing.id }, data: { status: "COMMITTING", archivedPolicy: "KEEP_ARCHIVED" } });
    await assert.rejects(
      () => commitImportBatch(committing.id, tenantA.id, { archivedPolicy: "RESTORE_AND_UPDATE" }),
      /not ready to commit/
    );

    // 3. Legacy COMPLETED batch with commitSummary = NULL returns stored stats and never re-executes
    const oldCompleted = await makeBatch(tenantA.id);
    await db.importBatch.update({
      where: { id: oldCompleted.id },
      data: { status: "COMPLETED", committedNew: 5, committedUpdated: 2, archivedPolicy: null },
    });
    await db.importStagingRecord.create({
      data: {
        batchId: oldCompleted.id,
        fileId: oldCompleted.files[0].id,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${oldCompleted.files[0].id}:S:2`,
        normalizedPhone: arch.phone,
        name: "Must Not Restore",
        tags: ["should-never-apply"],
        classification: "VALID_SINGLE_EXISTING",
      },
    });
    const legacyReplay = await commitImportBatch(oldCompleted.id, tenantA.id, { archivedPolicy: "RESTORE_AND_UPDATE" });
    assert.equal(legacyReplay.idempotentReplay, true);
    assert.equal(legacyReplay.committedNew, 5);
    assert.equal(legacyReplay.committedUpdated, 2);
    const stillArch = await db.customer.findUniqueOrThrow({ where: { id: arch.id } });
    assert.ok(stillArch.deletedAt !== null);
    assert.ok(!stillArch.tags.includes("should-never-apply"));
  });

  test("SKIP_ARCHIVED-only batch does not register unused Client.customFields", async () => {
    const archOnly = await db.customer.create({
      data: {
        clientId: tenantA.id,
        phone: "919333300101",
        name: "Only Skipped",
        deletedAt: new Date("2026-12-18T00:00:00Z"),
      },
    });
    const batch = await makeBatch(tenantA.id);
    await db.importFile.update({
      where: { id: batch.files[0].id },
      data: { columnMapping: { phone: 0, customColumns: [{ colIndex: 1, key: "unused_skip_col", label: "Unused Skip Col" }] } },
    });
    await db.importStagingRecord.create({
      data: {
        batchId: batch.id,
        fileId: batch.files[0].id,
        clientId: tenantA.id,
        sourceRowNumber: 2,
        sourceIdentity: `${batch.files[0].id}:S:2`,
        normalizedPhone: archOnly.phone,
        name: "Only Skipped",
        extra: { unused_skip_col: "val" },
        classification: "VALID_SINGLE_EXISTING",
      },
    });
    const beforeClient = await db.client.findUniqueOrThrow({ where: { id: tenantA.id }, select: { customFields: true } });
    const res = await commitImportBatch(batch.id, tenantA.id, { archivedPolicy: "SKIP_ARCHIVED" });
    assert.equal(res.committedNew, 0);
    assert.equal(res.committedUpdated, 0);
    assert.equal(res.skippedArchivedCount, 1);
    const afterClient = await db.client.findUniqueOrThrow({ where: { id: tenantA.id }, select: { customFields: true } });
    assert.deepEqual(afterClient.customFields, beforeClient.customFields, "SKIP_ARCHIVED-only batch must not mutate Client.customFields");
  });
});
