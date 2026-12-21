import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import crypto from "node:crypto";
import { db } from "@/lib/db";
import { requireApiManager } from "@/lib/api-auth";
import { getSpoolFilePath, computeFileSha256 } from "@/lib/import-storage";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";

export const dynamic = "force-dynamic";

function chunkError(message: string, status: number) {
  return NextResponse.json({ ok: false, error: message, message }, { status });
}

export async function POST(req: NextRequest) {
  const originCheck = verifySameOrigin(req);
  if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

  const auth = await requireApiManager(true);
  if ("response" in auth) return auth.response;
  const s = auth.scope;

  try {

    const contentType = req.headers.get("content-type") || "";
    if (!contentType.includes("multipart/form-data") && !contentType.includes("application/x-www-form-urlencoded")) {
      return chunkError("Unsupported upload encoding; expected multipart/form-data chunk upload.", 400);
    }

    const formData = await req.formData();
    const batchId = String(formData.get("batchId") || "");
    const fileId = String(formData.get("fileId") || "");
    const chunkIndex = Number(formData.get("chunkIndex") ?? "0");
    const totalChunks = Number(formData.get("totalChunks") ?? "1");
    const chunkSize = Number(formData.get("chunkSize") ?? "2097152");
    const chunkChecksum = String(formData.get("chunkChecksum") || "");
    const chunkFile = formData.get("chunk") as Blob | null;

    if (!batchId || !fileId || !chunkFile || typeof chunkFile.arrayBuffer !== "function") {
      return chunkError("Missing batchId, fileId, or chunk data", 400);
    }
    if (
      !Number.isInteger(chunkIndex) ||
      !Number.isInteger(totalChunks) ||
      !Number.isInteger(chunkSize) ||
      chunkIndex < 0 ||
      totalChunks < 1 ||
      chunkIndex >= totalChunks ||
      chunkSize <= 0
    ) {
      return chunkError("Invalid chunk index or size metadata", 400);
    }

    // Tenant Isolation Assertion
    const batch = await db.importBatch.findFirst({
      where: { id: batchId, clientId: s.clientId },
      include: { files: true },
    });
    if (!batch) {
      return chunkError("Import batch not found or unauthorized", 404);
    }
    if (batch.status !== "UPLOADING") {
      return chunkError(`Batch is not in UPLOADING state (current: ${batch.status})`, 409);
    }

    const fileRecord = batch.files.find((f) => f.id === fileId);
    if (!fileRecord) {
      return chunkError("Import file not found in batch", 404);
    }

    const chunkBuffer = Buffer.from(await chunkFile.arrayBuffer());
    if (chunkBuffer.length === 0) {
      return chunkError(`Chunk ${chunkIndex + 1} is empty`, 400);
    }

    // Always compute server-side SHA-256 checksum for chunk receipt integrity
    const actualChecksum = crypto.createHash("sha256").update(chunkBuffer).digest("hex").toLowerCase();
    if (chunkChecksum && actualChecksum !== chunkChecksum.toLowerCase()) {
      return chunkError(`Chunk ${chunkIndex + 1} checksum mismatch`, 400);
    }

    const targetPath = getSpoolFilePath(s.clientId, batch.id, fileRecord.id);
    const offset = chunkIndex * chunkSize;
    if (offset < 0 || offset + chunkBuffer.length > fileRecord.fileSize) {
      return chunkError(`Chunk ${chunkIndex + 1} exceeds declared file size (${fileRecord.fileSize} bytes)`, 400);
    }

    // Check chunk receipt BEFORE writing to disk so a conflicting replay NEVER corrupts already-uploaded bytes!
    const existingReceipt = await db.importChunkReceipt.findUnique({
      where: { batchId_fileId_chunkIndex: { batchId: batch.id, fileId: fileRecord.id, chunkIndex } },
    });
    if (existingReceipt) {
      if (
        existingReceipt.checksum !== actualChecksum ||
        existingReceipt.byteOffset !== offset ||
        existingReceipt.byteLength !== chunkBuffer.length
      ) {
        return chunkError(`Chunk ${chunkIndex + 1} conflicts with previously uploaded chunk data`, 409);
      }
    }

    // Write chunk to specific byte offset on disk (NEVER truncate existing file on out-of-order chunk 0!)
    const fd = fs.openSync(targetPath, fs.existsSync(targetPath) ? "r+" : "w+");
    try {
      fs.writeSync(fd, chunkBuffer, 0, chunkBuffer.length, offset);
    } finally {
      fs.closeSync(fd);
    }

    if (!existingReceipt) {
      await db.importChunkReceipt.create({
        data: {
          batchId: batch.id,
          fileId: fileRecord.id,
          chunkIndex,
          byteOffset: offset,
          byteLength: chunkBuffer.length,
          checksum: actualChecksum,
        },
      });
    }

    // Verify exact contiguous completeness across ALL expected chunk indices (sparse-file proof!)
    const receipts = await db.importChunkReceipt.findMany({
      where: { batchId: batch.id, fileId: fileRecord.id },
      orderBy: { chunkIndex: "asc" },
    });
    let expectedOffset = 0;
    let isContiguous = receipts.length === totalChunks;
    if (isContiguous) {
      for (let i = 0; i < totalChunks; i++) {
        const r = receipts[i];
        if (!r || r.chunkIndex !== i || r.byteOffset !== expectedOffset || r.byteLength <= 0) {
          isContiguous = false;
          break;
        }
        expectedOffset += r.byteLength;
      }
    }
    const stat = fs.statSync(targetPath);
    const isFileComplete = isContiguous && expectedOffset === fileRecord.fileSize && stat.size === fileRecord.fileSize;

    if (isFileComplete) {
      const fileChecksum = await computeFileSha256(targetPath);
      await db.importFile.updateMany({
        where: { id: fileRecord.id, batchId: batch.id, status: { not: "UPLOADED" } },
        data: {
          status: "UPLOADED",
          checksum: fileChecksum,
          storagePath: targetPath,
        },
      });
    }

    // Check if all files in the batch are uploaded; conditional transition prevents race across final chunks
    const remainingPendingFiles = await db.importFile.count({
      where: { batchId: batch.id, status: { not: "UPLOADED" } },
    });
    const isBatchComplete = remainingPendingFiles === 0;

    if (isBatchComplete) {
      await db.importBatch.updateMany({
        where: { id: batch.id, clientId: s.clientId, status: "UPLOADING" },
        data: { status: "UPLOADED" },
      });
    }

    return NextResponse.json({
      ok: true,
      chunkIndex,
      fileComplete: isFileComplete,
      batchComplete: isBatchComplete,
      receivedChunks: receipts.length,
      totalChunks,
    });
  } catch (error: any) {
    console.error("Chunk upload error:", error);
    return chunkError(error.message || "Failed to process upload chunk", 500);
  }
}
