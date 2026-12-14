import {
  canonicalMimeFromFilename,
  detectMagicUploadType,
  isImageFileCandidate,
  MAX_UPLOAD_BYTES,
  normalizeUploadMime,
  type CanonicalUploadType,
} from "./image-upload";

// Browser only: shrinks large photos, normalizes MIME aliases (`image/jpg`,
// `image/pjpeg`, `image/x-png`, empty `file.type`), and transcodes non-Meta
// formats (WebP, GIF, BMP, AVIF, SVG, etc.) to JPG or PNG on-device.

const MAX_SIDE = 1600;
const SMALL_ENOUGH = 900_000;
const SAFE_MAX_BYTES = Math.floor(MAX_UPLOAD_BYTES * 0.9); // ~3.6 MB headroom below 4 MB cap

export type ShrinkImageOptions = {
  maxSide?: number;
  /** When true (e.g. WhatsApp Meta template headers), converts WebP and any other image format into JPG or PNG. */
  forceMetaCompatible?: boolean;
};

type DecodedSource = {
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  cleanup: () => void;
};

function fileExtFor(type: CanonicalUploadType): string {
  if (type === "image/png") return "png";
  if (type === "image/webp") return "webp";
  return "jpg";
}

function replaceExtension(filename: string, ext: string): string {
  const clean = filename.replace(/\.[^.]+$/, "").trim() || "photo";
  return `${clean}.${ext}`;
}

async function decodeImageInBrowser(file: File): Promise<DecodedSource | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      return {
        width: Math.max(1, bmp.width),
        height: Math.max(1, bmp.height),
        draw: (ctx, w, h) => ctx.drawImage(bmp, 0, 0, w, h),
        cleanup: () => bmp.close(),
      };
    } catch {
      // Fall through to HTMLImageElement fallback (handles SVGs & older codecs where createImageBitmap throws).
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = objectUrl;
    });
    return {
      width: Math.max(1, img.naturalWidth || 800),
      height: Math.max(1, img.naturalHeight || 600),
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

async function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));
}

async function normalizeSmallNativeFile(file: File, forceMetaCompatible: boolean): Promise<File | null> {
  if (file.size > SMALL_ENOUGH) return null;
  let actual: CanonicalUploadType | null = null;
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    actual = detectMagicUploadType(head);
  } catch {
    actual = normalizeUploadMime(file.type) ?? canonicalMimeFromFilename(file.name);
  }
  if (actual === "image/jpeg" || actual === "image/png") {
    if (file.type === actual) return file;
    return new File([file], replaceExtension(file.name, fileExtFor(actual)), { type: actual });
  }
  if (!forceMetaCompatible && actual === "image/webp") {
    if (file.type === "image/webp") return file;
    return new File([file], replaceExtension(file.name, "webp"), { type: "image/webp" });
  }
  return null;
}

/**
 * Prepares any user-selected image for `/api/upload` or Server Actions:
 * - Passes PDFs straight through
 * - Normalizes alias/empty MIME types on small JPG/PNG (and WebP when allowed) using actual header bytes
 * - Decodes WebP, GIF, BMP, AVIF, SVG, TIFF, or oversized images via canvas and exports crisp JPG/PNG under 4 MB.
 */
export async function shrinkImage(file: File, maxSideOrOpts: number | ShrinkImageOptions = MAX_SIDE): Promise<File> {
  const opts: ShrinkImageOptions = typeof maxSideOrOpts === "number" ? { maxSide: maxSideOrOpts } : maxSideOrOpts;
  const maxSide = opts.maxSide ?? MAX_SIDE;
  const forceMetaCompatible = Boolean(opts.forceMetaCompatible);

  if (normalizeUploadMime(file.type) === "application/pdf") return file;
  if (!isImageFileCandidate(file)) return file;

  const fastNormalized = await normalizeSmallNativeFile(file, forceMetaCompatible);
  if (fastNormalized) return fastNormalized;

  const decoded = await decodeImageInBrowser(file);
  if (!decoded) {
    // Couldn't decode on client (e.g. unit test / non-DOM or unsupported codec); normalize filename MIME if known.
    const fallbackType = normalizeUploadMime(file.type) ?? canonicalMimeFromFilename(file.name);
    if (fallbackType && fallbackType !== "application/pdf" && file.type !== fallbackType) {
      return new File([file], file.name, { type: fallbackType });
    }
    return file;
  }

  try {
    const scale = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const wantsPng =
      normalizeUploadMime(file.type) === "image/png" ||
      (!file.type && /\.png$/i.test(file.name));

    const render = async (w: number, h: number, mime: "image/jpeg" | "image/png", quality?: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      if (mime === "image/jpeg") {
        // White backing prevents transparent GIF/WebP/SVG corners from turning black in JPEG exports.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      decoded.draw(ctx, w, h);
      return canvasToBlob(canvas, mime, quality);
    };

    // Preserve lossless PNG transparency if already PNG and fits comfortably under 3.6 MB.
    if (wantsPng) {
      const pngBlob = await render(width, height, "image/png");
      if (pngBlob && pngBlob.size <= SAFE_MAX_BYTES && (pngBlob.size < file.size || file.size > SAFE_MAX_BYTES)) {
        return new File([pngBlob], replaceExtension(file.name, "png"), { type: "image/png" });
      }
      if (file.size <= SAFE_MAX_BYTES && normalizeUploadMime(file.type) === "image/png") {
        return file.type === "image/png"
          ? file
          : new File([file], replaceExtension(file.name, "png"), { type: "image/png" });
      }
    }

    // Export JPEG at high quality first; step quality/dimensions down only if oversized.
    const attempts: Array<{ scaleFactor: number; quality: number }> = [
      { scaleFactor: 1, quality: 0.88 },
      { scaleFactor: 1, quality: 0.74 },
      { scaleFactor: 0.75, quality: 0.68 },
      { scaleFactor: 0.55, quality: 0.58 },
    ];
    let bestBlob: Blob | null = null;
    for (const attempt of attempts) {
      const w = Math.max(1, Math.round(width * attempt.scaleFactor));
      const h = Math.max(1, Math.round(height * attempt.scaleFactor));
      const blob = await render(w, h, "image/jpeg", attempt.quality);
      if (!blob) continue;
      bestBlob = blob;
      if (blob.size <= SAFE_MAX_BYTES) break;
    }

    if (!bestBlob) return file;

    // Keep original native JPG/WebP only when already valid, small enough, and smaller than re-encoded output.
    const nativeType = normalizeUploadMime(file.type);
    const nativeCompatible =
      nativeType === "image/jpeg" ||
      (!forceMetaCompatible && nativeType === "image/webp");
    if (nativeCompatible && file.size <= SAFE_MAX_BYTES && bestBlob.size >= file.size) {
      return file.type === nativeType
        ? file
        : new File([file], replaceExtension(file.name, fileExtFor(nativeType)), { type: nativeType });
    }

    return new File([bestBlob], replaceExtension(file.name, "jpg"), { type: "image/jpeg" });
  } catch {
    return file; // let the server decide cleanly if canvas fails
  } finally {
    decoded.cleanup();
  }
}
