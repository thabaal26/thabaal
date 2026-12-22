"use server";

import { db } from "@/lib/db";
import { normalizeGraphVersion } from "@/lib/graph-version";
import { normalizeNumberName } from "@/lib/number-labels";
import { resolveImageBytes, validateMediaAsset, validateProfilePictureAsset } from "@/lib/media";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { getScope, requireManager, requireUser } from "@/lib/session";
import { storePublicImage } from "@/lib/uploaded-image";
import {
  getMetaBusinessProfile,
  updateMetaBusinessProfilePicture,
  waConfig,
  type WaConfig,
} from "@/lib/whatsapp";
import { getTenantWorkspaceMode } from "@/lib/workspace-guard";

export type NumberProfilePhotoState = {
  id: string;
  label: string;
  displayPhone: string | null;
  verifiedName: string | null;
  phoneNumberId: string;
  businessAccountId: string;
  isDefault: boolean;
  connected: boolean;
  metaProfilePictureUrl: string | null;
  metaError: string | null;
  simulated?: boolean;
};

export type ProfilePictureWorkspace = {
  clientId: string;
  clientName: string;
  logoUrl: string | null;
  canChange: boolean;
  workspaceMode: string;
  numbers: NumberProfilePhotoState[];
};

export type NumberPhotoSyncOutcome = {
  numberId: string;
  label: string;
  displayPhone: string | null;
  ok: boolean;
  simulated?: boolean;
  profilePictureUrl?: string;
  error?: string;
};

export type SaveProfilePictureResult = {
  ok: boolean;
  message: string;
  logoUrl?: string | null;
  sidebarUpdated?: boolean;
  results?: NumberPhotoSyncOutcome[];
};

type ResolvedNumberEntry = {
  id: string;
  label: string;
  displayPhone: string | null;
  verifiedName: string | null;
  phoneNumberId: string;
  businessAccountId: string;
  isDefault: boolean;
  cfg: WaConfig;
};

async function loadTenantNumbers(clientId: string): Promise<{
  client: {
    id: string;
    name: string;
    logoUrl: string | null;
    waToken: string | null;
    waPhoneNumberId: string | null;
    waBusinessAccountId: string | null;
    metaAppId: string | null;
  } | null;
  entries: ResolvedNumberEntry[];
}> {
  const client = await db.client.findUnique({
    where: { id: clientId },
    select: {
      id: true,
      name: true,
      logoUrl: true,
      waToken: true,
      waPhoneNumberId: true,
      waBusinessAccountId: true,
      metaApps: { take: 1, orderBy: { createdAt: "desc" }, select: { appId: true } },
      numbers: {
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          label: true,
          displayPhone: true,
          verifiedName: true,
          phoneNumberId: true,
          businessAccountId: true,
          isDefault: true,
          token: true,
          connection: {
            select: {
              token: true,
              graphVersion: true,
              appCredential: { select: { appId: true } },
            },
          },
        },
      },
    },
  });

  if (!client) return { client: null, entries: [] };

  const defaultAppId = client.metaApps[0]?.appId ?? process.env.META_APP_ID ?? undefined;
  const entries: ResolvedNumberEntry[] = client.numbers.map((n, index) => {
    const token = n.token ?? n.connection?.token ?? client.waToken ?? null;
    const base = waConfig({
      token,
      phoneNumberId: n.phoneNumberId,
      businessAccountId: n.businessAccountId,
      clientId: client.id,
    });
    return {
      id: n.id,
      label: normalizeNumberName(n.label, { index, isDefault: n.isDefault }),
      displayPhone: n.displayPhone,
      verifiedName: n.verifiedName,
      phoneNumberId: n.phoneNumberId,
      businessAccountId: n.businessAccountId,
      isDefault: n.isDefault,
      cfg: {
        ...base,
        appId: n.connection?.appCredential?.appId ?? defaultAppId,
        version: normalizeGraphVersion(n.connection?.graphVersion),
      },
    };
  });

  if (entries.length === 0 && client.waPhoneNumberId && client.waBusinessAccountId) {
    const base = waConfig({
      token: client.waToken,
      phoneNumberId: client.waPhoneNumberId,
      businessAccountId: client.waBusinessAccountId,
      clientId: client.id,
    });
    entries.push({
      id: "__legacy__",
      label: "Main Number",
      displayPhone: null,
      verifiedName: client.name,
      phoneNumberId: client.waPhoneNumberId,
      businessAccountId: client.waBusinessAccountId,
      isDefault: true,
      cfg: {
        ...base,
        appId: defaultAppId,
        version: normalizeGraphVersion(),
      },
    });
  }

  return {
    client: {
      id: client.id,
      name: client.name,
      logoUrl: client.logoUrl,
      waToken: client.waToken,
      waPhoneNumberId: client.waPhoneNumberId,
      waBusinessAccountId: client.waBusinessAccountId,
      metaAppId: defaultAppId ?? null,
    },
    entries,
  };
}

function normalizePortalImageInput(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith("/") && !s.startsWith("//")) return s;
  try {
    const parsed = new URL(s);
    // Normalize own upload URLs (including local proxy origins like http://localhost:3200 or http://127.0.0.1:3000)
    // to durable relative paths so <img src> works seamlessly across proxy & localhost origins.
    const uploadMatch = parsed.pathname.match(/^\/api\/upload\/([^/?#]+)$/);
    if (uploadMatch && (parsed.protocol === "https:" || parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return `/api/upload/${encodeURIComponent(decodeURIComponent(uploadMatch[1]))}`;
    }
    if (parsed.protocol === "https:") return s;
  } catch {
    return null;
  }
  return null;
}

function resolveScopedClientId(
  scope: { isAdmin: boolean; viewOnly?: boolean; clientId: string | null },
  requestedClientId?: string | null,
): string | null {
  if (scope.isAdmin && !scope.viewOnly && requestedClientId) return requestedClientId;
  return scope.clientId;
}

/**
 * Loads the current Portal Sidebar DP and live WhatsApp Business Profile photos
 * for all connected numbers belonging to the authenticated tenant.
 */
export async function getProfilePictureWorkspace(
  explicitClientId?: string | null,
): Promise<ProfilePictureWorkspace | null> {
  const pair = await Promise.all([requireUser(), getScope()]).catch(() => null);
  if (!pair || !pair[0]?.id) return null;
  const [, scope] = pair;

  const targetClientId = resolveScopedClientId(scope, explicitClientId);
  if (!targetClientId) return null;

  const [{ client, entries }, workspaceMode] = await Promise.all([
    loadTenantNumbers(targetClientId),
    getTenantWorkspaceMode(targetClientId),
  ]);
  if (!client) return null;

  const numbers = await Promise.all(
    entries.map(async (entry): Promise<NumberProfilePhotoState> => {
      const connected = Boolean(entry.cfg.live && !entry.cfg.notConnected && entry.cfg.token && entry.cfg.phoneNumberId);
      const profileRes = await getMetaBusinessProfile(entry.cfg);
      return {
        id: entry.id,
        label: entry.label,
        displayPhone: entry.displayPhone,
        verifiedName: entry.verifiedName,
        phoneNumberId: entry.phoneNumberId,
        businessAccountId: entry.businessAccountId,
        isDefault: entry.isDefault,
        connected,
        metaProfilePictureUrl: profileRes.ok ? (profileRes.profile.profile_picture_url ?? null) : null,
        metaError: profileRes.ok ? null : (profileRes.simulated ? null : profileRes.message),
        simulated: profileRes.ok ? false : profileRes.simulated,
      };
    }),
  );

  return {
    clientId: client.id,
    clientName: client.name,
    logoUrl: client.logoUrl,
    canChange: scope.manager && !scope.viewOnly,
    workspaceMode,
    numbers,
  };
}

/**
 * Updates the Portal Sidebar business avatar (`Client.logoUrl`) and/or pushes the validated
 * 1:1 square photo to one or more connected WhatsApp Business Cloud API numbers.
 */
export async function saveProfilePictureAction(input: {
  imageUrl: string;
  updateSidebar: boolean;
  numberIds: string[];
  clientId?: string | null;
}): Promise<SaveProfilePictureResult> {
  const guard = await requireManager(true, { evenIfLocked: true });
  if ("denied" in guard) return { ok: false, message: guard.denied };
  if (guard.viewOnly) return { ok: false, message: "Read-only client help view cannot modify profile photos." };

  const targetClientId = resolveScopedClientId(guard, input.clientId);
  if (!targetClientId) return { ok: false, message: "Pick a business first." };

  const cleanUrl = normalizePortalImageInput(input.imageUrl ?? "");
  if (!cleanUrl) {
    return { ok: false, message: "Invalid image reference. Upload a JPG or PNG image first." };
  }

  const wantedNumberIds = [...new Set((input.numberIds ?? []).map((s) => s.trim()).filter(Boolean))];
  if (!input.updateSidebar && wantedNumberIds.length === 0) {
    return { ok: false, message: "Select at least Portal Sidebar DP or one connected WhatsApp number." };
  }

  const assetCheck =
    wantedNumberIds.length > 0
      ? await validateProfilePictureAsset(cleanUrl, targetClientId)
      : await validateMediaAsset(cleanUrl, "IMAGE", targetClientId);

  if (!assetCheck.ok) {
    return { ok: false, message: assetCheck.reason };
  }

  const { client, entries } = await loadTenantNumbers(targetClientId);
  if (!client) return { ok: false, message: "Business not found." };

  const entryById = new Map(entries.map((e) => [e.id, e]));
  for (const id of wantedNumberIds) {
    if (!entryById.has(id)) {
      return { ok: false, message: "One of the selected WhatsApp numbers does not belong to this business." };
    }
  }

  const results: NumberPhotoSyncOutcome[] = [];
  for (const id of wantedNumberIds) {
    const entry = entryById.get(id)!;
    const outcome = await updateMetaBusinessProfilePicture(entry.cfg, cleanUrl);
    results.push({
      numberId: entry.id,
      label: entry.label,
      displayPhone: entry.displayPhone,
      ok: outcome.ok,
      simulated: outcome.ok ? outcome.simulated : undefined,
      profilePictureUrl: outcome.ok ? outcome.profilePictureUrl : undefined,
      error: outcome.ok ? undefined : outcome.message,
    });
  }

  let nextLogoUrl = client.logoUrl;
  let sidebarUpdated = false;
  if (input.updateSidebar) {
    await db.client.update({
      where: { id: targetClientId },
      data: { logoUrl: cleanUrl },
    });
    nextLogoUrl = cleanUrl;
    sidebarUpdated = true;
  }

  safeRevalidatePath("/dashboard", "layout");
  safeRevalidatePath("/dashboard/settings");
  safeRevalidatePath("/dashboard/settings/whatsapp");

  const succeededNumbers = results.filter((r) => r.ok && !r.simulated);
  const simulatedNumbers = results.filter((r) => r.ok && r.simulated);
  const failedNumbers = results.filter((r) => !r.ok);

  if (wantedNumberIds.length > 0 && failedNumbers.length === wantedNumberIds.length && !sidebarUpdated) {
    return {
      ok: false,
      logoUrl: nextLogoUrl,
      sidebarUpdated: false,
      results,
      message: failedNumbers[0]?.error || "Could not update WhatsApp profile picture.",
    };
  }

  const parts: string[] = [];
  if (sidebarUpdated) parts.push("Portal sidebar profile photo saved");
  if (succeededNumbers.length > 0) {
    parts.push(`WhatsApp DP updated on ${succeededNumbers.length} number${succeededNumbers.length > 1 ? "s" : ""}`);
  }
  if (simulatedNumbers.length > 0) {
    parts.push(`Simulated in Demo mode for ${simulatedNumbers.length} number${simulatedNumbers.length > 1 ? "s" : ""}`);
  }
  if (failedNumbers.length > 0) {
    parts.push(`Could not sync ${failedNumbers.length} number${failedNumbers.length > 1 ? "s" : ""}: ${failedNumbers[0]?.error}`);
  }

  return {
    ok: true,
    logoUrl: nextLogoUrl,
    sidebarUpdated,
    results,
    message: parts.join(" · ") || "Profile picture saved.",
  };
}

/**
 * Fetches the live Meta `profile_picture_url` for a tenant-owned WhatsApp number,
 * stores a durable copy inside PortalUploadedImage scoped to this tenant, and sets `Client.logoUrl`
 * (never storing expiring pps.whatsapp.net CDN URLs directly in `Client.logoUrl`).
 */
export async function importWhatsAppDpToSidebarAction(input: {
  numberId: string;
  clientId?: string | null;
}): Promise<{ ok: boolean; message: string; logoUrl?: string }> {
  const guard = await requireManager(true, { evenIfLocked: true });
  if ("denied" in guard) return { ok: false, message: guard.denied };
  if (guard.viewOnly) return { ok: false, message: "Read-only client help view cannot modify profile photos." };

  const targetClientId = resolveScopedClientId(guard, input.clientId);
  if (!targetClientId) return { ok: false, message: "Pick a business first." };

  const { client, entries } = await loadTenantNumbers(targetClientId);
  if (!client) return { ok: false, message: "Business not found." };

  const entry = entries.find((e) => e.id === input.numberId);
  if (!entry) return { ok: false, message: "Selected WhatsApp number was not found for this business." };

  const profileRes = await getMetaBusinessProfile(entry.cfg);
  if (!profileRes.ok) {
    return { ok: false, message: profileRes.message || "Could not read WhatsApp profile photo from Meta." };
  }

  const remoteUrl = profileRes.profile.profile_picture_url?.trim();
  if (!remoteUrl || !/^https:\/\/\S+$/i.test(remoteUrl)) {
    return { ok: false, message: "This WhatsApp number does not have a live profile photo set yet." };
  }

  const resolved = await resolveImageBytes(remoteUrl);
  if (!resolved || !resolved.bytes.length) {
    return { ok: false, message: "Could not download the live WhatsApp profile photo. Upload an image directly instead." };
  }

  const ext = resolved.mimeType === "image/png" ? "png" : "jpg";
  const rawDurableUrl = await storePublicImage({
    bytes: resolved.bytes,
    contentType: resolved.mimeType,
    filename: `whatsapp-dp-${entry.phoneNumberId}.${ext}`,
    clientId: targetClientId,
    isPublic: false,
  });
  const durableUrl = normalizePortalImageInput(rawDurableUrl) ?? rawDurableUrl;

  await db.client.update({
    where: { id: targetClientId },
    data: { logoUrl: durableUrl },
  });

  safeRevalidatePath("/dashboard", "layout");
  safeRevalidatePath("/dashboard/settings");
  safeRevalidatePath("/dashboard/settings/whatsapp");

  return {
    ok: true,
    logoUrl: durableUrl,
    message: `Imported ${entry.label}'s WhatsApp photo into your portal sidebar.`,
  };
}

/**
 * Clears `Client.logoUrl` so the bottom-left sidebar reverts to business initials.
 * Does not remove profile photos stored on Meta WhatsApp numbers.
 */
export async function removeSidebarProfilePictureAction(input?: {
  clientId?: string | null;
}): Promise<{ ok: boolean; message: string }> {
  const guard = await requireManager(true, { evenIfLocked: true });
  if ("denied" in guard) return { ok: false, message: guard.denied };
  if (guard.viewOnly) return { ok: false, message: "Read-only client help view cannot modify profile photos." };

  const targetClientId = resolveScopedClientId(guard, input?.clientId);
  if (!targetClientId) return { ok: false, message: "Pick a business first." };

  await db.client.update({
    where: { id: targetClientId },
    data: { logoUrl: null },
  });

  safeRevalidatePath("/dashboard", "layout");
  safeRevalidatePath("/dashboard/settings");
  safeRevalidatePath("/dashboard/settings/whatsapp");

  return {
    ok: true,
    message: "Removed sidebar profile photo. Your business initials will appear instead.",
  };
}
