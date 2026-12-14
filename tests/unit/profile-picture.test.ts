import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { parseImageDimensions, validateProfilePictureAsset } from "../../src/lib/media";
import { storePublicImage } from "../../src/lib/uploaded-image";
import {
  getMetaBusinessProfile,
  updateMetaBusinessProfilePicture,
  waConfig,
} from "../../src/lib/whatsapp";

function makePngBuffer(width: number, height: number): Buffer {
  // Minimal valid PNG binary structure: Signature + IHDR chunk + IEND chunk
  const buf = Buffer.alloc(8 + 25 + 12);
  // PNG magic
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // 8-bit
  buf[25] = 6; // RGBA
  // IEND chunk at 33
  buf.writeUInt32BE(0, 33);
  buf.write("IEND", 37, "ascii");
  return buf;
}

function makeJpegBuffer(width: number, height: number): Buffer {
  // Minimal valid JPEG binary: SOI + APP0 (16 bytes) + SOF0 (11 bytes) + EOI
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, // APP0 length=16
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, // SOF0 length=11
    0x08, // 8-bit precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // 3 components
    0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

describe("Business & WhatsApp Profile Picture (DP) Feature", () => {
  const suffix = Date.now().toString(36);
  let liveClientId = "";
  let demoClientId = "";
  let otherClientId = "";

  let liveManagerId = "";
  let liveStaffId = "";
  let liveViewerId = "";
  let otherManagerId = "";

  let num1Id = "";
  let num2Id = "";
  let otherNumId = "";

  let uploadedLiveUrl = "";
  let uploadedOtherUrl = "";
  let uploadedSmallUrl = "";
  let uploadedLandscapeUrl = "";

  let createSession: (userId: string) => Promise<string>;
  let setTestSessionToken: (token: string | null) => void;
  let getProfilePictureWorkspace: typeof import("../../src/app/(portal)/dashboard/actions/profile-picture").getProfilePictureWorkspace;
  let saveProfilePictureAction: typeof import("../../src/app/(portal)/dashboard/actions/profile-picture").saveProfilePictureAction;
  let importWhatsAppDpToSidebarAction: typeof import("../../src/app/(portal)/dashboard/actions/profile-picture").importWhatsAppDpToSidebarAction;
  let removeSidebarProfilePictureAction: typeof import("../../src/app/(portal)/dashboard/actions/profile-picture").removeSidebarProfilePictureAction;

  before(async () => {
    const session = await import("../../src/lib/session");
    createSession = session.createSession;
    setTestSessionToken = session.setTestSessionToken;

    const actions = await import("../../src/app/(portal)/dashboard/actions/profile-picture");
    getProfilePictureWorkspace = actions.getProfilePictureWorkspace;
    saveProfilePictureAction = actions.saveProfilePictureAction;
    importWhatsAppDpToSidebarAction = actions.importWhatsAppDpToSidebarAction;
    removeSidebarProfilePictureAction = actions.removeSidebarProfilePictureAction;

    const [liveClient, demoClient, otherClient] = await Promise.all([
      db.client.create({
        data: {
          name: `Arumugam DP Test ${suffix}`,
          workspaceMode: "LIVE_ACTIVE",
          waBusinessAccountId: `waba_live_${suffix}`,
          waPhoneNumberId: `ph_live_1_${suffix}`,
          waToken: "EAA_test_live_token",
        },
      }),
      db.client.create({
        data: {
          name: `DEMO_Clinic_${suffix}`,
          workspaceMode: "DEMO",
          waBusinessAccountId: `waba_demo_${suffix}`,
          waPhoneNumberId: `ph_demo_1_${suffix}`,
          waToken: "EAA_test_demo_token",
        },
      }),
      db.client.create({
        data: {
          name: `Other Pharmacy ${suffix}`,
          workspaceMode: "LIVE_ACTIVE",
          waBusinessAccountId: `waba_other_${suffix}`,
          waPhoneNumberId: `ph_other_1_${suffix}`,
          waToken: "EAA_test_other_token",
        },
      }),
    ]);

    liveClientId = liveClient.id;
    demoClientId = demoClient.id;
    otherClientId = otherClient.id;

    const [lm, ls, lv, om] = await Promise.all([
      db.user.create({
        data: {
          email: `live-mgr-${suffix}@test.local`,
          passwordHash: "hash",
          role: "CLIENT",
          access: "MANAGER",
          name: "Manager",
          clientId: liveClientId,
        },
      }),
      db.user.create({
        data: {
          email: `live-staff-${suffix}@test.local`,
          passwordHash: "hash",
          role: "CLIENT",
          access: "STAFF",
          name: "Staff",
          clientId: liveClientId,
        },
      }),
      db.user.create({
        data: {
          email: `live-viewer-${suffix}@test.local`,
          passwordHash: "hash",
          role: "CLIENT",
          access: "VIEWER",
          name: "Viewer",
          clientId: liveClientId,
        },
      }),
      db.user.create({
        data: {
          email: `other-mgr-${suffix}@test.local`,
          passwordHash: "hash",
          role: "CLIENT",
          access: "MANAGER",
          name: "Other Manager",
          clientId: otherClientId,
        },
      }),
    ]);

    liveManagerId = lm.id;
    liveStaffId = ls.id;
    liveViewerId = lv.id;
    otherManagerId = om.id;

    const [n1, n2, nd, no] = await Promise.all([
      db.whatsAppNumber.create({
        data: {
          clientId: liveClientId,
          label: "Main",
          phoneNumberId: `ph_live_1_${suffix}`,
          businessAccountId: `waba_live_${suffix}`,
          displayPhone: "+91 96294 41333",
          verifiedName: "Arumugam Medicals",
          isDefault: true,
        },
      }),
      db.whatsAppNumber.create({
        data: {
          clientId: liveClientId,
          label: "Wholesale",
          phoneNumberId: `ph_live_2_${suffix}`,
          businessAccountId: `waba_live_${suffix}`,
          displayPhone: "+91 94999 00439",
          verifiedName: "Arumugam Wholesale",
          isDefault: false,
        },
      }),
      db.whatsAppNumber.create({
        data: {
          clientId: demoClientId,
          label: "Demo Line",
          phoneNumberId: `ph_demo_1_${suffix}`,
          businessAccountId: `waba_demo_${suffix}`,
          displayPhone: "+91 90000 00001",
          verifiedName: "Demo Clinic",
          isDefault: true,
        },
      }),
      db.whatsAppNumber.create({
        data: {
          clientId: otherClientId,
          label: "Other Line",
          phoneNumberId: `ph_other_1_${suffix}`,
          businessAccountId: `waba_other_${suffix}`,
          displayPhone: "+91 99999 88888",
          verifiedName: "Other Pharmacy",
          isDefault: true,
        },
      }),
    ]);

    num1Id = n1.id;
    num2Id = n2.id;
    otherNumId = no.id;
    assert.ok(nd.id);

    uploadedLiveUrl = await storePublicImage({
      bytes: makePngBuffer(640, 640),
      contentType: "image/png",
      filename: "square-640.png",
      clientId: liveClientId,
      isPublic: false,
    });
    uploadedOtherUrl = await storePublicImage({
      bytes: makeJpegBuffer(512, 512),
      contentType: "image/jpeg",
      filename: "other-512.jpg",
      clientId: otherClientId,
      isPublic: false,
    });
    uploadedSmallUrl = await storePublicImage({
      bytes: makePngBuffer(120, 120),
      contentType: "image/png",
      filename: "small-120.png",
      clientId: liveClientId,
      isPublic: false,
    });
    uploadedLandscapeUrl = await storePublicImage({
      bytes: makeJpegBuffer(800, 400),
      contentType: "image/jpeg",
      filename: "landscape-800x400.jpg",
      clientId: liveClientId,
      isPublic: false,
    });
  });

  after(async () => {
    setTestSessionToken(null);
    await db.portalUploadedImage.deleteMany({
      where: { clientId: { in: [liveClientId, demoClientId, otherClientId] } },
    });
    await db.user.deleteMany({
      where: { clientId: { in: [liveClientId, demoClientId, otherClientId] } },
    });
    await db.whatsAppNumber.deleteMany({
      where: { clientId: { in: [liveClientId, demoClientId, otherClientId] } },
    });
    await db.client.deleteMany({
      where: { id: { in: [liveClientId, demoClientId, otherClientId] } },
    });
  });

  test("1. parseImageDimensions extracts exact PNG IHDR and JPEG SOF0 dimensions", () => {
    const pngDims = parseImageDimensions(makePngBuffer(640, 640));
    assert.deepEqual(pngDims, { width: 640, height: 640, mimeType: "image/png" });

    const jpgDims = parseImageDimensions(makeJpegBuffer(1024, 512));
    assert.deepEqual(jpgDims, { width: 1024, height: 512, mimeType: "image/jpeg" });

    assert.equal(parseImageDimensions(Buffer.from("not an image")), null);
  });

  test("2. validateProfilePictureAsset enforces >=192px, 1:1 square, non-ephemeral, and tenant isolation", async () => {
    const okSquare = await validateProfilePictureAsset(uploadedLiveUrl, liveClientId);
    assert.equal(okSquare.ok, true);
    if (okSquare.ok) {
      assert.equal(okSquare.width, 640);
      assert.equal(okSquare.height, 640);
    }

    const tooSmall = await validateProfilePictureAsset(uploadedSmallUrl, liveClientId);
    assert.equal(tooSmall.ok, false);
    if (!tooSmall.ok) assert.match(tooSmall.reason, /192/);

    const nonSquare = await validateProfilePictureAsset(uploadedLandscapeUrl, liveClientId);
    assert.equal(nonSquare.ok, false);
    if (!nonSquare.ok) assert.match(nonSquare.reason, /1:1 square/i);

    const ephemeral = await validateProfilePictureAsset("https://pps.whatsapp.net/v/t61.24694-24/sample.jpg", liveClientId);
    assert.equal(ephemeral.ok, false);
    if (!ephemeral.ok) assert.match(ephemeral.reason, /Temporary Meta CDN/i);

    const crossTenant = await validateProfilePictureAsset(uploadedOtherUrl, liveClientId);
    assert.equal(crossTenant.ok, false);
    if (!crossTenant.ok) assert.match(crossTenant.reason, /Tenant isolation violation/i);
  });

  test("3. Demo workspace simulates Meta WhatsApp DP writes & skips external HTTP requests", async () => {
    const realFetch = globalThis.fetch;
    let remoteCalls = 0;
    globalThis.fetch = (async () => {
      remoteCalls++;
      return new Response("{}", { status: 500 });
    }) as typeof fetch;

    try {
      const cfg = waConfig({
        token: "EAA_demo",
        phoneNumberId: `ph_demo_1_${suffix}`,
        businessAccountId: `waba_demo_${suffix}`,
        clientId: demoClientId,
      });

      const getRes = await getMetaBusinessProfile(cfg);
      assert.equal(getRes.ok, false);
      if (!getRes.ok) assert.equal(getRes.simulated, true);

      const demoSquareUrl = await storePublicImage({
        bytes: makePngBuffer(320, 320),
        contentType: "image/png",
        filename: "demo-320.png",
        clientId: demoClientId,
        isPublic: false,
      });
      const updRes = await updateMetaBusinessProfilePicture(cfg, demoSquareUrl);
      assert.equal(updRes.ok, true);
      if (updRes.ok) assert.equal(updRes.simulated, true);
      assert.equal(remoteCalls, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("4. Live Meta DP upload uses Resumable Upload API -> profile_picture_handle and fetches profile", async () => {
    const realFetch = globalThis.fetch;
    const calls: { url: string; method: string; body?: string }[] = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.endsWith("/app")) {
        return new Response(JSON.stringify({ id: "40331317056516740" }), { status: 200 });
      }
      if (url.includes("/40331317056516740/uploads")) {
        return new Response(JSON.stringify({ id: "upload:session_123" }), { status: 200 });
      }
      if (url.endsWith("/upload:session_123")) {
        return new Response(JSON.stringify({ h: "4::meta_handle_abc" }), { status: 200 });
      }
      if (url.includes("/whatsapp_business_profile") && method === "POST") {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes("/whatsapp_business_profile") && method === "GET") {
        return new Response(
          JSON.stringify({ data: [{ profile_picture_url: "https://pps.whatsapp.net/v/t61.24694-24/new_dp.jpg" }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: "Unexpected URL", code: 500 } }), { status: 400 });
    }) as typeof fetch;

    try {
      const cfg = waConfig({
        token: "EAA_live",
        phoneNumberId: `ph_live_1_${suffix}`,
        businessAccountId: `waba_live_${suffix}`,
        clientId: liveClientId,
      });

      const res = await updateMetaBusinessProfilePicture(cfg, uploadedLiveUrl);
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.simulated, false);
        assert.equal(res.profilePictureUrl, "https://pps.whatsapp.net/v/t61.24694-24/new_dp.jpg");
      }

      const postCall = calls.find((c) => c.method === "POST" && c.url.includes("/whatsapp_business_profile"));
      assert.ok(postCall);
      assert.deepEqual(JSON.parse(postCall.body!), {
        messaging_product: "whatsapp",
        profile_picture_handle: "4::meta_handle_abc",
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("5. Server actions enforce RBAC (STAFF/VIEWER/anon denied) and strict cross-tenant isolation", async () => {
    setTestSessionToken(null);
    assert.equal(await getProfilePictureWorkspace(), null);
    await assert.rejects(
      () =>
        saveProfilePictureAction({
          imageUrl: uploadedLiveUrl,
          updateSidebar: true,
          numberIds: [],
        }),
      /NEXT_REDIRECT/,
    );

    // STAFF denied
    setTestSessionToken(await createSession(liveStaffId));
    const staffWs = await getProfilePictureWorkspace();
    assert.ok(staffWs);
    assert.equal(staffWs.canChange, false);
    const staffSave = await saveProfilePictureAction({
      imageUrl: uploadedLiveUrl,
      updateSidebar: true,
      numberIds: [],
    });
    assert.equal(staffSave.ok, false);

    // VIEWER denied
    setTestSessionToken(await createSession(liveViewerId));
    const viewerRemove = await removeSidebarProfilePictureAction();
    assert.equal(viewerRemove.ok, false);

    // Other tenant MANAGER cannot touch liveClient's numbers or uploaded asset
    setTestSessionToken(await createSession(otherManagerId));
    const hijackNumber = await saveProfilePictureAction({
      clientId: liveClientId, // must be ignored for CLIENT users
      imageUrl: uploadedOtherUrl,
      updateSidebar: false,
      numberIds: [num1Id],
    });
    assert.equal(hijackNumber.ok, false);
    assert.match(hijackNumber.message, /does not belong/i);

    const hijackAsset = await saveProfilePictureAction({
      imageUrl: uploadedLiveUrl, // owned by liveClientId!
      updateSidebar: true,
      numberIds: [],
    });
    assert.equal(hijackAsset.ok, false);
    assert.match(hijackAsset.message, /Tenant isolation violation/i);

    const untouchedLive = await db.client.findUnique({ where: { id: liveClientId }, select: { logoUrl: true } });
    assert.equal(untouchedLive?.logoUrl, null);
    assert.ok(otherNumId);
  });

  test("6. Multi-number partial outcome persists Sidebar logoUrl cleanly & reports exact per-number Meta status", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/app")) return new Response(JSON.stringify({ id: "40331317056516740" }), { status: 200 });
      if (url.includes("/uploads")) return new Response(JSON.stringify({ id: "upload:s1" }), { status: 200 });
      if (url.includes("/upload:s1")) return new Response(JSON.stringify({ h: "4::h1" }), { status: 200 });

      // Num 1 succeeds; Num 2 fails with Meta #10 permission error
      if (url.includes(`ph_live_1_${suffix}/whatsapp_business_profile`)) {
        if (method === "POST") return new Response(JSON.stringify({ success: true }), { status: 200 });
        return new Response(JSON.stringify({ data: [{ profile_picture_url: "https://pps.whatsapp.net/v/t61/n1.jpg" }] }), { status: 200 });
      }
      if (url.includes(`ph_live_2_${suffix}/whatsapp_business_profile`)) {
        return new Response(
          JSON.stringify({ error: { message: "(#10) Application does not have permission for this action", code: 10 } }),
          { status: 400 },
        );
      }
      return new Response("{}", { status: 400 });
    }) as typeof fetch;

    try {
      setTestSessionToken(await createSession(liveManagerId));

      const res = await saveProfilePictureAction({
        imageUrl: uploadedLiveUrl,
        updateSidebar: true,
        numberIds: [num1Id, num2Id],
      });

      const expectedLogo = `/api/upload/${uploadedLiveUrl.split("/").pop()!}`;
      assert.equal(res.ok, true);
      assert.equal(res.sidebarUpdated, true);
      assert.equal(res.logoUrl, expectedLogo);
      assert.equal(res.results?.length, 2);

      const r1 = res.results!.find((r) => r.numberId === num1Id);
      const r2 = res.results!.find((r) => r.numberId === num2Id);
      assert.equal(r1?.ok, true);
      assert.equal(r2?.ok, false);
      assert.match(r2?.error ?? "", /whatsapp_business_management/i);

      const savedClient = await db.client.findUnique({ where: { id: liveClientId }, select: { logoUrl: true } });
      const expectedId = uploadedLiveUrl.split("/").pop()!;
      assert.equal(savedClient?.logoUrl, `/api/upload/${expectedId}`);
      assert.equal(res.logoUrl, `/api/upload/${expectedId}`);

      // Plain http:// to external hosts must be rejected cleanly
      const badHttp = await saveProfilePictureAction({
        imageUrl: "http://evil.example.com/payload.jpg",
        updateSidebar: true,
        numberIds: [],
      });
      assert.equal(badHttp.ok, false);

      // Remove clears Sidebar DP cleanly back to null
      const rem = await removeSidebarProfilePictureAction();
      assert.equal(rem.ok, true);
      const clearedClient = await db.client.findUnique({ where: { id: liveClientId }, select: { logoUrl: true } });
      assert.equal(clearedClient?.logoUrl, null);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("7. importWhatsAppDpToSidebarAction fails closed when Meta URL is missing or non-HTTPS", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ profile_picture_url: "http://127.0.0.1/evil.jpg" }] }), { status: 200 })) as typeof fetch;

    try {
      setTestSessionToken(await createSession(liveManagerId));
      const res = await importWhatsAppDpToSidebarAction({ numberId: num1Id });
      assert.equal(res.ok, false);
      assert.match(res.message, /does not have a live profile photo/i);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
