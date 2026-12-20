import "server-only";

import { Prisma } from "@prisma/client";
import type { CustomField } from "./custom-fields";
import { db, type DbTx } from "./db";
import {
  applyAutomationConflictDecision,
  mergeFlatCustomFieldsPreservingReserved,
} from "./engine/field-registry";

type TxClient = DbTx;

/**
 * Acquires an exclusive row lock (`FOR UPDATE`) on the tenant-owned `Customer`,
 * reads the latest committed `Customer.extra` inside the lock, merges flat custom field edits
 * while strictly preserving `extra.automation` and reserved namespaces, and writes atomically.
 */
export async function atomicMergeCustomerExtraInTx(
  tx: TxClient,
  opts: {
    clientId: string;
    customerId: string;
    definedFieldKeys: readonly string[];
    flatPatch: Record<string, string>;
    removeUnsetDefinedKeys?: boolean;
    expectedUpdatedAt?: Date | null;
    extraScalarUpdates?: Omit<Prisma.CustomerUpdateManyMutationInput, "extra">;
  },
): Promise<{ ok: true; extra: Record<string, unknown>; updatedAt: Date } | { ok: false; reason: "NOT_FOUND" | "CONCURRENT_UPDATE" }> {
  const lockedRows = await tx.$queryRaw<{ id: string; extra: unknown; updatedAt: Date }[]>`
    SELECT "id", "extra", "updatedAt"
    FROM "Customer"
    WHERE "id" = ${opts.customerId} AND "clientId" = ${opts.clientId}
    FOR UPDATE
  `;
  const locked = lockedRows[0];
  if (!locked) return { ok: false, reason: "NOT_FOUND" };

  if (opts.expectedUpdatedAt && Math.abs(locked.updatedAt.getTime() - opts.expectedUpdatedAt.getTime()) > 1000) {
    return { ok: false, reason: "CONCURRENT_UPDATE" };
  }

  const nextExtra = mergeFlatCustomFieldsPreservingReserved({
    currentExtra: locked.extra,
    definedFieldKeys: opts.definedFieldKeys,
    flatPatch: opts.flatPatch,
    removeUnsetDefinedKeys: opts.removeUnsetDefinedKeys,
  });

  const saved = await tx.customer.update({
    where: { id: locked.id },
    data: {
      ...(opts.extraScalarUpdates ?? {}),
      extra: nextExtra as unknown as Prisma.InputJsonValue,
    },
    select: { updatedAt: true },
  });

  return { ok: true, extra: nextExtra, updatedAt: saved.updatedAt };
}

/**
 * Convenience wrapper running `atomicMergeCustomerExtraInTx` inside a dedicated transaction
 * (for standalone CRM saves and CSV imports).
 */
export async function atomicMergeCustomerExtra(
  opts: Parameters<typeof atomicMergeCustomerExtraInTx>[1],
): Promise<{ ok: true; extra: Record<string, unknown>; updatedAt: Date } | { ok: false; reason: "NOT_FOUND" | "CONCURRENT_UPDATE" }> {
  return db.$transaction((tx) => atomicMergeCustomerExtraInTx(tx, opts));
}

/**
 * Compare-and-swap transactional resolution for chatbot-captured fields and pending conflicts.
 * Never allows a stale conflict card to overwrite a newer staff edit or confirmed value.
 */
export async function atomicResolveAutomationCapture(opts: {
  clientId: string;
  customerId: string;
  fieldKey: string;
  decision: "CONFIRM_PENDING" | "KEEP_EXISTING" | "DISMISS_PENDING" | "MARK_VERIFIED";
  expectedPendingValue?: string | null;
  expectedValue?: string | null;
  tenantCustomFields: CustomField[];
  now?: Date;
}): Promise<
  | { ok: true; status: "APPLIED" | "IDEMPOTENT"; updatedAt: string }
  | { ok: false; reason: "NOT_FOUND" | "STALE_CONFLICT" }
> {
  return db.$transaction(async (tx) => {
    const lockedRows = await tx.$queryRaw<{ id: string; extra: unknown; updatedAt: Date }[]>`
      SELECT "id", "extra", "updatedAt"
      FROM "Customer"
      WHERE "id" = ${opts.customerId} AND "clientId" = ${opts.clientId}
      FOR UPDATE
    `;
    const locked = lockedRows[0];
    if (!locked) return { ok: false as const, reason: "NOT_FOUND" as const };

    const res = applyAutomationConflictDecision({
      currentExtra: locked.extra,
      tenantCustomFields: opts.tenantCustomFields,
      fieldKey: opts.fieldKey,
      decision: opts.decision,
      expectedPendingValue: opts.expectedPendingValue,
      expectedValue: opts.expectedValue,
      now: opts.now,
    });
    if (!res.ok) return res;
    if (res.status === "IDEMPOTENT") {
      return { ok: true as const, status: "IDEMPOTENT" as const, updatedAt: locked.updatedAt.toISOString() };
    }

    const updated = await tx.customer.update({
      where: { id: locked.id },
      data: { extra: res.nextExtra as unknown as Prisma.InputJsonValue },
      select: { updatedAt: true },
    });
    return { ok: true as const, status: "APPLIED" as const, updatedAt: updated.updatedAt.toISOString() };
  });
}
