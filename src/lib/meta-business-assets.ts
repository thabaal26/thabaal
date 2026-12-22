import "server-only";
import { createHmac } from "node:crypto";
import { db } from "./db";
import { getGraphBaseUrl, normalizeGraphVersion } from "./graph-version";
import { ordinalNumberLabel } from "./number-labels";

const MAX_GRAPH_PAGES = 10;
const ID_REGEX = /^\d{5,30}$/;

export interface BusinessWabaAsset {
  id: string;
  name: string;
  currency?: string;
  timezoneId?: string;
  accountReviewStatus?: string;
  ownership: "OWNED" | "CLIENT_SHARED";
}

export interface BusinessCatalogAsset {
  id: string;
  name: string;
  vertical?: string;
}

export interface BusinessPhoneAsset {
  id: string;
  displayPhoneNumber: string;
  verifiedName: string;
  qualityRating?: string;
  codeVerificationStatus?: string;
  messagingTier?: string;
}

export interface PermissionCheckSnapshot {
  customerAuthorized: boolean;
  scopes: string[];
  appId?: string | null;
  tokenType?: string | null;
  authorizedBusinessIds: string[];
  authorizedWabaIds: string[];
  hasBusinessManagement: boolean;
  hasWhatsappManagement: boolean;
  hasWhatsappMessaging: boolean;
  hasCatalogManagement: boolean;
  checkedAt: string;
}

export interface BusinessAssetSnapshot {
  businessId: string | null;
  businessName: string | null;
  verificationStatus: string | null;
  ownedWabas: BusinessWabaAsset[];
  clientWabas: BusinessWabaAsset[];
  ownedCatalogs: BusinessCatalogAsset[];
  selectedWabaId: string | null;
  wabaConnectedCatalogs: BusinessCatalogAsset[];
  phoneNumbers: BusinessPhoneAsset[];
  syncedAt: string;
  partialErrors?: string[];
}

export interface ClientBusinessAssetsView {
  connected: boolean;
  onboardingMode: string;
  connectionId: string | null;
  wabaId: string | null;
  appId: string | null;
  webhookSubscribed: boolean;
  permissions: PermissionCheckSnapshot | null;
  assets: BusinessAssetSnapshot | null;
  localNumbers: {
    id: string;
    phoneNumberId: string;
    displayPhone: string | null;
    verifiedName: string | null;
    qualityRating: string | null;
    messagingTier: string | null;
    isDefault: boolean;
  }[];
}

export function sanitizeMetaText(raw: string): string {
  return raw
    .replace(/EA[A-Za-z0-9_-]{12,}/g, "[REDACTED_TOKEN]")
    .replace(/([?&](?:access_token|client_secret|appsecret_proof)=)[^&\s]+/gi, "$1[REDACTED]");
}

function makeAppSecretProof(token: string, appSecret?: string | null): string | null {
  const sec = appSecret?.trim();
  if (!sec || !token) return null;
  return createHmac("sha256", sec).update(token).digest("hex");
}

function appendProof(url: string, proof: string | null): string {
  if (!proof) return url;
  const parsed = new URL(url);
  if (!parsed.searchParams.has("appsecret_proof")) {
    parsed.searchParams.set("appsecret_proof", proof);
  }
  return parsed.toString();
}

async function fetchGraphJson<T = Record<string, unknown>>(
  url: string,
  token: string,
  appSecret?: string | null,
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
  try {
    const targetUrl = appendProof(url, makeAppSecretProof(token, appSecret));
    const res = await fetch(targetUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; error_user_msg?: string; code?: number } } & T;
    if (!res.ok || json.error) {
      const msg = sanitizeMetaText(json.error?.error_user_msg || json.error?.message || `Meta Graph API error (${res.status})`);
      return { ok: false, status: res.status, message: msg };
    }
    return { ok: true, data: json };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      message: sanitizeMetaText(err instanceof Error ? err.message : "Network error contacting Meta Graph API"),
    };
  }
}

async function fetchGraphPaginated<T>(
  initialPath: string,
  token: string,
  graphVersion?: string | null,
  appSecret?: string | null,
): Promise<{ ok: true; items: T[] } | { ok: false; message: string }> {
  const base = getGraphBaseUrl(graphVersion);
  let nextUrl: string | null = `${base}/${initialPath.replace(/^\/+/, "")}`;
  const items: T[] = [];

  for (let page = 0; page < MAX_GRAPH_PAGES && nextUrl; page++) {
    const res: { ok: true; data: { data?: T[]; paging?: { next?: string } } } | { ok: false; status: number; message: string } =
      await fetchGraphJson<{ data?: T[]; paging?: { next?: string } }>(nextUrl, token, appSecret);
    if (!res.ok) return { ok: false, message: res.message };
    if (Array.isArray(res.data.data)) {
      items.push(...res.data.data);
    }
    nextUrl =
      typeof res.data.paging?.next === "string" && res.data.paging.next.startsWith("https://graph.facebook.com/")
        ? res.data.paging.next
        : null;
  }

  return { ok: true, items };
}

export interface InspectedToken {
  valid: boolean;
  appId: string | null;
  tokenType: string | null;
  scopes: string[];
  authorizedBusinessIds: string[];
  authorizedWabaIds: string[];
  error?: string;
}

/**
 * Verifies an access token via Meta's debug_token endpoint (or /me/permissions fallback when no App Secret is set)
 * and extracts authorized scopes and granular Business / WABA targets.
 */
export async function inspectMetaAccessToken(input: {
  token: string;
  appId?: string | null;
  appSecret?: string | null;
  graphVersion?: string | null;
}): Promise<InspectedToken> {
  const base = getGraphBaseUrl(input.graphVersion);
  const trimmedToken = input.token.trim();
  const appAccessToken =
    input.appId?.trim() && input.appSecret?.trim()
      ? `${input.appId.trim()}|${input.appSecret.trim()}`
      : trimmedToken;

  const debugRes = await fetchGraphJson<{
    data?: {
      app_id?: string;
      type?: string;
      is_valid?: boolean;
      scopes?: string[];
      granular_scopes?: { scope?: string; target_ids?: string[] }[];
    };
  }>(
    `${base}/debug_token?input_token=${encodeURIComponent(trimmedToken)}`,
    appAccessToken,
    null,
  );

  if (!debugRes.ok || !debugRes.data.data) {
    return {
      valid: false,
      appId: null,
      tokenType: null,
      scopes: [],
      authorizedBusinessIds: [],
      authorizedWabaIds: [],
      error: debugRes.ok ? "Meta debug_token returned an empty payload." : debugRes.message,
    };
  }

  const d = debugRes.data.data;
  const scopes = Array.isArray(d.scopes) ? d.scopes.map(String) : [];
  const authorizedBusinessIds: string[] = [];
  const authorizedWabaIds: string[] = [];

  for (const gs of d.granular_scopes ?? []) {
    const ids = Array.isArray(gs.target_ids) ? gs.target_ids.map((id) => String(id).trim()).filter((id) => ID_REGEX.test(id)) : [];
    if (gs.scope === "business_management") {
      for (const id of ids) if (!authorizedBusinessIds.includes(id)) authorizedBusinessIds.push(id);
    } else if (gs.scope === "whatsapp_business_management" || gs.scope === "whatsapp_business_messaging") {
      for (const id of ids) if (!authorizedWabaIds.includes(id)) authorizedWabaIds.push(id);
    }
  }

  return {
    valid: Boolean(d.is_valid),
    appId: d.app_id ? String(d.app_id) : null,
    tokenType: d.type ? String(d.type) : null,
    scopes,
    authorizedBusinessIds,
    authorizedWabaIds,
  };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function buildPermissionSnapshot(inspected: InspectedToken): PermissionCheckSnapshot {
  const scopes = [...new Set(inspected.scopes)];
  return {
    customerAuthorized: inspected.valid,
    scopes,
    appId: inspected.appId,
    tokenType: inspected.tokenType,
    authorizedBusinessIds: inspected.authorizedBusinessIds,
    authorizedWabaIds: inspected.authorizedWabaIds,
    hasBusinessManagement: scopes.includes("business_management"),
    hasWhatsappManagement: scopes.includes("whatsapp_business_management"),
    hasWhatsappMessaging: scopes.includes("whatsapp_business_messaging"),
    hasCatalogManagement: scopes.includes("catalog_management"),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Fetches Business Portfolio details, owned & shared WABAs, owned business catalogs, and WABA numbers/catalogs
 * using the tenant's authorized Meta token and updates WhatsAppConnection.assetCheck & permissionCheck cleanly (Zero DDL).
 */
export async function syncMetaBusinessAssets(input: {
  clientId: string;
  businessId?: string | null;
  preferredWabaId?: string | null;
  tokenOverride?: string | null;
  appIdOverride?: string | null;
  appSecretOverride?: string | null;
  graphVersion?: string | null;
  persist?: boolean;
}): Promise<{ ok: true; permissions: PermissionCheckSnapshot; assets: BusinessAssetSnapshot } | { ok: false; message: string }> {
  const conn = await db.whatsAppConnection.findFirst({
    where: { clientId: input.clientId },
    include: { appCredential: true },
    orderBy: { updatedAt: "desc" },
  });

  const client = await db.client.findUnique({
    where: { id: input.clientId },
    include: { numbers: { take: 1, orderBy: { isDefault: "desc" } }, metaApps: { take: 1, orderBy: { createdAt: "desc" } } },
  });

  if (!conn && !client && !input.tokenOverride) {
    return { ok: false, message: "No WhatsApp or Meta connection found for this business." };
  }

  const token = (input.tokenOverride || conn?.token || client?.waToken || "").trim();
  if (!token) {
    return { ok: false, message: "No authorized Meta access token found. Connect via Meta Business first." };
  }

  const appId = input.appIdOverride?.trim() || conn?.appCredential?.appId || client?.metaApps[0]?.appId || process.env.META_PLATFORM_APP_ID?.trim() || process.env.META_APP_ID?.trim() || null;
  const appSecret = input.appSecretOverride?.trim() || conn?.appCredential?.appSecret || client?.metaApps[0]?.appSecret || process.env.META_PLATFORM_APP_SECRET?.trim() || null;
  const version = normalizeGraphVersion(input.graphVersion || conn?.graphVersion);
  const base = getGraphBaseUrl(version);

  const inspected = await inspectMetaAccessToken({ token, appId, appSecret, graphVersion: version });
  if (!inspected.valid) {
    return { ok: false, message: inspected.error || "Meta access token is invalid or expired. Please reconnect via Facebook Login for Business." };
  }

  const permissions = buildPermissionSnapshot(inspected);
  const existingAsset = asRecord(conn?.assetCheck);
  const activeWabaId =
    (input.preferredWabaId && ID_REGEX.test(input.preferredWabaId.trim()) ? input.preferredWabaId.trim() : null) ||
    (conn?.wabaId && ID_REGEX.test(conn.wabaId) ? conn.wabaId : null) ||
    client?.waBusinessAccountId ||
    client?.numbers[0]?.businessAccountId ||
    inspected.authorizedWabaIds[0] ||
    null;

  let resolvedBusinessId =
    (input.businessId && ID_REGEX.test(input.businessId.trim()) ? input.businessId.trim() : null) ||
    inspected.authorizedBusinessIds[0] ||
    (typeof existingAsset?.businessId === "string" && ID_REGEX.test(existingAsset.businessId) ? existingAsset.businessId : null);

  // If the Business ID was not passed explicitly or in granular scopes, resolve owner_business_info from the active WABA.
  if (!resolvedBusinessId && activeWabaId) {
    const wabaInfo = await fetchGraphJson<{ owner_business_info?: { id?: string; name?: string } }>(
      `${base}/${activeWabaId}?fields=id,name,owner_business_info`,
      token,
      appSecret,
    );
    if (wabaInfo.ok && wabaInfo.data.owner_business_info?.id && ID_REGEX.test(wabaInfo.data.owner_business_info.id)) {
      resolvedBusinessId = wabaInfo.data.owner_business_info.id;
    }
  }

  const partialErrors: string[] = [];
  let businessName: string | null = typeof existingAsset?.businessName === "string" ? existingAsset.businessName : null;
  let verificationStatus: string | null = typeof existingAsset?.verificationStatus === "string" ? existingAsset.verificationStatus : null;
  let ownedWabas: BusinessWabaAsset[] = [];
  let clientWabas: BusinessWabaAsset[] = [];
  let ownedCatalogs: BusinessCatalogAsset[] = [];

  if (resolvedBusinessId) {
    const [bizRes, ownedRes, clientRes, catRes] = await Promise.all([
      fetchGraphJson<{ id?: string; name?: string; verification_status?: string }>(
        `${base}/${resolvedBusinessId}?fields=id,name,verification_status`,
        token,
        appSecret,
      ),
      fetchGraphPaginated<{ id: string; name?: string; currency?: string; timezone_id?: string; account_review_status?: string }>(
        `${resolvedBusinessId}/owned_whatsapp_business_accounts?fields=id,name,currency,timezone_id,account_review_status&limit=50`,
        token,
        version,
        appSecret,
      ),
      fetchGraphPaginated<{ id: string; name?: string; currency?: string; timezone_id?: string; account_review_status?: string }>(
        `${resolvedBusinessId}/client_whatsapp_business_accounts?fields=id,name,currency,timezone_id,account_review_status&limit=50`,
        token,
        version,
        appSecret,
      ),
      fetchGraphPaginated<{ id: string; name?: string; vertical?: string }>(
        `${resolvedBusinessId}/owned_product_catalogs?fields=id,name,vertical&limit=50`,
        token,
        version,
        appSecret,
      ),
    ]);

    if (bizRes.ok) {
      businessName = bizRes.data.name ?? businessName;
      verificationStatus = bizRes.data.verification_status ?? verificationStatus;
    } else {
      partialErrors.push(`Business Portfolio (${resolvedBusinessId}): ${bizRes.message}`);
    }

    if (ownedRes.ok) {
      ownedWabas = ownedRes.items.map((w) => ({
        id: String(w.id),
        name: w.name || `WABA ${w.id}`,
        currency: w.currency,
        timezoneId: w.timezone_id,
        accountReviewStatus: w.account_review_status,
        ownership: "OWNED" as const,
      }));
    } else {
      partialErrors.push(`Owned WABAs: ${ownedRes.message}`);
    }

    if (clientRes.ok) {
      clientWabas = clientRes.items.map((w) => ({
        id: String(w.id),
        name: w.name || `WABA ${w.id}`,
        currency: w.currency,
        timezoneId: w.timezone_id,
        accountReviewStatus: w.account_review_status,
        ownership: "CLIENT_SHARED" as const,
      }));
    } else {
      partialErrors.push(`Shared WABAs: ${clientRes.message}`);
    }

    if (catRes.ok) {
      ownedCatalogs = catRes.items.map((c) => ({
        id: String(c.id),
        name: c.name || `Catalog ${c.id}`,
        vertical: c.vertical,
      }));
    } else {
      partialErrors.push(`Owned Catalogs: ${catRes.message}`);
    }
  }

  const chosenWabaId =
    activeWabaId ||
    ownedWabas[0]?.id ||
    clientWabas[0]?.id ||
    null;

  let phoneNumbers: BusinessPhoneAsset[] = [];
  let wabaConnectedCatalogs: BusinessCatalogAsset[] = [];

  if (chosenWabaId) {
    const [phonesRes, wabaCatsRes] = await Promise.all([
      fetchGraphPaginated<{
        id: string;
        display_phone_number?: string;
        verified_name?: string;
        quality_rating?: string;
        code_verification_status?: string;
        messaging_limit_tier?: string;
      }>(
        `${chosenWabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,messaging_limit_tier&limit=50`,
        token,
        version,
        appSecret,
      ),
      fetchGraphPaginated<{ id: string; name?: string; vertical?: string }>(
        `${chosenWabaId}/product_catalogs?fields=id,name,vertical&limit=50`,
        token,
        version,
        appSecret,
      ),
    ]);

    if (phonesRes.ok) {
      phoneNumbers = phonesRes.items.map((p) => ({
        id: String(p.id),
        displayPhoneNumber: p.display_phone_number || "",
        verifiedName: p.verified_name || "WhatsApp Number",
        qualityRating: p.quality_rating,
        codeVerificationStatus: p.code_verification_status,
        messagingTier: p.messaging_limit_tier,
      }));
    } else {
      partialErrors.push(`WABA Phone Numbers: ${phonesRes.message}`);
    }

    if (wabaCatsRes.ok) {
      wabaConnectedCatalogs = wabaCatsRes.items.map((c) => ({
        id: String(c.id),
        name: c.name || `Catalog ${c.id}`,
        vertical: c.vertical,
      }));
    }
  }

  const assets: BusinessAssetSnapshot = {
    businessId: resolvedBusinessId ?? null,
    businessName,
    verificationStatus,
    ownedWabas,
    clientWabas,
    ownedCatalogs,
    selectedWabaId: chosenWabaId,
    wabaConnectedCatalogs,
    phoneNumbers,
    syncedAt: new Date().toISOString(),
    ...(partialErrors.length > 0 ? { partialErrors } : {}),
  };

  if (input.persist !== false && conn) {
    await db.whatsAppConnection.update({
      where: { id: conn.id },
      data: {
        permissionCheck: permissions as unknown as object,
        assetCheck: assets as unknown as object,
        lastValidatedAt: new Date(),
      },
    });
  }

  return { ok: true, permissions, assets };
}

/**
 * Reads persisted sanitized Business Portfolio & Assets metadata for display inside Settings -> WhatsApp.
 */
export async function readClientBusinessAssets(clientId: string): Promise<ClientBusinessAssetsView> {
  const [conn, numbers] = await Promise.all([
    db.whatsAppConnection.findFirst({
      where: { clientId },
      include: { appCredential: { select: { appId: true } } },
      orderBy: { updatedAt: "desc" },
    }),
    db.whatsAppNumber.findMany({
      where: { clientId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        phoneNumberId: true,
        businessAccountId: true,
        displayPhone: true,
        verifiedName: true,
        qualityRating: true,
        messagingTier: true,
        isDefault: true,
      },
    }),
  ]);

  const rawPerm = asRecord(conn?.permissionCheck);
  const rawAssets = asRecord(conn?.assetCheck);

  const permissions: PermissionCheckSnapshot | null = rawPerm
    ? {
        customerAuthorized: Boolean(rawPerm.customerAuthorized),
        scopes: Array.isArray(rawPerm.scopes) ? rawPerm.scopes.map(String) : [],
        appId: typeof rawPerm.appId === "string" ? rawPerm.appId : null,
        tokenType: typeof rawPerm.tokenType === "string" ? rawPerm.tokenType : null,
        authorizedBusinessIds: Array.isArray(rawPerm.authorizedBusinessIds) ? rawPerm.authorizedBusinessIds.map(String) : [],
        authorizedWabaIds: Array.isArray(rawPerm.authorizedWabaIds) ? rawPerm.authorizedWabaIds.map(String) : [],
        hasBusinessManagement: Boolean(rawPerm.hasBusinessManagement),
        hasWhatsappManagement: Boolean(rawPerm.hasWhatsappManagement),
        hasWhatsappMessaging: Boolean(rawPerm.hasWhatsappMessaging),
        hasCatalogManagement: Boolean(rawPerm.hasCatalogManagement),
        checkedAt: typeof rawPerm.checkedAt === "string" ? rawPerm.checkedAt : new Date().toISOString(),
      }
    : null;

  const assets: BusinessAssetSnapshot | null = rawAssets
    ? {
        businessId: typeof rawAssets.businessId === "string" ? rawAssets.businessId : null,
        businessName: typeof rawAssets.businessName === "string" ? rawAssets.businessName : null,
        verificationStatus: typeof rawAssets.verificationStatus === "string" ? rawAssets.verificationStatus : null,
        ownedWabas: Array.isArray(rawAssets.ownedWabas) ? (rawAssets.ownedWabas as BusinessWabaAsset[]) : [],
        clientWabas: Array.isArray(rawAssets.clientWabas) ? (rawAssets.clientWabas as BusinessWabaAsset[]) : [],
        ownedCatalogs: Array.isArray(rawAssets.ownedCatalogs) ? (rawAssets.ownedCatalogs as BusinessCatalogAsset[]) : [],
        selectedWabaId: typeof rawAssets.selectedWabaId === "string" ? rawAssets.selectedWabaId : conn?.wabaId ?? null,
        wabaConnectedCatalogs: Array.isArray(rawAssets.wabaConnectedCatalogs)
          ? (rawAssets.wabaConnectedCatalogs as BusinessCatalogAsset[])
          : [],
        phoneNumbers: Array.isArray(rawAssets.phoneNumbers) ? (rawAssets.phoneNumbers as BusinessPhoneAsset[]) : [],
        syncedAt: typeof rawAssets.syncedAt === "string" ? rawAssets.syncedAt : new Date().toISOString(),
        partialErrors: Array.isArray(rawAssets.partialErrors) ? rawAssets.partialErrors.map(String) : undefined,
      }
    : null;

  return {
    connected: Boolean(conn && conn.status === "ACTIVE"),
    onboardingMode: conn?.onboardingMode ?? "MANUAL",
    connectionId: conn?.id ?? null,
    wabaId: conn?.wabaId ?? numbers[0]?.businessAccountId ?? null,
    appId: conn?.appCredential?.appId ?? null,
    webhookSubscribed: Boolean(conn?.webhookSubscribed),
    permissions,
    assets,
    localNumbers: numbers.map((n) => ({
      id: n.id,
      phoneNumberId: n.phoneNumberId,
      displayPhone: n.displayPhone,
      verifiedName: n.verifiedName,
      qualityRating: n.qualityRating,
      messagingTier: n.messagingTier,
      isDefault: n.isDefault,
    })),
  };
}

/**
 * Links or switches a tenant's active WhatsApp Business Account from its authorized Business Portfolio,
 * verifies cross-tenant isolation on all phone numbers, subscribes webhooks, and persists active WhatsAppNumber rows.
 */
export async function linkPortfolioWabaToClient(input: {
  clientId: string;
  wabaId: string;
}): Promise<{ ok: true; wabaId: string; syncedNumbers: number; assets: BusinessAssetSnapshot } | { ok: false; message: string }> {
  const targetWaba = input.wabaId.trim();
  if (!ID_REGEX.test(targetWaba)) {
    return { ok: false, message: "Invalid WhatsApp Business Account ID." };
  }

  const conn = await db.whatsAppConnection.findFirst({
    where: { clientId: input.clientId },
    include: { appCredential: true },
    orderBy: { updatedAt: "desc" },
  });
  if (!conn || !conn.token) {
    return { ok: false, message: "Connect your Meta Business Portfolio via Facebook Login before selecting a WABA." };
  }

  const foreignConn = await db.whatsAppConnection.findFirst({
    where: { wabaId: targetWaba, clientId: { not: input.clientId }, status: "ACTIVE" },
    select: { clientId: true },
  });
  if (foreignConn) {
    return { ok: false, message: `WABA ${targetWaba} is already linked to another Thabaal workspace.` };
  }

  const version = normalizeGraphVersion(conn.graphVersion);
  const appSecret = conn.appCredential?.appSecret || process.env.META_PLATFORM_APP_SECRET?.trim() || null;

  const synced = await syncMetaBusinessAssets({
    clientId: input.clientId,
    preferredWabaId: targetWaba,
    graphVersion: version,
    persist: false,
  });
  if (!synced.ok) return synced;

  const discoveredWabas = new Set([
    ...synced.assets.ownedWabas.map((w) => w.id),
    ...synced.assets.clientWabas.map((w) => w.id),
    ...synced.permissions.authorizedWabaIds,
    conn.wabaId,
  ]);
  if (!discoveredWabas.has(targetWaba)) {
    return { ok: false, message: `WABA ${targetWaba} was not returned under your authorized Meta Business Portfolio.` };
  }

  const phoneIds = synced.assets.phoneNumbers.map((p) => p.id);
  if (phoneIds.length > 0) {
    const conflicts = await db.whatsAppNumber.findMany({
      where: { phoneNumberId: { in: phoneIds }, clientId: { not: input.clientId } },
      select: { phoneNumberId: true },
    });
    if (conflicts.length > 0) {
      return {
        ok: false,
        message: `Phone Number ID ${conflicts[0].phoneNumberId} is already assigned to another Thabaal workspace.`,
      };
    }
  }

  // Subscribe webhooks on the selected WABA
  const base = getGraphBaseUrl(version);
  const subUrl = appendProof(`${base}/${targetWaba}/subscribed_apps`, makeAppSecretProof(conn.token, appSecret));
  const subRes = await fetch(subUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${conn.token}` },
    cache: "no-store",
  }).catch(() => null);
  const subJson = subRes ? ((await subRes.json().catch(() => ({}))) as { success?: boolean }) : {};
  const webhookSubscribed = Boolean(subRes?.ok && subJson.success !== false);

  const updatedConn = await db.whatsAppConnection.update({
    where: { id: conn.id },
    data: {
      wabaId: targetWaba,
      status: "ACTIVE",
      webhookSubscribed: webhookSubscribed || conn.webhookSubscribed,
      permissionCheck: synced.permissions as unknown as object,
      assetCheck: synced.assets as unknown as object,
      lastValidatedAt: new Date(),
      lastErrorCode: null,
      lastErrorDetails: null,
    },
  });

  const existingDefaultCount = await db.whatsAppNumber.count({ where: { clientId: input.clientId, isDefault: true } });
  const existingTotalCount = await db.whatsAppNumber.count({ where: { clientId: input.clientId } });
  for (let i = 0; i < synced.assets.phoneNumbers.length; i++) {
    const p = synced.assets.phoneNumbers[i];
    await db.whatsAppNumber.upsert({
      where: { phoneNumberId: p.id },
      create: {
        clientId: input.clientId,
        connectionId: updatedConn.id,
        label: ordinalNumberLabel(existingTotalCount + i),
        phoneNumberId: p.id,
        businessAccountId: targetWaba,
        displayPhone: p.displayPhoneNumber || null,
        verifiedName: p.verifiedName || null,
        qualityRating: p.qualityRating || null,
        messagingTier: p.messagingTier || null,
        isDefault: existingDefaultCount === 0 && i === 0,
      },
      update: {
        connectionId: updatedConn.id,
        businessAccountId: targetWaba,
        displayPhone: p.displayPhoneNumber || undefined,
        verifiedName: p.verifiedName || undefined,
        qualityRating: p.qualityRating || undefined,
        messagingTier: p.messagingTier || undefined,
      },
    });
  }

  if (synced.assets.phoneNumbers[0]?.id) {
    await db.client.update({
      where: { id: input.clientId },
      data: {
        waBusinessAccountId: targetWaba,
        waPhoneNumberId: synced.assets.phoneNumbers[0].id,
      },
    });
  }

  return {
    ok: true,
    wabaId: targetWaba,
    syncedNumbers: synced.assets.phoneNumbers.length,
    assets: synced.assets,
  };
}
