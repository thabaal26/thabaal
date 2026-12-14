import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  canonicalMimeFromFilename,
  detectMagicUploadType,
  isImageFileCandidate,
  normalizeUploadMime,
  resolveVerifiedUploadType,
} from "../../src/lib/image-upload";
import { shrinkImage } from "../../src/lib/shrink-image";
import { validateDraft, type TemplateDraft } from "../../src/lib/template";

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const HTML_BYTES = new TextEncoder().encode("<html><script>alert(1)</script></html>");

describe("All-format image upload normalization, magic-byte security & template URL rules", () => {
  test("1. normalizes real-world browser/OS MIME aliases to canonical upload types", () => {
    assert.equal(normalizeUploadMime("image/jpg"), "image/jpeg");
    assert.equal(normalizeUploadMime("image/pjpeg"), "image/jpeg");
    assert.equal(normalizeUploadMime("image/jfif"), "image/jpeg");
    assert.equal(normalizeUploadMime("IMAGE/JPEG; charset=utf-8"), "image/jpeg");
    assert.equal(normalizeUploadMime("image/x-png"), "image/png");
    assert.equal(normalizeUploadMime("image/png"), "image/png");
    assert.equal(normalizeUploadMime("image/webp"), "image/webp");
    assert.equal(normalizeUploadMime("application/pdf"), "application/pdf");
    assert.equal(normalizeUploadMime("text/html"), null);
  });

  test("2. detects image candidates cleanly including uppercase extensions & empty OS file.type", () => {
    for (const ext of ["JPG", "jpg", "jpeg", "JPEG", "png", "PNG", "webp", "gif", "bmp", "avif", "heic", "svg"]) {
      assert.equal(isImageFileCandidate({ name: `offer-banner.${ext}`, type: "" }), true, ext);
      assert.equal(isImageFileCandidate({ name: `offer-banner.${ext}`, type: "application/octet-stream" }), true, ext);
    }
    assert.equal(isImageFileCandidate({ name: "photo.jpg", type: "image/jpeg" }), true);
    assert.equal(isImageFileCandidate({ name: "photo.webp", type: "image/webp" }), true);
    assert.equal(isImageFileCandidate({ name: "malicious.html", type: "text/html" }), false);
    assert.equal(isImageFileCandidate({ name: "customers.csv", type: "" }), false);
    assert.equal(canonicalMimeFromFilename("PHOTO.JPEG"), "image/jpeg");
    assert.equal(canonicalMimeFromFilename("logo.PNG"), "image/png");
    assert.equal(canonicalMimeFromFilename("hero.WebP"), "image/webp");
  });

  test("3. magic-byte verification allows valid aliases/empty types and blocks renamed non-images", () => {
    assert.equal(detectMagicUploadType(JPEG_BYTES), "image/jpeg");
    assert.equal(detectMagicUploadType(PNG_BYTES), "image/png");
    assert.equal(detectMagicUploadType(WEBP_BYTES), "image/webp");
    assert.equal(detectMagicUploadType(PDF_BYTES), "application/pdf");
    assert.equal(detectMagicUploadType(HTML_BYTES), null);

    // Valid uploads with alias or empty Content-Type
    assert.equal(resolveVerifiedUploadType("image/jpg", JPEG_BYTES), "image/jpeg");
    assert.equal(resolveVerifiedUploadType("image/pjpeg", JPEG_BYTES), "image/jpeg");
    assert.equal(resolveVerifiedUploadType("", JPEG_BYTES), "image/jpeg");
    assert.equal(resolveVerifiedUploadType("application/octet-stream", JPEG_BYTES), "image/jpeg");
    assert.equal(resolveVerifiedUploadType("image/x-png", PNG_BYTES), "image/png");
    assert.equal(resolveVerifiedUploadType("", PNG_BYTES), "image/png");
    assert.equal(resolveVerifiedUploadType("image/webp", WEBP_BYTES), "image/webp");
    // Misnamed .jpg whose bytes are real WebP gets canonical image/webp (not rejected!)
    assert.equal(resolveVerifiedUploadType("image/jpeg", WEBP_BYTES), "image/webp");
    // PDF works with canonical type or empty octet-stream
    assert.equal(resolveVerifiedUploadType("application/pdf", PDF_BYTES), "application/pdf");

    // Spoofed/malicious files MUST be rejected
    assert.equal(resolveVerifiedUploadType("image/jpeg", HTML_BYTES), null);
    assert.equal(resolveVerifiedUploadType("image/png", HTML_BYTES), null);
    assert.equal(resolveVerifiedUploadType("text/html", JPEG_BYTES), null);
    assert.equal(resolveVerifiedUploadType("image/jpeg", PDF_BYTES), null);
  });

  test("4. shrinkImage normalizes small native JPG/PNG MIME aliases safely without corrupting bytes", async () => {
    const emptyMimeJpg = new File([JPEG_BYTES], "OFFER.JPG", { type: "" });
    const outJpg = await shrinkImage(emptyMimeJpg, { forceMetaCompatible: true });
    assert.equal(outJpg.type, "image/jpeg");
    assert.ok(outJpg.name.endsWith(".jpg"));
    assert.deepEqual(new Uint8Array(await outJpg.arrayBuffer()), JPEG_BYTES);

    const aliasPng = new File([PNG_BYTES], "banner.PNG", { type: "image/x-png" });
    const outPng = await shrinkImage(aliasPng, { forceMetaCompatible: true });
    assert.equal(outPng.type, "image/png");
    assert.ok(outPng.name.endsWith(".png"));

    const pdf = new File([PDF_BYTES], "invoice.pdf", { type: "application/pdf" });
    const outPdf = await shrinkImage(pdf);
    assert.equal(outPdf.type, "application/pdf");
  });

  test("5. validateDraft accepts public HTTPS & portal /api/upload URLs while rejecting external HTTP URLs", () => {
    const base: TemplateDraft = {
      name: "summer_offer",
      language: "en",
      category: "MARKETING",
      headerType: "IMAGE",
      headerText: "",
      headerMediaUrl: "",
      body: "Hi {{1}}, enjoy 10% off today!",
      footer: "",
      buttons: [],
      variables: {},
      codeExpiryMins: null,
      securityNote: false,
    };
    assert.equal(validateDraft({ ...base, headerMediaUrl: "https://www.thabaal.in/api/upload/abc123.jpg" }).length, 0);
    assert.equal(validateDraft({ ...base, headerMediaUrl: "http://localhost:3200/api/upload/abc123.jpg" }).length, 0);
    assert.equal(validateDraft({ ...base, headerMediaUrl: "/api/upload/abc123.jpg" }).length, 0);
    assert.ok(
      validateDraft({ ...base, headerMediaUrl: "http://insecure.example.com/offer.jpg" }).some((e) =>
        e.includes("public https:// URL"),
      ),
    );
  });
});
