/**
 * Shared client + server helpers for accepting, normalizing, and magic-byte
 * verifying uploaded images (JPG, JPEG, PNG, WebP) and PDFs across Thabaal.
 */

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export const ACCEPTED_UPLOAD_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

export type CanonicalUploadType = (typeof ACCEPTED_UPLOAD_TYPES)[number];

/** Standard + broad accept string for image pickers across the portal UI. */
export const ANY_IMAGE_ACCEPT =
  "image/*,.jpg,.jpeg,.jpe,.jfif,.png,.webp,.gif,.bmp,.avif,.heic,.heif,.svg,.ico,.tif,.tiff";

/** Same broad accept list plus PDF for chat/reply attachments. */
export const ANY_MEDIA_OR_PDF_ACCEPT = `${ANY_IMAGE_ACCEPT},.pdf,application/pdf`;

const KNOWN_IMAGE_EXTENSION_RE =
  /\.(jpe?g|jfif|pjpeg|pjp|png|webp|gif|bmp|avif|heic|heif|svg|ico|tiff?|apng)$/i;

const MIME_ALIASES: Record<string, CanonicalUploadType> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/jfif": "image/jpeg",
  "image/jpe": "image/jpeg",
  "image/png": "image/png",
  "image/x-png": "image/png",
  "image/apng": "image/png",
  "application/png": "image/png",
  "image/webp": "image/webp",
  "image/x-webp": "image/webp",
  "application/pdf": "application/pdf",
  "application/x-pdf": "application/pdf",
};

const EXT_TO_CANONICAL: Record<string, CanonicalUploadType> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jpe: "image/jpeg",
  jfif: "image/jpeg",
  pjpeg: "image/jpeg",
  pjp: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  pdf: "application/pdf",
};

/** Normalizes messy OS/browser MIME types (`image/jpg`, `image/pjpeg`, `image/x-png`, params) to a canonical MIME. */
export function normalizeUploadMime(raw: string | null | undefined): CanonicalUploadType | null {
  if (!raw) return null;
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_ALIASES[base] ?? null;
}

/** True when a browser File looks like any image by MIME or filename extension (handles empty `file.type`). */
export function isImageFileCandidate(file: { type?: string | null; name?: string | null }): boolean {
  const rawType = (file.type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (rawType.startsWith("image/")) return true;
  if (!rawType || rawType === "application/octet-stream" || rawType === "binary/octet-stream") {
    return KNOWN_IMAGE_EXTENSION_RE.test(file.name ?? "");
  }
  return false;
}

/** Guesses canonical MIME from filename when `File.type` is empty or generic. */
export function canonicalMimeFromFilename(filename: string | null | undefined): CanonicalUploadType | null {
  const match = /\.(jpe?g|jfif|pjpeg|pjp|png|webp|pdf)$/i.exec((filename ?? "").trim());
  if (!match) return null;
  return EXT_TO_CANONICAL[match[1].toLowerCase()] ?? null;
}

/**
 * Inspects file header magic bytes and returns the real canonical MIME type,
 * or `null` if the bytes do not match JPEG, PNG, WebP, or PDF.
 */
export function detectMagicUploadType(b: Uint8Array): CanonicalUploadType | null {
  if (b.length < 4) return null;
  const at = (sig: number[], off = 0) => b.length >= off + sig.length && sig.every((v, i) => b[off + i] === v);
  if (at([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (b.length >= 12 && at([0x52, 0x49, 0x46, 0x46]) && at([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (at([0x25, 0x50, 0x44, 0x46])) return "application/pdf";
  return null;
}

/**
 * Resolves the canonical upload MIME type using BOTH the request/file header and
 * actual magic bytes. Spoofed non-image/non-PDF files (e.g. HTML renamed `.jpg`)
 * always return `null` so upload handlers reject them cleanly.
 */
export function resolveVerifiedUploadType(
  declaredType: string | null | undefined,
  bytes: Uint8Array,
): CanonicalUploadType | null {
  const actual = detectMagicUploadType(bytes);
  if (!actual) return null;

  const baseDeclared = (declaredType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!baseDeclared || baseDeclared === "application/octet-stream" || baseDeclared === "binary/octet-stream") {
    return actual;
  }
  if (baseDeclared.startsWith("image/") || MIME_ALIASES[baseDeclared]?.startsWith("image/")) {
    return actual === "application/pdf" ? null : actual;
  }
  if (MIME_ALIASES[baseDeclared] === "application/pdf") {
    return actual === "application/pdf" ? "application/pdf" : null;
  }
  return null;
}
