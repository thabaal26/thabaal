"use server";

import { db } from "@/lib/db";
import {
  buildChatArchiveState,
  CHAT_UNARCHIVE_RESET_DATA,
  normalizeChatArchiveLabel,
  type ChatArchiveState,
} from "@/lib/chat-archive";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { getScope, owned, PLAN_LOCKED_MESSAGE, requireUser } from "@/lib/session";
import { trackPress } from "@/lib/usage";

export type ArchiveChatActionInput = {
  customerId: string;
  expectedUpdatedAt?: string;
  label?: string;
  excludeFromAnalytics?: boolean;
  excludeFromCampaigns?: boolean;
  keepArchived?: boolean;
};

export type ArchiveChatActionResult = {
  ok: boolean;
  message: string;
  updatedAt?: string;
  archive?: ChatArchiveState | null;
};

function revalidateArchivePaths(customerId: string) {
  for (const path of [
    "/dashboard",
    "/dashboard/replies",
    "/dashboard/replies/priority",
    "/dashboard/reports",
    "/dashboard/report",
    "/dashboard/campaigns",
    "/dashboard/customers",
    `/dashboard/customers/${customerId}`,
    "/dashboard/notifications",
  ]) {
    if (path === "/dashboard") safeRevalidatePath(path, "layout");
    else safeRevalidatePath(path);
  }
}

/**
 * Moves a customer conversation into WhatsApp-style Archived Chats with explicit analytics,
 * campaign-exclusion, and stay-archived preferences. Does NOT set `Customer.deletedAt`, so
 * staff can still open and message the contact inside Archived and existing orders remain intact.
 */
export async function archiveChatAction(
  input: ArchiveChatActionInput,
): Promise<ArchiveChatActionResult> {
  trackPress("chat.archive");
  const [scope, user] = await Promise.all([getScope(), requireUser()]);
  if (scope.planLocked) return { ok: false, message: PLAN_LOCKED_MESSAGE };
  if (!scope.canOperate) {
    return { ok: false, message: "Your login can view chats but cannot archive them." };
  }

  const label = normalizeChatArchiveLabel(input.label);
  const excludeAnalytics = input.excludeFromAnalytics ?? true;
  const excludeCampaigns = input.excludeFromCampaigns ?? true;
  const keepArchived = input.keepArchived ?? true;
  const actor = (user.email || user.name || user.id || "portal").slice(0, 120);
  const clientScope = scope.clientId;

  const outcome = await db.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<
      Array<{
        id: string;
        clientId: string;
        name: string;
        deletedAt: Date | null;
        updatedAt: Date;
        chatArchivedAt: Date | null;
      }>
    >`
      SELECT "id", "clientId", "name", "deletedAt", "updatedAt", "chatArchivedAt"
      FROM "Customer"
      WHERE "id" = ${input.customerId}
      FOR UPDATE
    `;
    const row = lockedRows[0];
    if (!row || (clientScope && row.clientId !== clientScope)) {
      return { kind: "NOT_FOUND" as const };
    }
    if (row.deletedAt) {
      return { kind: "DELETED" as const };
    }
    if (input.expectedUpdatedAt && row.updatedAt.toISOString() !== input.expectedUpdatedAt) {
      return { kind: "CONFLICT" as const };
    }

    const updated = await tx.customer.update({
      where: { id: row.id },
      data: {
        chatArchivedAt: row.chatArchivedAt ?? new Date(),
        chatArchivedBy: actor,
        chatArchiveLabel: label,
        chatArchiveKeepArchived: keepArchived,
        chatArchiveExcludeAnalytics: excludeAnalytics,
        chatArchiveExcludeCampaigns: excludeCampaigns,
      },
      select: {
        id: true,
        name: true,
        updatedAt: true,
        chatArchivedAt: true,
        chatArchivedBy: true,
        chatArchiveLabel: true,
        chatArchiveKeepArchived: true,
        chatArchiveExcludeAnalytics: true,
        chatArchiveExcludeCampaigns: true,
      },
    });
    return { kind: "OK" as const, updated };
  });

  if (outcome.kind === "NOT_FOUND") {
    return { ok: false, message: "Chat not found." };
  }
  if (outcome.kind === "DELETED") {
    return {
      ok: false,
      message: "This customer record was removed from Customers. Restore the customer record first.",
    };
  }
  if (outcome.kind === "CONFLICT") {
    return {
      ok: false,
      message: "This chat was updated just now in another tab. Refresh and try again.",
    };
  }

  revalidateArchivePaths(outcome.updated.id);
  return {
    ok: true,
    message: `Archived "${outcome.updated.name}" (${label}).`,
    updatedAt: outcome.updated.updatedAt.toISOString(),
    archive: buildChatArchiveState(outcome.updated),
  };
}

/**
 * Updates label and analytics/campaign/keep-archived preferences for an already-archived chat
 * without resetting its original archive timestamp.
 */
export async function updateChatArchiveSettingsAction(
  input: ArchiveChatActionInput,
): Promise<ArchiveChatActionResult> {
  trackPress("chat.archive.edit");
  const [scope, user] = await Promise.all([getScope(), requireUser()]);
  if (scope.planLocked) return { ok: false, message: PLAN_LOCKED_MESSAGE };
  if (!scope.canOperate) {
    return { ok: false, message: "Your login can view chats but cannot edit archive settings." };
  }

  const label = normalizeChatArchiveLabel(input.label);
  const excludeAnalytics = input.excludeFromAnalytics ?? true;
  const excludeCampaigns = input.excludeFromCampaigns ?? true;
  const keepArchived = input.keepArchived ?? true;
  const actor = (user.email || user.name || user.id || "portal").slice(0, 120);
  const clientScope = scope.clientId;

  const outcome = await db.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<
      Array<{
        id: string;
        clientId: string;
        name: string;
        updatedAt: Date;
        chatArchivedAt: Date | null;
      }>
    >`
      SELECT "id", "clientId", "name", "updatedAt", "chatArchivedAt"
      FROM "Customer"
      WHERE "id" = ${input.customerId}
      FOR UPDATE
    `;
    const row = lockedRows[0];
    if (!row || (clientScope && row.clientId !== clientScope)) {
      return { kind: "NOT_FOUND" as const };
    }
    if (!row.chatArchivedAt) {
      return { kind: "NOT_ARCHIVED" as const };
    }
    if (input.expectedUpdatedAt && row.updatedAt.toISOString() !== input.expectedUpdatedAt) {
      return { kind: "CONFLICT" as const };
    }

    const updated = await tx.customer.update({
      where: { id: row.id },
      data: {
        chatArchivedBy: actor,
        chatArchiveLabel: label,
        chatArchiveKeepArchived: keepArchived,
        chatArchiveExcludeAnalytics: excludeAnalytics,
        chatArchiveExcludeCampaigns: excludeCampaigns,
      },
      select: {
        id: true,
        name: true,
        updatedAt: true,
        chatArchivedAt: true,
        chatArchivedBy: true,
        chatArchiveLabel: true,
        chatArchiveKeepArchived: true,
        chatArchiveExcludeAnalytics: true,
        chatArchiveExcludeCampaigns: true,
      },
    });
    return { kind: "OK" as const, updated };
  });

  if (outcome.kind === "NOT_FOUND") return { ok: false, message: "Chat not found." };
  if (outcome.kind === "NOT_ARCHIVED") {
    return { ok: false, message: "This chat is no longer archived. Refresh to see Active Chats." };
  }
  if (outcome.kind === "CONFLICT") {
    return { ok: false, message: "This chat was updated in another tab. Refresh and try again." };
  }

  revalidateArchivePaths(outcome.updated.id);
  return {
    ok: true,
    message: `Updated archive settings for "${outcome.updated.name}".`,
    updatedAt: outcome.updated.updatedAt.toISOString(),
    archive: buildChatArchiveState(outcome.updated),
  };
}

/**
 * Restores an archived conversation back to Active Chats and clears archive exclusion flags
 * so historical & future activity count normally again.
 */
export async function unarchiveChatAction(input: {
  customerId: string;
  expectedUpdatedAt?: string;
}): Promise<ArchiveChatActionResult> {
  trackPress("chat.unarchive");
  const scope = await getScope();
  if (scope.planLocked) return { ok: false, message: PLAN_LOCKED_MESSAGE };
  if (!scope.canOperate) {
    return { ok: false, message: "Your login can view chats but cannot restore them." };
  }

  const clientScope = scope.clientId;
  const outcome = await db.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<
      Array<{
        id: string;
        clientId: string;
        name: string;
        updatedAt: Date;
        chatArchivedAt: Date | null;
      }>
    >`
      SELECT "id", "clientId", "name", "updatedAt", "chatArchivedAt"
      FROM "Customer"
      WHERE "id" = ${input.customerId}
      FOR UPDATE
    `;
    const row = lockedRows[0];
    if (!row || (clientScope && row.clientId !== clientScope)) {
      return { kind: "NOT_FOUND" as const };
    }
    if (input.expectedUpdatedAt && row.updatedAt.toISOString() !== input.expectedUpdatedAt) {
      return { kind: "CONFLICT" as const };
    }
    if (!row.chatArchivedAt) {
      return { kind: "ALREADY_ACTIVE" as const, row };
    }

    const updated = await tx.customer.update({
      where: { id: row.id },
      data: CHAT_UNARCHIVE_RESET_DATA,
      select: { id: true, name: true, updatedAt: true },
    });
    return { kind: "OK" as const, updated };
  });

  if (outcome.kind === "NOT_FOUND") {
    const exists = await db.customer.findFirst({ where: { id: input.customerId, ...owned(scope) }, select: { id: true } });
    return { ok: false, message: exists ? "Chat could not be restored." : "Chat not found." };
  }
  if (outcome.kind === "CONFLICT") {
    return { ok: false, message: "This chat was updated in another tab. Refresh and try again." };
  }
  if (outcome.kind === "ALREADY_ACTIVE") {
    return {
      ok: true,
      message: `"${outcome.row.name}" is already in Active Chats.`,
      updatedAt: outcome.row.updatedAt.toISOString(),
      archive: null,
    };
  }

  revalidateArchivePaths(outcome.updated.id);
  return {
    ok: true,
    message: `Restored "${outcome.updated.name}" to Active Chats.`,
    updatedAt: outcome.updated.updatedAt.toISOString(),
    archive: null,
  };
}
