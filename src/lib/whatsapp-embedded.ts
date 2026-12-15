import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "./db";
import { normalizeGraphVersion } from "./graph-version";
import {
  buildPermissionSnapshot,
  inspectMetaAccessToken,
  linkPortfolioWabaToClient,
  sanitizeMetaText,
  syncMetaBusinessAssets,
  type BusinessAssetSnapshot,
  type PermissionCheckSnapshot,
} from "./meta-business-assets";

/**
 * Feature flag for Meta Tech Provider Embedded Signup.
 * Defaults strictly to false until official Tech Provider access is verified.
 */
export function isEmbeddedSignupEnabled(): boolean {
  return process.env.WHATSAPP_EMBEDDED_SIGNUP_ENABLED === "true";
}

export interface PlatformMetaConfig {
  appId: string | null;
  configId: string | null;
  graphVersion: string;
  enabled: boolean;
}

export function getPlatformMetaConfig(): PlatformMetaConfig {
  const appId =
    process.env.META_PLATFORM_APP_ID?.trim() ||
    process.env.META_APP_ID?.trim() ||
    "1122787110109595";
  const configId =
    process.env.META_PLATFORM_SIGNUP_CONFIG_ID?.trim() ||
    process.env.META_SIGNUP_CONFIG_ID?.trim() ||
    "1137180412047019";
  const graphVersion = normalizeGraphVersion(
    process.env.META_PLATFORM_GRAPH_API_VERSION || process.env.META_GRAPH_VERSION,
  );
  const enabled = isEmbeddedSignupEnabled();

  return { appId, configId, graphVersion, enabled };
}

export function getPlatformAppSecret(): string | null {
  return process.env.META_PLATFORM_APP_SECRET?.trim() || process.env.META_APP_SECRET?.trim() || null;
}

/** Builds a fallback standard Meta OAuth redirect URL pointing to /auth/whatsapp/callback with signed state. */
export function buildMetaOAuthRedirectUrl(state: string, origin = "https://www.thabaal.in"): string | null {
  const config = getPlatformMetaConfig();
  if (!config.appId || !config.configId) return null;
  const redirectUri = `${origin.replace(/\/+$/, "")}/auth/whatsapp/callback`;
  const params = new URLSearchParams({
    client_id: config.appId,
    config_id: config.configId,
    response_type: "code",
    override_default_response_type: "true",
    redirect_uri: redirectUri,
    state,
    extras: JSON.stringify({ setup: {} }),
  });
  return `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${params.toString()}`;
}

function getOAuthSigningSecret(): string {
  const secret = process.env.AUTH_SECRET || process.env.DATA_ENC_KEY || process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("AUTH_SECRET or DATA_ENC_KEY must be configured in production for OAuth state security.");
    }
    return "ephemeral_dev_state_secret_thabaal";
  }
  return secret;
}

// In-memory single-use nonce tracker with 15-minute TTL
const usedNonces = new Map<string, number>();

function pruneExpiredNonces(now: number) {
  for (const [nonce, expiresAt] of usedNonces.entries()) {
    if (expiresAt <= now) {
      usedNonces.delete(nonce);
    }
  }
}

/** Exported strictly for automated test teardown/isolation */
export async function _clearUsedNoncesForTesting(): Promise<void> {
  usedNonces.clear();
  try {
    await db.revokedMediaToken.deleteMany({
      where: { tokenHash: { startsWith: "oauth_nonce:" } },
    });
  } catch {}
}

/**
 * Generates a tamper-proof signed OAuth state string binding the tenant (clientId)
 * to prevent CSRF and cross-tenant hijacking during Embedded Signup.
 */
export function createEmbeddedOAuthState(clientId: string): string {
  const secret = getOAuthSigningSecret();
  const nonce = randomBytes(16).toString("hex");
  const ts = Date.now().toString();
  const raw = `${clientId}:${ts}:${nonce}`;
  const sig = createHmac("sha256", secret).update(raw).digest("hex");
  return Buffer.from(JSON.stringify({ raw, sig })).toString("base64url");
}

/**
 * Validates the OAuth state returned in the Embedded Signup callback.
 * Ensures the state has not expired (15-minute window), was signed by this server,
 * and has not been replayed.
 *
 * Persists single-use nonces atomically to PostgreSQL (RevokedMediaToken) to guarantee
 * replay protection across PM2 clusters and server restarts.
 */
export async function verifyEmbeddedOAuthState(stateString: string): Promise<{ valid: boolean; clientId?: string }> {
  try {
    const secret = getOAuthSigningSecret();
    const decoded = JSON.parse(Buffer.from(stateString, "base64url").toString("utf8"));
    const { raw, sig } = decoded;

    const expectedSig = createHmac("sha256", secret).update(raw).digest("hex");
    const bufExpected = Buffer.from(expectedSig, "hex");
    const bufGiven = Buffer.from(sig, "hex");

    if (bufExpected.length !== bufGiven.length || !timingSafeEqual(bufExpected, bufGiven)) {
      return { valid: false };
    }

    const parts = raw.split(":");
    if (parts.length < 3) {
      return { valid: false };
    }
    const [clientId, tsStr, nonce] = parts;
    const ts = parseInt(tsStr, 10);
    if (isNaN(ts)) {
      return { valid: false };
    }

    const now = Date.now();
    // 15-minute expiry window, allow up to 1-minute future clock skew
    if (now - ts > 15 * 60 * 1000 || ts > now + 60 * 1000) {
      return { valid: false };
    }

    // Fast-path in-memory replay check
    pruneExpiredNonces(now);
    if (usedNonces.has(nonce)) {
      return { valid: false };
    }

    // Atomic database-backed replay protection across multi-process PM2 cluster instances
    try {
      const expiresAt = new Date(ts + 15 * 60 * 1000);
      await db.revokedMediaToken.create({
        data: {
          tokenHash: `oauth_nonce:${nonce}`,
          expiresAt,
          clientId: clientId || null,
          reason: "Embedded Signup OAuth nonce consumption",
        },
      });
    } catch {
      // Unique constraint violation means this nonce was already consumed in another process!
      return { valid: false };
    }

    // Record nonce in local process cache
    usedNonces.set(nonce, ts + 15 * 60 * 1000);

    return { valid: true, clientId };
  } catch {
    return { valid: false };
  }
}

export interface ExchangeCodeResult {
  ok: boolean;
  message?: string;
  connectionId?: string;
  wabaId?: string;
  businessId?: string | null;
  permissions?: PermissionCheckSnapshot;
  assets?: BusinessAssetSnapshot;
}

export interface ExchangeCodeOptions {
  expectedClientId?: string | null;
  businessId?: string | null;
  wabaId?: string | null;
  phoneNumberId?: string | null;
  redirectUri?: string | null;
}

/**
 * Exchanges the authorization code received from Meta Embedded Signup / Facebook Login for Business
 * for a verified Business access token, syncs authorized Business Portfolio assets via business_management,
 * subscribes webhooks, and stores encrypted credentials strictly for the verified tenant.
 */
export async function exchangeEmbeddedCodeForToken(
  code: string,
  state: string,
  options?: ExchangeCodeOptions,
): Promise<ExchangeCodeResult> {
  if (!isEmbeddedSignupEnabled()) {
    return {
      ok: false,
      message: "Meta Embedded Signup is currently disabled pending official Meta Tech Provider verification.",
    };
  }

  const trimmedCode = code?.trim();
  if (!trimmedCode) {
    return { ok: false, message: "Missing authorization code from Meta login." };
  }

  const stateCheck = await verifyEmbeddedOAuthState(state);
  if (!stateCheck.valid || !stateCheck.clientId) {
    return { ok: false, message: "Invalid or expired OAuth state parameter (CSRF protection failed)." };
  }

  const clientId = stateCheck.clientId;
  if (options?.expectedClientId && options.expectedClientId !== clientId) {
    return { ok: false, message: "OAuth state does not match your active workspace." };
  }

  const config = getPlatformMetaConfig();
  const platformSecret = getPlatformAppSecret();

  if (!config.appId || !platformSecret) {
    return {
      ok: false,
      message: "Platform Meta App credentials (META_PLATFORM_APP_ID / META_PLATFORM_APP_SECRET) are not configured on the server.",
    };
  }

  try {
    // Exchange 1-time code for access token via Graph API oauth/access_token (note: JS SDK must omit redirect_uri)
    const tokenParams = new URLSearchParams({
      client_id: config.appId,
      client_secret: platformSecret,
      code: trimmedCode,
    });
    if (options?.redirectUri?.trim()) {
      tokenParams.set("redirect_uri", options.redirectUri.trim());
    }
    const url = `https://graph.facebook.com/${config.graphVersion}/oauth/access_token?${tokenParams.toString()}`;

    const tokenRes = await fetch(url, { cache: "no-store" });
    const tokenJson = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error?: { message?: string } };

    if (!tokenRes.ok || !tokenJson.access_token) {
      return {
        ok: false,
        message: sanitizeMetaText(tokenJson.error?.message || "Failed to exchange authorization code for access token."),
      };
    }

    const accessToken = tokenJson.access_token;
    const inspected = await inspectMetaAccessToken({
      token: accessToken,
      appId: config.appId,
      appSecret: platformSecret,
      graphVersion: config.graphVersion,
    });

    if (!inspected.valid) {
      return { ok: false, message: inspected.error || "Returned Meta token failed validation." };
    }
    if (inspected.appId && inspected.appId !== config.appId) {
      return { ok: false, message: "Returned Meta token belongs to an unexpected Meta App." };
    }

    const permissionSnapshot = buildPermissionSnapshot(inspected);
    const businessId =
      (options?.businessId && /^\d{5,30}$/.test(options.businessId.trim()) ? options.businessId.trim() : null) ||
      inspected.authorizedBusinessIds[0] ||
      null;

    // Resolve target WABA ID: explicit session payload > debug_token granular_scopes > owned WABAs via business_management
    let wabaId =
      (options?.wabaId && /^\d{5,30}$/.test(options.wabaId.trim()) ? options.wabaId.trim() : null) ||
      inspected.authorizedWabaIds[0] ||
      "";

    const initialAssetSync = await syncMetaBusinessAssets({
      clientId,
      businessId,
      preferredWabaId: wabaId || null,
      tokenOverride: accessToken,
      appIdOverride: config.appId,
      appSecretOverride: platformSecret,
      graphVersion: config.graphVersion,
      persist: false,
    });

    const syncedAssets = initialAssetSync.ok ? initialAssetSync.assets : undefined;
    const syncedPerms = initialAssetSync.ok ? initialAssetSync.permissions : permissionSnapshot;

    if (!wabaId && syncedAssets) {
      wabaId = syncedAssets.ownedWabas[0]?.id || syncedAssets.clientWabas[0]?.id || "";
    }

    if (!wabaId) {
      return {
        ok: false,
        message:
          "Could not identify a WhatsApp Business Account under the selected Meta Business Portfolio. Ensure a WABA was selected during Meta login.",
      };
    }

    const foreignConn = await db.whatsAppConnection.findFirst({
      where: { wabaId, clientId: { not: clientId }, status: "ACTIVE" },
      select: { clientId: true },
    });
    if (foreignConn) {
      return {
        ok: false,
        message: `WABA ${wabaId} is already connected to another Thabaal business workspace.`,
      };
    }

    // Upsert Platform MetaAppCredential (appSecret encrypted automatically by db.ts)
    const platformApp = await db.metaAppCredential.upsert({
      where: { appId: config.appId },
      create: {
        appId: config.appId,
        appName: "Thabaal Platform App",
        appSecret: platformSecret,
        isPlatformApp: true,
      },
      update: {
        appSecret: platformSecret,
        isPlatformApp: true,
      },
    });

    // Save WhatsAppConnection for this client (token encrypted automatically by db.ts)
    const connection = await db.whatsAppConnection.upsert({
      where: {
        clientId_wabaId: {
          clientId,
          wabaId,
        },
      },
      create: {
        clientId,
        appCredentialId: platformApp.id,
        onboardingMode: "EMBEDDED_SIGNUP",
        wabaId,
        token: accessToken,
        graphVersion: config.graphVersion,
        status: "ACTIVE",
        permissionCheck: syncedPerms as unknown as object,
        assetCheck: (syncedAssets ?? { businessId, selectedWabaId: wabaId, syncedAt: new Date().toISOString() }) as unknown as object,
        webhookSubscribed: false,
        lastValidatedAt: new Date(),
      },
      update: {
        appCredentialId: platformApp.id,
        onboardingMode: "EMBEDDED_SIGNUP",
        token: accessToken,
        graphVersion: config.graphVersion,
        status: "ACTIVE",
        permissionCheck: syncedPerms as unknown as object,
        ...(syncedAssets ? { assetCheck: syncedAssets as unknown as object } : {}),
        lastValidatedAt: new Date(),
        lastErrorCode: null,
        lastErrorDetails: null,
      },
    });

    // Subscribe webhooks, fetch phone numbers, and store tenant-scoped WhatsAppNumber rows
    const linked = await linkPortfolioWabaToClient({ clientId, wabaId });
    if (!linked.ok) {
      return {
        ok: false,
        message: linked.message,
      };
    }

    await db.client.update({
      where: { id: clientId },
      data: { waToken: accessToken },
    });

    return {
      ok: true,
      connectionId: connection.id,
      wabaId: linked.wabaId,
      businessId: linked.assets.businessId,
      permissions: syncedPerms,
      assets: linked.assets,
    };
  } catch (e) {
    return {
      ok: false,
      message: `Embedded signup token exchange failed: ${sanitizeMetaText(e instanceof Error ? e.message : "network error")}`,
    };
  }
}
