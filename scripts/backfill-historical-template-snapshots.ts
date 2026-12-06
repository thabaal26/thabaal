import fs from "node:fs";
import path from "node:path";
import { PrismaClient, type Prisma } from "@prisma/client";
import {
  classifyBackfillCandidate,
  classifyMediaAssetTarget,
  type BackfillRejectionReason,
  type HistoricalMessageInput,
  type HistoricalTemplateInput,
} from "../src/lib/whatsapp/legacy-template-backfill";
import { createSentTemplateSnapshot, sha256Json } from "../src/lib/whatsapp/template-snapshot";

type ManifestEntry = {
  messageId: string;
  tenantId: string;
  templateId: string;
  templateName: string;
  matchMethod: "EXACT_BODY" | "BODY_WITH_APPENDED_FOOTER";
  mediaDisposition: "AVAILABLE" | "MISSING_AT_BACKFILL" | "NONE";
  definitionSha256: string;
  requestSha256: string;
  renderSha256: string;
};

function parseArgs(argv: string[]) {
  const apply = argv.includes("--apply");
  const dryRun = !apply;
  const manifestIdx = argv.indexOf("--manifest");
  const manifestPath =
    manifestIdx !== -1 && argv[manifestIdx + 1]
      ? path.resolve(argv[manifestIdx + 1])
      : path.resolve(process.cwd(), ".git", "legacy-backfill-manifest.jsonl");
  const batchIdx = argv.indexOf("--batch-size");
  const batchSize =
    batchIdx !== -1 && Number(argv[batchIdx + 1]) > 0
      ? Math.min(200, Number(argv[batchIdx + 1]))
      : 50;
  return { apply, dryRun, manifestPath, batchSize };
}

async function main() {
  const { apply, dryRun, manifestPath, batchSize } = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();

  try {
    const publicDir = path.resolve(process.cwd(), "public");
    const uploadedImages = await prisma.portalUploadedImage.findMany({
      select: { id: true },
    });
    const uploadedSet = new Set(uploadedImages.map((u) => u.id));

    const defaultSenderByClient = new Map<string, { wabaId: string; phoneNumberId: string }>();
    const numbers = await prisma.whatsAppNumber.findMany({
      select: { clientId: true, businessAccountId: true, phoneNumberId: true, isDefault: true },
    });
    for (const n of numbers) {
      if (!defaultSenderByClient.has(n.clientId) || n.isDefault) {
        defaultSenderByClient.set(n.clientId, {
          wabaId: n.businessAccountId || n.clientId,
          phoneNumberId: n.phoneNumberId || "legacy-backfill",
        });
      }
    }

    const clients = await prisma.client.findMany({
      select: { id: true, waBusinessAccountId: true, waPhoneNumberId: true },
    });
    for (const c of clients) {
      if (!defaultSenderByClient.has(c.id)) {
        defaultSenderByClient.set(c.id, {
          wabaId: c.waBusinessAccountId || c.id,
          phoneNumberId: c.waPhoneNumberId || "legacy-backfill",
        });
      }
    }

    const mediaAvailCache = new Map<string, boolean>();
    function isMediaAvailable(rawUrl: string | null | undefined): boolean {
      const key = (rawUrl || "").trim();
      if (!key) return false;
      const cached = mediaAvailCache.get(key);
      if (cached !== undefined) return cached;
      const target = classifyMediaAssetTarget(key);
      let ok = false;
      if (target?.kind === "PORTAL_UPLOAD") {
        ok = uploadedSet.has(target.assetId);
      } else if (target?.kind === "PUBLIC_STATIC") {
        const resolved = path.resolve(publicDir, target.relativePath);
        ok = resolved.startsWith(publicDir + path.sep) && fs.existsSync(resolved);
      } else if (target?.kind === "EXTERNAL") {
        ok = true;
      }
      mediaAvailCache.set(key, ok);
      return ok;
    }

    const messages = await prisma.message.findMany({
      where: { templateId: { not: null } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        templateId: true,
        templateName: true,
        body: true,
        sentAt: true,
        status: true,
        customer: { select: { clientId: true } },
        sentTemplateSnapshot: { select: { id: true } },
        template: {
          select: {
            id: true,
            clientId: true,
            metaId: true,
            name: true,
            language: true,
            category: true,
            headerType: true,
            headerText: true,
            headerMediaUrl: true,
            body: true,
            footer: true,
            buttons: true,
            updatedAt: true,
          },
        },
      },
    });

    const rejectedCounts: Record<BackfillRejectionReason, number> = {
      ALREADY_SNAPSHOTTED: 0,
      MISSING_TEMPLATE: 0,
      TENANT_MISMATCH: 0,
      MISSING_SENT_AT: 0,
      MISSING_MESSAGE_BODY: 0,
      TEMPLATE_UPDATED_AT_OR_AFTER_SEND: 0,
      BODY_MISMATCH: 0,
    };

    const matchCounts = {
      EXACT_BODY: 0,
      BODY_WITH_APPENDED_FOOTER: 0,
    };
    const mediaCounts = {
      AVAILABLE: 0,
      MISSING_AT_BACKFILL: 0,
      NONE: 0,
    };

    const candidates: Array<{
      manifest: ManifestEntry;
      prepared: Extract<ReturnType<typeof classifyBackfillCandidate>, { eligible: true }>["prepared"];
    }> = [];

    for (const row of messages) {
      const sender = defaultSenderByClient.get(row.customer.clientId);
      const msgInput: HistoricalMessageInput = {
        id: row.id,
        customerClientId: row.customer.clientId,
        templateId: row.templateId,
        templateName: row.templateName,
        body: row.body,
        sentAt: row.sentAt,
        status: row.status,
        hasExistingSnapshot: row.sentTemplateSnapshot !== null,
        wabaId: sender?.wabaId,
        phoneNumberId: sender?.phoneNumberId,
      };
      const tplInput: HistoricalTemplateInput | null = row.template
        ? {
            ...row.template,
          }
        : null;
      const mediaOk = tplInput ? isMediaAvailable(tplInput.headerMediaUrl) : false;
      const res = classifyBackfillCandidate({
        message: msgInput,
        template: tplInput,
        mediaAvailable: mediaOk,
      });

      if (!res.eligible) {
        rejectedCounts[res.reason] += 1;
        continue;
      }

      matchCounts[res.matchMethod] += 1;
      mediaCounts[res.mediaDisposition] += 1;
      candidates.push({
        manifest: {
          messageId: res.prepared.messageId,
          tenantId: res.prepared.tenantId,
          templateId: res.prepared.sourceTemplateVersionId ?? "",
          templateName: res.prepared.templateName,
          matchMethod: res.matchMethod,
          mediaDisposition: res.mediaDisposition,
          definitionSha256: res.definitionSha256,
          requestSha256: res.requestSha256,
          renderSha256: res.renderSha256,
        },
        prepared: res.prepared,
      });
    }

    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      candidates.map((c) => JSON.stringify(c.manifest)).join("\n") + (candidates.length ? "\n" : ""),
      "utf8",
    );

    const summary = {
      mode: dryRun ? "DRY_RUN" : "APPLY",
      totalWithTemplateId: messages.length,
      eligibleCandidates: candidates.length,
      matchMethods: matchCounts,
      mediaDispositions: mediaCounts,
      rejected: rejectedCounts,
      manifestPath,
    };
    console.log(JSON.stringify({ stage: "PREFLIGHT", ...summary }, null, 2));

    if (dryRun) {
      return;
    }

    let inserted = 0;
    let idempotentSkipped = 0;

    for (let i = 0; i < candidates.length; i += batchSize) {
      const batch = candidates.slice(i, i + batchSize);
      await prisma.$transaction(async (tx) => {
        for (const item of batch) {
          const existing = await tx.sentTemplateSnapshot.findUnique({
            where: { messageId: item.prepared.messageId },
            select: { id: true, renderSha256: true },
          });
          if (existing) {
            if (existing.renderSha256 !== item.manifest.renderSha256) {
              throw new Error(
                `Idempotency conflict on message ${item.prepared.messageId}: expected ${item.manifest.renderSha256}, found ${existing.renderSha256}`,
              );
            }
            idempotentSkipped += 1;
            continue;
          }
          await createSentTemplateSnapshot(tx as Prisma.TransactionClient, item.prepared);
          inserted += 1;
        }
      });
    }

    // Read-back verification of every single manifested snapshot
    const manifestedIds = candidates.map((c) => c.manifest.messageId);
    const persisted = manifestedIds.length
      ? await prisma.sentTemplateSnapshot.findMany({
          where: { messageId: { in: manifestedIds } },
          select: {
            messageId: true,
            clientId: true,
            renderSha256: true,
            definitionSha256: true,
            requestSha256: true,
            renderSnapshot: true,
          },
        })
      : [];

    const byMessageId = new Map(persisted.map((p) => [p.messageId, p]));
    let hashMismatches = 0;
    let provenanceMissing = 0;
    let missingReadBack = 0;

    for (const item of candidates) {
      const stored = byMessageId.get(item.manifest.messageId);
      if (!stored) {
        missingReadBack += 1;
        continue;
      }
      const recomputedRender = sha256Json(stored.renderSnapshot);
      if (
        recomputedRender !== stored.renderSha256 ||
        stored.renderSha256 !== item.manifest.renderSha256 ||
        stored.clientId !== item.manifest.tenantId
      ) {
        hashMismatches += 1;
      }
      const snap = stored.renderSnapshot as { provenance?: { kind?: string } } | null;
      if (snap?.provenance?.kind !== "LEGACY_TEMPLATE_BACKFILL") {
        provenanceMissing += 1;
      }
    }

    const verifyReport = {
      stage: "APPLY_COMPLETE",
      inserted,
      idempotentSkipped,
      manifestCount: candidates.length,
      readBackCount: persisted.length,
      missingReadBack,
      hashMismatches,
      provenanceMissing,
    };
    console.log(JSON.stringify(verifyReport, null, 2));

    if (missingReadBack > 0 || hashMismatches > 0 || provenanceMissing > 0) {
      throw new Error(`Read-back verification failed: ${JSON.stringify(verifyReport)}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
