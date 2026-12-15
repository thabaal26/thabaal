"use server";

import { requireManager, requireUser } from "@/lib/session";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import {
  linkPortfolioWabaToClient,
  readClientBusinessAssets,
  syncMetaBusinessAssets,
  type ClientBusinessAssetsView,
} from "@/lib/meta-business-assets";

export type BusinessAssetsActionResult<T = unknown> = {
  ok: boolean;
  message?: string;
  data?: T;
};

/**
 * Reads sanitized Meta Business Portfolio & Assets state for the signed-in tenant (or admin-selected workspace).
 */
export async function getBusinessAssetsAction(
  requestedClientId?: string,
): Promise<BusinessAssetsActionResult<ClientBusinessAssetsView>> {
  const user = await requireUser();
  const targetClientId = user.role === "ADMIN" && requestedClientId ? requestedClientId : user.clientId;
  if (!targetClientId) {
    return { ok: false, message: "No tenant context found." };
  }
  const view = await readClientBusinessAssets(targetClientId);
  return { ok: true, data: view };
}

/**
 * Queries Meta Business Manager APIs (business_management) for the tenant's Business Portfolio,
 * verification status, owned/shared WABAs, and catalogs, and stores sanitized metadata cleanly.
 */
export async function syncBusinessAssetsAction(
  requestedClientId?: string,
  businessId?: string | null,
): Promise<BusinessAssetsActionResult<ClientBusinessAssetsView>> {
  const scope = await requireManager(true, { evenIfLocked: true });
  if ("denied" in scope) {
    return { ok: false, message: scope.denied };
  }
  const targetClientId = scope.isAdmin && requestedClientId ? requestedClientId : scope.clientId;
  if (!targetClientId) {
    return { ok: false, message: "No tenant context found." };
  }

  const synced = await syncMetaBusinessAssets({
    clientId: targetClientId,
    businessId: businessId ?? null,
    persist: true,
  });
  if (!synced.ok) {
    return { ok: false, message: synced.message };
  }

  safeRevalidatePath("/dashboard/settings/whatsapp");
  safeRevalidatePath("/dashboard/settings/whatsapp/connect");
  const updatedView = await readClientBusinessAssets(targetClientId);
  return {
    ok: true,
    message: synced.assets.businessName
      ? `Synced Meta Business Portfolio "${synced.assets.businessName}" and ${synced.assets.ownedWabas.length + synced.assets.clientWabas.length} WABA(s).`
      : "Synced authorized Meta Business & WhatsApp assets.",
    data: updatedView,
  };
}

/**
 * Selects and connects an authorized WhatsApp Business Account from the synced Business Portfolio
 * to the tenant workspace, subscribes webhooks, and syncs registered phone numbers.
 */
export async function selectBusinessWabaAction(
  wabaId: string,
  requestedClientId?: string,
): Promise<BusinessAssetsActionResult<ClientBusinessAssetsView>> {
  const scope = await requireManager(true, { evenIfLocked: true });
  if ("denied" in scope) {
    return { ok: false, message: scope.denied };
  }
  const targetClientId = scope.isAdmin && requestedClientId ? requestedClientId : scope.clientId;
  if (!targetClientId) {
    return { ok: false, message: "No tenant context found." };
  }

  const linked = await linkPortfolioWabaToClient({
    clientId: targetClientId,
    wabaId,
  });
  if (!linked.ok) {
    return { ok: false, message: linked.message };
  }

  safeRevalidatePath("/dashboard/settings/whatsapp");
  safeRevalidatePath("/dashboard/templates");
  safeRevalidatePath("/dashboard");
  const updatedView = await readClientBusinessAssets(targetClientId);
  return {
    ok: true,
    message: `Connected WABA ${linked.wabaId} (${linked.syncedNumbers} phone number${linked.syncedNumbers === 1 ? "" : "s"} synced).`,
    data: updatedView,
  };
}
