import { NextResponse, type NextRequest } from "next/server";
import { requireManager } from "@/lib/session";
import { storePublicImage } from "@/lib/uploaded-image";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";

export const dynamic = "force-dynamic";

// Vercel caps a request body at 4.5 MB, so media uploads go up to 4 MB.
import { MAX_UPLOAD_BYTES, resolveVerifiedUploadType } from "@/lib/image-upload";

/**
 * Stores a template header image or reply attachment in Vercel Blob (or built-in PostgreSQL fallback) and returns its public link.
 * Public because WhatsApp downloads the file by that link; only admins/managers can upload.
 */
export async function POST(req: NextRequest) {
  const originCheck = verifySameOrigin(req);
  if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

  const s = await requireManager();
  if ("denied" in s) return NextResponse.json({ error: s.denied }, { status: 403 });

  const declaredType = req.headers.get("content-type") ?? "";
  const size = Number(req.headers.get("content-length") ?? 0);
  if (size > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "That file is over 4 MB." }, { status: 400 });

  const name = (req.nextUrl.searchParams.get("filename") ?? "image").replace(/[^\w.-]+/g, "-").slice(-80);
  try {
    const bytes = await req.arrayBuffer();
    if (!bytes.byteLength) return NextResponse.json({ error: "No file received." }, { status: 400 });
    if (bytes.byteLength > MAX_UPLOAD_BYTES) return NextResponse.json({ error: "That file is over 4 MB." }, { status: 400 });
    const verifiedType = resolveVerifiedUploadType(
      declaredType,
      new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength)),
    );
    if (!verifiedType) {
      return NextResponse.json(
        { error: "Only JPG, JPEG, PNG, WebP images or PDF files can be used." },
        { status: 400 },
      );
    }
    const clientId = s.clientId ?? (s.isAdmin ? req.nextUrl.searchParams.get("clientId") || null : null);
    // Remediation F-03: Every new upload strictly defaults to private (isPublic: false).
    // The purpose query parameter NEVER independently authorizes public visibility.
    // Public promotion requires verified, approved template association under the explicit lifecycle policy.
    const isPublic = false;

    const url = await storePublicImage({
      bytes,
      contentType: verifiedType,
      filename: name,
      origin: req.nextUrl.origin,
      isPublic: false,
      clientId: clientId ?? undefined,
    });
    return NextResponse.json({ url, isPublic: false, mimeType: verifiedType });
  } catch (e) {
    console.error("Image upload failed", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "Upload failed" }, { status: 500 });
  }
}
