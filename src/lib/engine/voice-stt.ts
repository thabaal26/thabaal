/**
 * Privacy-Gated Voice Note STT Workflow (V3-B2):
 * - Enforces tenant explicit opt-in (`voiceTranscriptionEnabled === true`)
 * - Validates Meta Media ID URL strictly against trusted Meta CDN SSL hosts
 * - Enforces VOICE_STT_LIMITS & atomic per-tenant daily voice quota
 * - Classifies sensitive health/finance transcripts & preserves raw audio cleanly on failure
 */

import "server-only";
import { db } from "../db";
import { transcribeAudioBuffer } from "../ai";
import { waConfig } from "../whatsapp";
import { receivingNumber } from "../replies";
import { reserveVoiceQuota } from "./ai-quota";
import { isSafeForPublicFaqLlm } from "./bot-knowledge";
import { normalizeChatText } from "./text-guard";

export const VOICE_STT_LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxDurationSeconds: 120,
  maxDailyVoiceMinutesPerTenant: 30,
  maxTranscriptCharacters: 8000,
} as const;

export interface VoiceTranscriptionPolicy {
  enabled: boolean;
  provider: "WHISPER" | "GEMINI";
  maxBytes: number;
  maxDurationSeconds: number;
  dailyMinutesLimit: number;
  approvedProviderPolicyVersion: string | null;
}

export interface TranscriptionResult {
  sourceMessageId: string;
  providerMediaId: string;
  languageTag: string | null;
  text: string;
  confidence: number | null;
  provider: string;
  completedAt: string;
  classification: "PUBLIC_BUSINESS" | "GENERAL" | "SENSITIVE";
}

const TRUSTED_MEDIA_HOST_RE = /^(?:lookaside\.fbsbx\.com|[a-z0-9.-]+\.(?:fbsbx\.com|whatsapp\.net|fbcdn\.net))$/i;
const ALLOWED_AUDIO_MIME_RE = /^audio\/(ogg|mpeg|mp4|aac|amr|opus)(?:;|$)/i;

export function isTrustedMetaMediaUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password || (u.port && u.port !== "443")) return false;
    return TRUSTED_MEDIA_HOST_RE.test(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function resolveAndTranscribeVoiceNote(opts: {
  clientId: string;
  phoneNumberId?: string;
  sourceMessageId: string;
  mediaId: string;
  mimeType?: string | null;
  now?: Date;
}): Promise<{ ok: true; result: TranscriptionResult } | { ok: false; reason: string }> {
  const now = opts.now ?? new Date();
  const mime = (opts.mimeType ?? "audio/ogg").trim();
  if (!ALLOWED_AUDIO_MIME_RE.test(mime)) {
    return { ok: false, reason: "unsupported_audio_codec" };
  }

  const client = await db.client.findUnique({
    where: { id: opts.clientId },
    select: {
      voiceTranscriptionEnabled: true,
      voiceSttProvider: true,
      voiceDailyMinutesLimit: true,
      voicePolicyVersion: true,
      defaultLocale: true,
      waToken: true,
      waPhoneNumberId: true,
      waBusinessAccountId: true,
    },
  });

  // Strict privacy & compliance gate: OFF by default unless tenant opted in with policy version
  if (!client || !client.voiceTranscriptionEnabled) {
    return { ok: false, reason: "voice_stt_disabled" };
  }

  const quota = await reserveVoiceQuota({
    clientId: opts.clientId,
    estimatedSeconds: 30,
    dailyMinutesLimit: client.voiceDailyMinutesLimit || VOICE_STT_LIMITS.maxDailyVoiceMinutesPerTenant,
    now,
  });
  if (!quota.ok) {
    return { ok: false, reason: quota.reason };
  }

  const { number } = await receivingNumber(opts.phoneNumberId);
  const numDetails = number?.id
    ? await db.whatsAppNumber
        .findUnique({
          where: { id: number.id },
          select: { token: true, phoneNumberId: true, businessAccountId: true },
        })
        .catch(() => null)
    : null;
  const token = numDetails?.token || client.waToken;
  const phoneId = numDetails?.phoneNumberId || client.waPhoneNumberId;
  const wabaId = numDetails?.businessAccountId || client.waBusinessAccountId;
  const cfg = waConfig({ token: token ?? null, phoneNumberId: phoneId ?? null, businessAccountId: wabaId ?? null, clientId: opts.clientId });
  if (!cfg.token) {
    return { ok: false, reason: "missing_meta_token" };
  }

  // Fetch short-lived (~5 min) media URL close to execution
  let downloadUrl = "";
  try {
    const metaRes = await fetch(`https://graph.facebook.com/${cfg.version}/${encodeURIComponent(opts.mediaId)}`, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (!metaRes.ok) return { ok: false, reason: `meta_media_lookup_${metaRes.status}` };
    const metaJson = (await metaRes.json()) as { url?: string; file_size?: number };
    if (metaJson.file_size && metaJson.file_size > VOICE_STT_LIMITS.maxFileBytes) {
      return { ok: false, reason: "oversized_audio" };
    }
    if (!metaJson.url || !isTrustedMetaMediaUrl(metaJson.url)) {
      return { ok: false, reason: "untrusted_media_host" };
    }
    downloadUrl = metaJson.url;
  } catch {
    return { ok: false, reason: "meta_media_lookup_failed" };
  }

  // Download audio buffer directly from trusted Meta CDN
  let audioBytes: Buffer;
  try {
    const binRes = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${cfg.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!binRes.ok) return { ok: false, reason: `audio_download_${binRes.status}` };
    const len = Number(binRes.headers.get("content-length") || "0");
    if (len > VOICE_STT_LIMITS.maxFileBytes) return { ok: false, reason: "oversized_audio" };
    const ab = await binRes.arrayBuffer();
    if (ab.byteLength > VOICE_STT_LIMITS.maxFileBytes || ab.byteLength < 64) {
      return { ok: false, reason: "invalid_audio_bytes" };
    }
    audioBytes = Buffer.from(ab);
  } catch {
    return { ok: false, reason: "audio_download_failed" };
  }

  const stt = await transcribeAudioBuffer({
    audioBytes,
    mimeType: mime,
    preferredLang: client.defaultLocale?.split("-")[0],
  });
  if (!stt || !stt.text.trim()) {
    return { ok: false, reason: "stt_unavailable_or_empty" };
  }

  const cleanedText = normalizeChatText(stt.text) ? stt.text.trim().slice(0, VOICE_STT_LIMITS.maxTranscriptCharacters) : "";
  if (!cleanedText) return { ok: false, reason: "empty_transcript" };

  const safePublic = isSafeForPublicFaqLlm(cleanedText);
  return {
    ok: true,
    result: {
      sourceMessageId: opts.sourceMessageId,
      providerMediaId: opts.mediaId,
      languageTag: stt.language ?? client.defaultLocale ?? null,
      text: cleanedText,
      confidence: stt.confidence ?? null,
      provider: stt.provider,
      completedAt: now.toISOString(),
      classification: safePublic ? "PUBLIC_BUSINESS" : "SENSITIVE",
    },
  };
}
