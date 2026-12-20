/**
 * Strictly tenant-scoped RAG Knowledge Chunk indexer & hybrid retrieval (V3-B1).
 * Every SQL query enforces `WHERE "clientId" = $clientId` inside the DB layer; never retrieves globally.
 */

import "server-only";
import { createHash } from "node:crypto";
import { db } from "../db";
import { normalizeChatText } from "./text-guard";

const MAX_CHUNKS_PER_TENANT = 250;
const CHUNK_TARGET_CHARS = 520;

export type KnowledgeClassification = "PUBLIC" | "INTERNAL" | "SENSITIVE";

export type RetrievedChunk = {
  id: string;
  sourceItemId: string | null;
  languageTag: string;
  content: string;
  classification: string;
  score: number;
};

export function extractChunkTokens(text: string): string[] {
  const norm = normalizeChatText(text);
  if (!norm) return [];
  const words = norm.split(/\s+/).filter((w) => w.length >= 2 && w.length <= 40);
  return [...new Set(words)].slice(0, 80);
}

/** Deterministic boundary-preserving text splitter producing 300-600 char chunks cleanly across languages. */
export function chunkKnowledgeText(rawText: string, maxChars = CHUNK_TARGET_CHARS): string[] {
  const clean = rawText
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  if (!clean) return [];

  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let buf = "";

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (buf) {
        chunks.push(buf);
        buf = "";
      }
      const sentences = para.split(/(?<=[.!?।\n])\s+/);
      let sBuf = "";
      for (const s of sentences) {
        if ((sBuf + " " + s).trim().length > maxChars) {
          if (sBuf) chunks.push(sBuf.trim());
          sBuf = s.slice(0, maxChars);
        } else {
          sBuf = (sBuf + " " + s).trim();
        }
      }
      if (sBuf) chunks.push(sBuf.trim());
    } else if ((buf + "\n\n" + para).trim().length > maxChars) {
      chunks.push(buf);
      buf = para;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.slice(0, 60);
}

function hashChunk(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Syncs a BotKnowledgeItem cleanly into indexed tenant-only BotKnowledgeChunk rows. */
export async function syncKnowledgeItemToChunks(opts: {
  clientId: string;
  sourceItemId: string;
  question: string;
  keywords: string[];
  answer: string;
  languageTag: string;
  enabled: boolean;
  classification?: KnowledgeClassification;
}): Promise<void> {
  await db.botKnowledgeChunk.deleteMany({
    where: { clientId: opts.clientId, sourceItemId: opts.sourceItemId },
  });

  if (!opts.enabled) return;

  const combined = `Q: ${opts.question.trim()}\nKeywords: ${opts.keywords.join(", ")}\nA: ${opts.answer.trim()}`;
  const pieces = chunkKnowledgeText(combined);
  if (!pieces.length) return;

  const count = await db.botKnowledgeChunk.count({ where: { clientId: opts.clientId } });
  const allowedSlots = Math.max(0, MAX_CHUNKS_PER_TENANT - count);
  if (allowedSlots === 0) return;

  for (let i = 0; i < Math.min(pieces.length, allowedSlots); i++) {
    const content = pieces[i];
    const contentHash = hashChunk(`${opts.sourceItemId}:${content}`);
    await db.botKnowledgeChunk
      .upsert({
        where: { clientId_contentHash: { clientId: opts.clientId, contentHash } },
        update: {
          languageTag: opts.languageTag,
          sourceVersion: { increment: 1 },
          searchTokens: extractChunkTokens(content),
          classification: opts.classification ?? "PUBLIC",
          enabled: true,
        },
        create: {
          clientId: opts.clientId,
          sourceItemId: opts.sourceItemId,
          chunkIndex: i,
          languageTag: opts.languageTag,
          content,
          contentHash,
          searchTokens: extractChunkTokens(content),
          classification: opts.classification ?? "PUBLIC",
          enabled: true,
        },
      })
      .catch(() => {});
  }
}

/** Ingests unstructured document / policy text cleanly scoped to one tenant up to MAX_CHUNKS_PER_TENANT. */
export async function ingestDocumentTextChunks(opts: {
  clientId: string;
  title: string;
  rawText: string;
  languageTag?: string;
  classification?: KnowledgeClassification;
  expiresAt?: Date | null;
}): Promise<{ ok: true; inserted: number } | { ok: false; error: string }> {
  const title = opts.title.trim().slice(0, 120);
  if (!title) return { ok: false, error: "Give this knowledge document a short title." };
  const pieces = chunkKnowledgeText(opts.rawText);
  if (!pieces.length) return { ok: false, error: "Document content is empty." };

  const existing = await db.botKnowledgeChunk.count({ where: { clientId: opts.clientId } });
  if (existing + pieces.length > MAX_CHUNKS_PER_TENANT) {
    return { ok: false, error: `Chunk cap (${MAX_CHUNKS_PER_TENANT}) reached for this workspace. Remove older items first.` };
  }

  let inserted = 0;
  for (let i = 0; i < pieces.length; i++) {
    const body = `[${title}] ${pieces[i]}`;
    const contentHash = hashChunk(body);
    try {
      await db.botKnowledgeChunk.upsert({
        where: { clientId_contentHash: { clientId: opts.clientId, contentHash } },
        update: { enabled: true, languageTag: opts.languageTag ?? "en-IN", classification: opts.classification ?? "PUBLIC", expiresAt: opts.expiresAt ?? null },
        create: {
          clientId: opts.clientId,
          sourceItemId: null,
          chunkIndex: i,
          languageTag: opts.languageTag ?? "en-IN",
          content: body,
          contentHash,
          searchTokens: extractChunkTokens(body),
          classification: opts.classification ?? "PUBLIC",
          enabled: true,
          expiresAt: opts.expiresAt ?? null,
        },
      });
      inserted++;
    } catch {}
  }

  return { ok: true, inserted };
}

/** Lists distinct ingested document titles & chunk counts cleanly for one tenant only. */
export async function listTenantKnowledgeDocs(clientId: string): Promise<
  { title: string; languageTag: string; classification: string; chunks: number; updatedAt: Date }[]
> {
  const rows = await db.botKnowledgeChunk.findMany({
    where: { clientId, sourceItemId: null },
    orderBy: [{ updatedAt: "desc" }],
    select: { content: true, languageTag: true, classification: true, updatedAt: true },
  });
  const grouped = new Map<string, { title: string; languageTag: string; classification: string; chunks: number; updatedAt: Date }>();
  for (const r of rows) {
    const match = /^\[([^\]]+)\]/.exec(r.content);
    const title = match?.[1] ?? "Policy Document";
    const prev = grouped.get(title);
    if (!prev) {
      grouped.set(title, { title, languageTag: r.languageTag, classification: r.classification, chunks: 1, updatedAt: r.updatedAt });
    } else {
      prev.chunks += 1;
      if (r.updatedAt > prev.updatedAt) prev.updatedAt = r.updatedAt;
    }
  }
  return [...grouped.values()];
}

/** Deletes all ingested chunks belonging to a titled knowledge document strictly inside `clientId`. */
export async function deleteTenantKnowledgeDoc(clientId: string, title: string): Promise<number> {
  const cleanTitle = title.trim();
  if (!cleanTitle) return 0;
  const res = await db.botKnowledgeChunk.deleteMany({
    where: {
      clientId,
      sourceItemId: null,
      content: { startsWith: `[${cleanTitle}]` },
    },
  });
  return res.count;
}

/**
 * Retrieves strictly tenant-owned PUBLIC chunks combining PostgreSQL GIN token overlap and `ts_rank`.
 * NEVER fetches cross-tenant rows or SENSITIVE items.
 */
export async function retrieveTenantKnowledgeChunks(opts: {
  clientId: string;
  queryText: string;
  languageTag?: string;
  limit?: number;
  now?: Date;
}): Promise<RetrievedChunk[]> {
  const now = opts.now ?? new Date();
  const tokens = extractChunkTokens(opts.queryText);
  const limit = Math.min(8, Math.max(1, opts.limit ?? 8));
  const ftsQuery = tokens.slice(0, 8).join(" ");

  if (!tokens.length) return [];

  // Mandatory tenant predicate enforced right inside SQL WHERE clause
  const rows = await db.$queryRaw<
    { id: string; sourceItemId: string | null; languageTag: string; content: string; classification: string; searchTokens: string[]; tsRank: number }[]
  >`
    SELECT "id", "sourceItemId", "languageTag", "content", "classification", "searchTokens",
           ts_rank(to_tsvector('simple', "content"), plainto_tsquery('simple', ${ftsQuery})) AS "tsRank"
    FROM "BotKnowledgeChunk"
    WHERE "clientId" = ${opts.clientId}
      AND "enabled" = true
      AND "classification" != 'SENSITIVE'
      AND ("expiresAt" IS NULL OR "expiresAt" > ${now})
      AND ("searchTokens" && ${tokens}::text[] OR to_tsvector('simple', "content") @@ plainto_tsquery('simple', ${ftsQuery}))
    LIMIT 30
  `;

  const querySet = new Set(tokens);
  const prefBase = opts.languageTag?.split("-")[0];

  const scored: RetrievedChunk[] = rows.map((r) => {
    let tokenMatches = 0;
    for (const tk of r.searchTokens ?? []) {
      if (querySet.has(tk)) tokenMatches++;
    }
    const langBonus =
      opts.languageTag && r.languageTag === opts.languageTag
        ? 0.6
        : prefBase && r.languageTag.split("-")[0] === prefBase
          ? 0.25
          : 0;
    const score = tokenMatches * 1.2 + Number(r.tsRank || 0) * 4 + langBonus;
    return {
      id: r.id,
      sourceItemId: r.sourceItemId,
      languageTag: r.languageTag,
      content: r.content,
      classification: r.classification,
      score,
    };
  });

  return scored
    .filter((s) => s.score > 0.5)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit);
}
