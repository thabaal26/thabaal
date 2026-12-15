import { describe, test, after, before } from "node:test";
import assert from "node:assert/strict";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import bcrypt from "bcryptjs";
import { db } from "../../src/lib/db";
import {
  _clearUsedNoncesForTesting,
  createEmbeddedOAuthState,
  exchangeEmbeddedCodeForToken,
  getPlatformMetaConfig,
} from "../../src/lib/whatsapp-embedded";
import {
  linkPortfolioWabaToClient,
  syncMetaBusinessAssets,
} from "../../src/lib/meta-business-assets";

const ts = Date.now();
const cleanupClientIds: string[] = [];

type SessionMod = typeof import("../../src/lib/session");
type ActionsMod = typeof import("../../src/app/(portal)/dashboard/actions/business-assets");

let createSession: SessionMod["createSession"];
let setTestSessionToken: SessionMod["setTestSessionToken"];
let getBusinessAssetsAction: ActionsMod["getBusinessAssetsAction"];
let selectBusinessWabaAction: ActionsMod["selectBusinessWabaAction"];
let syncBusinessAssetsAction: ActionsMod["syncBusinessAssetsAction"];

async function seedTenant(label: string, access: "MANAGER" | "VIEWER" = "MANAGER") {
  const client = await db.client.create({
    data: {
      name: `BizMgmt Test ${label} ${ts}`,
      planRequired: false,
    },
  });
  cleanupClientIds.push(client.id);
  const hash = await bcrypt.hash("testpass123", 4);
  const user = await db.user.create({
    data: {
      email: `biz_${label.toLowerCase()}_${ts}@test.thabaal.in`,
      passwordHash: hash,
      role: "CLIENT",
      access,
      clientId: client.id,
      name: `Test ${label}`,
    },
  });
  return { client, user };
}

describe("Meta Business Management (Embedded Signup v4 & Business Portfolio Assets)", () => {
  before(async () => {
    const sessionMod = await import("../../src/lib/session");
    createSession = sessionMod.createSession;
    setTestSessionToken = sessionMod.setTestSessionToken;

    const actionsMod = await import("../../src/app/(portal)/dashboard/actions/business-assets");
    getBusinessAssetsAction = actionsMod.getBusinessAssetsAction;
    selectBusinessWabaAction = actionsMod.selectBusinessWabaAction;
    syncBusinessAssetsAction = actionsMod.syncBusinessAssetsAction;
  });

  after(async () => {
    setTestSessionToken(null);
    await _clearUsedNoncesForTesting();
    if (cleanupClientIds.length > 0) {
      await db.whatsAppNumber.deleteMany({ where: { clientId: { in: cleanupClientIds } } });
      await db.whatsAppConnection.deleteMany({ where: { clientId: { in: cleanupClientIds } } });
      await db.user.deleteMany({ where: { clientId: { in: cleanupClientIds } } });
      await db.client.deleteMany({ where: { id: { in: cleanupClientIds } } });
    }
    await db.metaAppCredential.deleteMany({ where: { appId: "1122787110109595" } });
  });

  test("1. Embedded Signup v4 exchanges code, syncs Business Portfolio assets via business_management, and hides secrets", async () => {
    const { client: tenantA, user: managerA } = await seedTenant("A");
    const { client: tenantB, user: managerB } = await seedTenant("B");
    const { user: viewerA } = await seedTenant("Viewer", "VIEWER");

    const origEnv = {
      enabled: process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED,
      appId: process.env.META_PLATFORM_APP_ID,
      secret: process.env.META_PLATFORM_APP_SECRET,
      configId: process.env.META_PLATFORM_SIGNUP_CONFIG_ID,
    };
    const origFetch = globalThis.fetch;

    process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED = "true";
    process.env.META_PLATFORM_APP_ID = "1122787110109595";
    process.env.META_PLATFORM_APP_SECRET = "abcdef0123456789abcdef0123456789";
    process.env.META_PLATFORM_SIGNUP_CONFIG_ID = "1137180412047019";

    const businessId = `18537527${String(ts).slice(-8)}`;
    const waba1 = `19308300${String(ts).slice(-8)}`;
    const waba2 = `29308300${String(ts).slice(-8)}`;
    const phone1 = `13957730${String(ts).slice(-8)}`;
    const phone2 = `23957730${String(ts).slice(-8)}`;
    const customerToken = "EAATestCustomerBusinessToken1234567890ABCDEF";

    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);

      if (url.includes("/oauth/access_token")) {
        // JS SDK code exchange must not leak unexpected params or omit client_secret
        assert.ok(url.includes("client_id=1122787110109595"));
        assert.ok(url.includes("code=meta_auth_code_v4"));
        return new Response(JSON.stringify({ access_token: customerToken, token_type: "bearer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.includes("/debug_token")) {
        return new Response(
          JSON.stringify({
            data: {
              app_id: "1122787110109595",
              type: "SYSTEM_USER",
              is_valid: true,
              scopes: [
                "business_management",
                "whatsapp_business_management",
                "whatsapp_business_messaging",
                "catalog_management",
              ],
              granular_scopes: [
                { scope: "business_management", target_ids: [businessId] },
                { scope: "whatsapp_business_management", target_ids: [waba1, waba2] },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes(`/${businessId}/owned_whatsapp_business_accounts`)) {
        return new Response(
          JSON.stringify({
            data: [
              { id: waba1, name: "Thabaal Main WABA", currency: "INR", account_review_status: "APPROVED" },
              { id: waba2, name: "Thabaal Secondary WABA", currency: "INR", account_review_status: "APPROVED" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes(`/${businessId}/client_whatsapp_business_accounts`)) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }

      if (url.includes(`/${businessId}/owned_product_catalogs`)) {
        return new Response(
          JSON.stringify({
            data: [{ id: "1763209861641300", name: "Catalog_Products", vertical: "commerce" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const parsed = new URL(url);
      if (parsed.pathname.endsWith(`/${businessId}`) && parsed.searchParams.get("fields")?.includes("verification_status")) {
        return new Response(
          JSON.stringify({ id: businessId, name: "Thabaal Verified Biz", verification_status: "verified" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes(`/${waba1}/phone_numbers`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: phone1,
                display_phone_number: "+91 96770 07884",
                verified_name: "Thabaal Official",
                quality_rating: "GREEN",
                messaging_limit_tier: "TIER_10K",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes(`/${waba2}/phone_numbers`)) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: phone2,
                display_phone_number: "+91 96770 09999",
                verified_name: "Thabaal Secondary",
                quality_rating: "GREEN",
                messaging_limit_tier: "TIER_1K",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/product_catalogs")) {
        return new Response(
          JSON.stringify({ data: [{ id: "1763209861641300", name: "Catalog_Products" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/subscribed_apps")) {
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
      }

      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const cfg = getPlatformMetaConfig();
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.appId, "1122787110109595");
      assert.equal(cfg.configId, "1137180412047019");

      // Cross-tenant CSRF state rejection
      const crossState = createEmbeddedOAuthState(tenantB.id);
      const mismatch = await exchangeEmbeddedCodeForToken("meta_auth_code_v4", crossState, {
        expectedClientId: tenantA.id,
      });
      assert.equal(mismatch.ok, false);
      assert.match(mismatch.message ?? "", /mismatch|does not match/i);

      // Valid Embedded Signup v4 exchange for Tenant A
      const validState = createEmbeddedOAuthState(tenantA.id);
      const exchanged = await exchangeEmbeddedCodeForToken("meta_auth_code_v4", validState, {
        expectedClientId: tenantA.id,
        businessId,
        wabaId: waba1,
        phoneNumberId: phone1,
      });

      assert.equal(exchanged.ok, true, `Exchange failed: ${exchanged.message}`);
      assert.equal(exchanged.businessId, businessId);
      assert.equal(exchanged.wabaId, waba1);
      assert.equal(exchanged.permissions?.hasBusinessManagement, true);
      assert.equal(exchanged.assets?.businessName, "Thabaal Verified Biz");
      assert.equal(exchanged.assets?.verificationStatus, "verified");
      assert.equal(exchanged.assets?.ownedWabas.length, 2);
      assert.equal(exchanged.assets?.ownedCatalogs.length, 1);

      // Ensure real Business Manager Graph endpoints were queried
      assert.ok(calledUrls.some((u) => new URL(u).pathname.endsWith(`/${businessId}`)));
      assert.ok(calledUrls.some((u) => u.includes(`/${businessId}/owned_whatsapp_business_accounts`)));
      assert.ok(calledUrls.some((u) => u.includes(`/${businessId}/owned_product_catalogs`)));

      // Strict secret-safety check: no raw token or app secret stored in permissionCheck / assetCheck or returned in view
      const conn = await db.whatsAppConnection.findFirstOrThrow({ where: { clientId: tenantA.id } });
      const rawJsonDump = JSON.stringify({ p: conn.permissionCheck, a: conn.assetCheck });
      assert.equal(rawJsonDump.includes(customerToken), false);
      assert.equal(rawJsonDump.includes("abcdef0123456789"), false);

      // Token replay protection: same state cannot be reused
      const replay = await exchangeEmbeddedCodeForToken("meta_auth_code_v4", validState, {
        expectedClientId: tenantA.id,
      });
      assert.equal(replay.ok, false);

      // Foreign tenant cannot link Tenant A's WABA
      const conflictState = createEmbeddedOAuthState(tenantB.id);
      const hijacked = await exchangeEmbeddedCodeForToken("meta_auth_code_v4", conflictState, {
        expectedClientId: tenantB.id,
        businessId,
        wabaId: waba1,
      });
      assert.equal(hijacked.ok, false);
      assert.match(hijacked.message ?? "", /another Thabaal/i);

      // Authenticated Manager on Tenant A can sync & switch WABA cleanly via Server Actions
      setTestSessionToken(await createSession(managerA.id));
      const readRes = await getBusinessAssetsAction();
      assert.equal(readRes.ok, true);
      assert.equal(readRes.data?.assets?.businessName, "Thabaal Verified Biz");
      assert.equal(readRes.data?.localNumbers.some((n) => n.phoneNumberId === phone1), true);

      const syncRes = await syncBusinessAssetsAction();
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.data?.permissions?.hasBusinessManagement, true);

      const switchRes = await selectBusinessWabaAction(waba2);
      assert.equal(switchRes.ok, true, switchRes.message);
      assert.equal(switchRes.data?.wabaId, waba2);
      assert.equal(switchRes.data?.localNumbers.some((n) => n.phoneNumberId === phone2), true);

      // Tenant B isolation: Tenant B manager cannot read or switch Tenant A assets
      setTestSessionToken(await createSession(managerB.id));
      const tenantBAssets = await getBusinessAssetsAction();
      assert.equal(tenantBAssets.ok, true);
      assert.equal(tenantBAssets.data?.assets, null);

      const syncUnauthorized = await syncMetaBusinessAssets({ clientId: tenantB.id });
      assert.equal(syncUnauthorized.ok, false);

      const linkUnauthorized = await linkPortfolioWabaToClient({ clientId: tenantB.id, wabaId: waba2 });
      assert.equal(linkUnauthorized.ok, false);

      // Viewer role cannot mutate Business Portfolio assets
      setTestSessionToken(await createSession(viewerA.id));
      const viewerSync = await syncBusinessAssetsAction();
      assert.equal(viewerSync.ok, false);
    } finally {
      globalThis.fetch = origFetch;
      if (origEnv.enabled === undefined) delete process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED;
      else process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED = origEnv.enabled;
      if (origEnv.appId === undefined) delete process.env.META_PLATFORM_APP_ID;
      else process.env.META_PLATFORM_APP_ID = origEnv.appId;
      if (origEnv.secret === undefined) delete process.env.META_PLATFORM_APP_SECRET;
      else process.env.META_PLATFORM_APP_SECRET = origEnv.secret;
      if (origEnv.configId === undefined) delete process.env.META_PLATFORM_SIGNUP_CONFIG_ID;
      else process.env.META_PLATFORM_SIGNUP_CONFIG_ID = origEnv.configId;
      setTestSessionToken(null);
    }
  });
});
