import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import crypto from "node:crypto";
import { db } from "@/lib/db";
import { requireManager } from "@/lib/session";
import { getSpoolFilePath, computeFileSha256 } from "@/lib/import-storage";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";

export const dynamic = "force-dynamic";

function chunkError(message: string, status: number) {
  return NextResponse.json({ ok: false, error: message, message }, { status });
}

export async function POST(req: NextRequest) {
  try {
    const originCheck = verifySameOrigin(req);
    if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

    const s = await requireManager(true);
    if ("denied" in s) {
      return chunkError(s.denied, 403);
    }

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

    // Validate chunk checksum
    if (chunkChecksum) {
      const actualChecksum = crypto.createHash("sha256").update(chunkBuffer).digest("hex");
      if (actualChecksum.toLowerCase() !== chunkChecksum.toLowerCase()) {
        return chunkError(`Chunk ${chunkIndex + 1} checksum mismatch`, 400);
      }
    }

    // Write chunk to specific byte offset on disk
    const targetPath = getSpoolFilePath(s.clientId, batch.id, fileRecord.id);
    const offset = chunkIndex * chunkSize;
    if (offset < 0 || offset + chunkBuffer.length > fileRecord.fileSize) {
      return chunkError(`Chunk ${chunkIndex + 1} exceeds declared file size (${fileRecord.fileSize} bytes)`, 400);
    }

    const fd = fs.openSync(targetPath, chunkIndex === 0 || !fs.existsSync(targetPath) ? "w+" : "r+");
    try {
      fs.writeSync(fd, chunkBuffer, 0, chunkBuffer.length, offset);
    } finally {
      fs.closeSync(fd);
    }

    // Check if this file is complete
    const stat = fs.statSync(targetPath);
    const isFileComplete = chunkIndex === totalChunks - 1 && stat.size >= fileRecord.fileSize;

    let fileChecksum = "";
    if (isFileComplete) {
      fileChecksum = await computeFileSha256(targetPath);
      await db.importFile.update({
        where: { id: fileRecord.id },
        data: {
          status: "UPLOADED",
          checksum: fileChecksum,
          storagePath: targetPath,
        },
      });
    }

    // Check if all files in the batch are uploaded
    const remainingPendingFiles = await db.importFile.count({
      where: { batchId: batch.id, status: { not: "UPLOADED" } },
    });
    const isBatchComplete = remainingPendingFiles === 0;

    if (isBatchComplete && batch.status === "UPLOADING") {
      await db.importBatch.update({
        where: { id: batch.id },
        data: { status: "UPLOADED" },
      });
    }

    return NextResponse.json({
      ok: true,
      chunkIndex,
      fileComplete: isFileComplete,
      batchComplete: isBatchComplete,
    });
  } catch (error: any) {
    console.error("Chunk upload error:", error);
    return chunkError(error.message || "Failed to process upload chunk", 500);
  }
}
