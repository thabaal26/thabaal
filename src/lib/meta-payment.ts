import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "./db";
import { explainError } from "./meta-errors";
import { getMetaAccountInfo } from "./meta-balance";
import type { WaConfig } from "./whatsapp";
import {
  classifyMetaAccountIssue,
  isMetaPaymentDeliveryError,
  META_HOLD_UNTIL_RESUME,
  META_PAYMENT_HEALTH_CODES,
  META_PAYMENT_PAUSE_REASON,
  type MetaAccountHealth,
  type MetaAccountIssue,
  type ActiveMetaPaymentPause,
} from "./meta-payment-shared";
import { buildPreparedTemplateSnapshot } from "./whatsapp/template-dispatch";
import { sha256Json } from "./whatsapp/template-snapshot";
import { renderFor, type VarMap } from "./template";
import { withCampaignEligibleCustomer } from "./chat-archive";

export * from "./meta-payment-shared";

export type DbTx = Parameters<Parameters<typeof db.$transaction>[0]>[0];
export type DbClient = DbTx | typeof db;

export type WabaScope = {
  clientId: string;
  wabaId: string | null;
  numberId: string | null;
};

export type WabaHealthCheckResult = {
  ok: boolean;
  health: MetaAccountHealth;
  issue: MetaAccountIssue | null;
  errorCodes: number[];
  reason: string | null;
  verified: boolean;
};

export function wabaLockKey(clientId: string, wabaId: string | null | undefined): string {
  return `waba_pay:${clientId}:${wabaId?.trim() || "default"}`;
}

/** Acquires a transaction-scoped advisory lock serialized per (clientId, businessAccountId). */
export async function acquireWabaPaymentLock(
  tx: DbTx,
  clientId: string,
  wabaId: string | null | undefined,
): Promise<void> {
  const key = wabaLockKey(clientId, wabaId);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`;
}

/** Resolves the canonical WhatsApp Business Account (WABA) owning a campaign or message sender. */
export async function resolveCampaignWabaScope(
  clientId: string,
  senderId?: string | null,
  tx: DbClient = db,
): Promise<WabaScope> {
  const [client, numbers] = await Promise.all([
    tx.client.findUnique({ where: { id: clientId }, select: { waBusinessAccountId: true } }),
    tx.whatsAppNumber.findMany({
      where: { clientId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      select: { id: true, businessAccountId: true },
    }),
  ]);
  const picked = (senderId && numbers.find((n) => n.id === senderId)) || numbers[0] || null;
  return {
    clientId,
    wabaId: picked?.businessAccountId ?? client?.waBusinessAccountId ?? null,
    numberId: picked?.id ?? null,
  };
}

/** Returns all Campaign.senderId filter conditions that resolve to the given WABA within a single tenant. */
async function campaignWabaFilter(
  tx: DbClient,
  clientId: string,
  wabaId: string | null | undefined,
): Promise<Prisma.CampaignWhereInput> {
  if (!wabaId) return { clientId };
  const numbers = await tx.whatsAppNumber.findMany({
    where: { clientId },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    select: { id: true, businessAccountId: true },
  });
  const matchingIds = numbers.filter((n) => n.businessAccountId === wabaId).map((n) => n.id);
  const defaultNum = numbers[0] ?? null;
  const defaultMatches = Boolean(defaultNum && defaultNum.businessAccountId === wabaId);

  if (matchingIds.length === 0) {
    // Fallback when number rows aren't populated: match client-level default campaigns only if client.waBusinessAccountId matches
    const client = await tx.client.findUnique({ where: { id: clientId }, select: { waBusinessAccountId: true } });
    return client?.waBusinessAccountId === wabaId ? { clientId, senderId: null } : { clientId, id: "__never__" };
  }

  return defaultMatches
    ? { clientId, OR: [{ senderId: { in: matchingIds } }, { senderId: null }] }
    : { clientId, senderId: { in: matchingIds } };
}

/**
 * Checks Meta Graph API WABA health_status.
 * - Normal pre-batch dispatch fails open on transient Graph timeout so healthy sends aren't halted.
 * - Manual resume (`requireVerified: true`) refuses recovery if health cannot be verified or reports a block.
 */
export async function checkWabaAccountHealth(
  cfg: Pick<WaConfig, "live" | "token" | "wabaId" | "version">,
  options: { requireVerified?: boolean; timeoutMs?: number } = {},
): Promise<WabaHealthCheckResult> {
  const requireVerified = Boolean(options.requireVerified);
  if (!cfg.live || !cfg.token || !cfg.wabaId) {
    return requireVerified
      ? {
          ok: false,
          health: "UNKNOWN",
          issue: "UNKNOWN",
          errorCodes: [],
          reason: "WhatsApp Business Account credentials are incomplete.",
          verified: false,
        }
      : { ok: true, health: "AVAILABLE", issue: null, errorCodes: [], reason: null, verified: false };
  }

  try {
    const version = cfg.version || process.env.META_GRAPH_VERSION || "v23.0";
    const res = await fetch(
      `https://graph.facebook.com/${version}/${encodeURIComponent(cfg.wabaId)}?fields=id,name,health_status,account_review_status`,
      {
        headers: { Authorization: `Bearer ${cfg.token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(options.timeoutMs ?? 3_500),
      },
    );
    const json = (await res.json().catch(() => null)) as {
      error?: { code?: number; message?: string; error_user_msg?: string };
      health_status?: {
        can_send_message?: string;
        entities?: Array<{
          entity_type?: string;
          can_send_message?: string;
          errors?: Array<{ error_code?: number; error_description?: string; possible_solution?: string }>;
        }>;
      };
    } | null;

    if (!res.ok || !json || json.error) {
      const code = json?.error?.code != null ? Number(json.error.code) : null;
      const issue = classifyMetaAccountIssue(code);
      const errMsg = json?.error?.error_user_msg || json?.error?.message || `Meta Graph API returned HTTP ${res.status}`;
      if (requireVerified || issue === "PAYMENT_ELIGIBILITY" || issue === "PERMISSION") {
        return {
          ok: false,
          health: "UNKNOWN",
          issue,
          errorCodes: code != null && Number.isFinite(code) ? [code] : [],
          reason:
            issue === "PERMISSION"
              ? "Meta access token or permissions failed verification. Check Settings."
              : requireVerified
                ? `Could not verify Meta account health right now (${errMsg}). Please retry in a moment.`
                : errMsg,
          verified: false,
        };
      }
      return { ok: true, health: "AVAILABLE", issue: null, errorCodes: [], reason: null, verified: false };
    }

    const rawHealth = String(json.health_status?.can_send_message ?? "UNKNOWN").toUpperCase();
    const health: MetaAccountHealth =
      rawHealth === "AVAILABLE" || rawHealth === "LIMITED" || rawHealth === "BLOCKED" ? rawHealth : "UNKNOWN";

    const entityErrors = (json.health_status?.entities ?? []).flatMap((e) => e.errors ?? []);
    const errorCodes = entityErrors
      .map((e) => (e.error_code != null ? Number(e.error_code) : NaN))
      .filter((n) => Number.isFinite(n));

    const hasPaymentErr = errorCodes.some((c) => META_PAYMENT_HEALTH_CODES.has(c));
    const hasVerificationErr = errorCodes.includes(141010);
    const firstDesc = entityErrors.find((e) => e.error_description)?.error_description ?? null;

    if (hasPaymentErr && (health === "BLOCKED" || health === "LIMITED")) {
      return {
        ok: false,
        health,
        issue: "PAYMENT_ELIGIBILITY",
        errorCodes,
        reason: firstDesc || "Meta reports a WhatsApp billing or payment eligibility issue on this account.",
        verified: true,
      };
    }

    if (hasVerificationErr && health === "BLOCKED") {
      return {
        ok: false,
        health,
        issue: "BUSINESS_VERIFICATION",
        errorCodes,
        reason: firstDesc || "Meta reports a Business Verification block on this WhatsApp Business Account.",
        verified: true,
      };
    }

    if (health === "BLOCKED") {
      const firstIssue = errorCodes.length ? classifyMetaAccountIssue(errorCodes[0]) : "ACCOUNT_RESTRICTED";
      return {
        ok: false,
        health,
        issue: firstIssue,
        errorCodes,
        reason: firstDesc || "Meta reports this WhatsApp Business Account is currently blocked from sending.",
        verified: true,
      };
    }

    if (requireVerified && health === "UNKNOWN") {
      return {
        ok: false,
        health,
        issue: "UNKNOWN",
        errorCodes,
        reason: "Meta returned an unknown sending health state. Please wait a moment and verify again.",
        verified: false,
      };
    }

    return { ok: true, health, issue: null, errorCodes, reason: null, verified: true };
  } catch (e) {
    if (requireVerified) {
      return {
        ok: false,
        health: "UNKNOWN",
        issue: "UNKNOWN",
        errorCodes: [],
        reason: `Could not reach Meta to verify account health (${e instanceof Error ? e.message : "network error"}). Please try again.`,
        verified: false,
      };
    }
    return { ok: true, health: "AVAILABLE", issue: null, errorCodes: [], reason: null, verified: false };
  }
}

/**
 * Atomically pauses all active runs (and optionally a recently completed run whose
 * async status returned 131042) belonging to the same (clientId, wabaId).
 * Preserves the original pausedAt timestamp monotonically.
 */
export async function pauseWabaRunsForMetaPayment(params: {
  clientId: string;
  wabaId: string | null;
  triggerRunId?: string | null;
  errorCode?: number | null;
  error?: string | null;
  at?: Date;
}): Promise<{ pausedRunIds: string[] }> {
  const now = params.at ?? new Date();
  const code = params.errorCode ?? 131042;
  const sanitizedError = explainError(code, params.error);

  return db.$transaction(async (tx) => {
    await acquireWabaPaymentLock(tx, params.clientId, params.wabaId);
    const campaignWhere = await campaignWabaFilter(tx, params.clientId, params.wabaId);

    const activeOrTriggerRuns = await tx.campaignRun.findMany({
      where: {
        campaign: campaignWhere,
        OR: [
          {
            status: {
              in: [
                "RUNNING",
                "WAITING_TEMPLATE",
                "WAITING_CONNECTION",
                "WAITING_LIMIT",
                "WAITING_QUALITY",
                "WAITING_QUIET",
                "WAITING_FUNDS",
              ],
            },
          },
          ...(params.triggerRunId ? [{ id: params.triggerRunId, status: "COMPLETED" as const }] : []),
        ],
      },
      select: { id: true, status: true, pauseReason: true, pausedAt: true },
    });

    const toPause = activeOrTriggerRuns.filter((r) => r.pauseReason !== META_PAYMENT_PAUSE_REASON);
    if (toPause.length === 0) {
      return { pausedRunIds: [] };
    }

    const pausedRunIds: string[] = [];
    for (const r of toPause) {
      await tx.campaignRun.update({
        where: { id: r.id },
        data: {
          status: "WAITING_FUNDS",
          pauseReason: META_PAYMENT_PAUSE_REASON,
          pausedErrorCode: code,
          pausedError: sanitizedError,
          pausedAt: r.pausedAt ?? now,
          pausedWabaId: params.wabaId ?? null,
          completedAt: null,
          nextBatchAt: META_HOLD_UNTIL_RESUME,
        },
      });
      pausedRunIds.push(r.id);
    }

    return { pausedRunIds };
  });
}

/** True when any run on the same (clientId, wabaId) currently holds an unresolved META_PAYMENT pause. */
export async function hasActiveWabaPaymentPause(
  clientId: string,
  wabaId: string | null | undefined,
  tx: DbClient = db,
): Promise<boolean> {
  const campaignWhere = await campaignWabaFilter(tx, clientId, wabaId);
  const hit = await tx.campaignRun.findFirst({
    where: {
      status: "WAITING_FUNDS",
      pauseReason: META_PAYMENT_PAUSE_REASON,
      campaign: campaignWhere,
    },
    select: { id: true },
  });
  return Boolean(hit);
}

/** Safe run completion helper serialized against WABA pause state so COMPLETED never overwrites WAITING_FUNDS. */
export async function completeCampaignRunSafely(
  runId: string,
  clientId: string,
  wabaId: string | null | undefined,
): Promise<{ completed: boolean; reason?: string }> {
  return db.$transaction(async (tx) => {
    await acquireWabaPaymentLock(tx, clientId, wabaId);
    const run = await tx.campaignRun.findUnique({
      where: { id: runId },
      select: { id: true, status: true, pauseReason: true },
    });
    if (!run) return { completed: false, reason: "NOT_FOUND" };
    if (run.pauseReason === META_PAYMENT_PAUSE_REASON || run.status !== "RUNNING") {
      return { completed: false, reason: run.pauseReason ?? run.status };
    }
    const [queuedLeft, submittingAttempts] = await Promise.all([
      tx.message.count({ where: { runId, status: "QUEUED" } }),
      tx.messageDeliveryAttempt.count({
        where: {
          status: "SUBMITTING",
          message: { runId },
        },
      }),
    ]);
    if (queuedLeft > 0 || submittingAttempts > 0) {
      return { completed: false, reason: "IN_FLIGHT_OR_QUEUED" };
    }
    await tx.campaignRun.update({
      where: { id: runId },
      data: { status: "COMPLETED", completedAt: new Date() },
    });
    return { completed: true };
  });
}

/** Active Meta payment pauses for a client, used for the global banner, popup, and notifications. */
export async function getActiveMetaPaymentPauses(clientId: string): Promise<ActiveMetaPaymentPause[]> {
  const runs = await db.campaignRun.findMany({
    where: {
      status: "WAITING_FUNDS",
      pauseReason: META_PAYMENT_PAUSE_REASON,
      campaign: { clientId },
    },
    include: {
      campaign: { select: { id: true, name: true, senderId: true } },
    },
    orderBy: [{ pausedAt: "desc" }, { startedAt: "desc" }],
  });
  if (!runs.length) return [];

  const runIds = runs.map((r) => r.id);
  const [failedCounts, queuedCounts, accInfo] = await Promise.all([
    db.message.groupBy({
      by: ["runId"],
      where: {
        runId: { in: runIds },
        status: "FAILED",
        errorCode: 131042,
      },
      _count: true,
    }),
    db.message.groupBy({
      by: ["runId"],
      where: { runId: { in: runIds }, status: "QUEUED" },
      _count: true,
    }),
    getMetaAccountInfo(runs[0].pausedWabaId ?? null, clientId).catch(() => null),
  ]);

  const failMap = new Map(failedCounts.map((r) => [r.runId!, r._count]));
  const queueMap = new Map(queuedCounts.map((r) => [r.runId!, r._count]));

  return runs.map((r) => ({
    campaignId: r.campaign.id,
    campaignName: r.campaign.name,
    runId: r.id,
    pausedAt: (r.pausedAt ?? r.startedAt).toISOString(),
    pausedErrorCode: r.pausedErrorCode ?? 131042,
    pausedError: r.pausedError ?? "Meta reported a billing or payment eligibility issue (131042).",
    pausedWabaId: r.pausedWabaId ?? accInfo?.wabaId ?? null,
    failedCount: failMap.get(r.id) ?? 0,
    queuedCount: queueMap.get(r.id) ?? 0,
    billingUrl: accInfo?.billingUrl || "https://business.facebook.com/latest/billing_hub/accounts/",
  }));
}

/** Counts unresolved 131042 payment failures eligible for recovery in specific campaign runs. */
export async function countPaymentRecoverableMessages(runIds: string[]): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!runIds.length) return result;
  const rows = await db.message.findMany({
    where: {
      runId: { in: runIds },
      status: "FAILED",
      errorCode: 131042,
      customer: withCampaignEligibleCustomer({ optedOut: false, unreachable: false, deletedAt: null }),
      deliveryAttempts: {
        none: { status: { in: ["SUBMITTING", "ACCEPTED", "DELIVERED", "READ"] } },
      },
    },
    select: { runId: true },
  });
  for (const r of rows) {
    if (!r.runId) continue;
    result.set(r.runId, (result.get(r.runId) ?? 0) + 1);
  }
  return result;
}

/** Computes a deterministic request hash for an outbound template attempt. */
export function computeAttemptRequestSha256(input: {
  templateId: string | null;
  templateName: string;
  customerId: string;
  phone: string;
  renderedText?: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        templateId: input.templateId,
        templateName: input.templateName,
        customerId: input.customerId,
        phone: input.phone,
        renderedText: input.renderedText ?? null,
      }),
    )
    .digest("hex");
}

/**
 * Prepares eligible 131042-failed messages in the given run(s) for controlled recovery:
 * - Preserves SentTemplateSnapshot 100% immutably (never deletes/updates snapshots).
 * - Backfills Attempt #1 for legacy rows lacking MessageDeliveryAttempt so old wamid callbacks stay isolated.
 * - Reuses the same logical Message row when the template snapshot hash still matches (1 bubble in Chats).
 * - Only creates a fresh logical Message when the merchant edited the template since Attempt #1.
 */
export async function requeuePaymentFailedMessagesInTx(
  tx: DbTx,
  opts: {
    clientId: string;
    runIds: string[];
    cfg: WaConfig;
  },
): Promise<{ requeuedCount: number; supersededCount: number; messageIds: string[] }> {
  const eligible = await tx.message.findMany({
    where: {
      runId: { in: opts.runIds },
      status: "FAILED",
      errorCode: 131042,
      customer: withCampaignEligibleCustomer({ clientId: opts.clientId, optedOut: false, unreachable: false, deletedAt: null }),
      deliveryAttempts: {
        none: { status: { in: ["SUBMITTING", "ACCEPTED", "DELIVERED", "READ"] } },
      },
    },
    include: {
      customer: true,
      template: true,
      sentTemplateSnapshot: { select: { id: true, renderSha256: true } },
      deliveryAttempts: { orderBy: { attemptNumber: "desc" }, take: 1 },
    },
    orderBy: { createdAt: "asc" },
  });

  let requeuedCount = 0;
  let supersededCount = 0;
  const messageIds: string[] = [];

  for (const m of eligible) {
    if (!isMetaPaymentDeliveryError(m.errorCode)) continue;

    // Preserve the failed attempt in MessageDeliveryAttempt before clearing Message.waMessageId for retry
    if (m.deliveryAttempts.length === 0 && m.waMessageId) {
      await tx.messageDeliveryAttempt.create({
        data: {
          clientId: opts.clientId,
          messageId: m.id,
          attemptNumber: 1,
          idempotencyKey: `${m.id}:att:1`,
          provider: m.provider,
          providerMessageId: m.waMessageId,
          status: "FAILED",
          errorCode: m.errorCode,
          error: m.error,
          submittedAt: m.sentAt ?? m.createdAt,
          completedAt: m.failedAt ?? m.createdAt,
        },
      });
    }

    let snapshotDiffers = false;
    if (m.sentTemplateSnapshot && m.template) {
      const rendered = renderFor(
        {
          ...m.template,
          headerText: m.template.headerText ?? "",
          footer: m.template.footer ?? "",
          variables: (m.template.variables ?? {}) as VarMap,
        },
        m.customer,
      );
      const renderedText = [rendered.header, rendered.body, rendered.footer].filter(Boolean).join("\n\n");
      const prepared = await buildPreparedTemplateSnapshot({
        clientId: opts.clientId,
        messageId: m.id,
        template: m.template,
        customer: m.customer,
        cfg: opts.cfg,
        renderedText,
      });
      if (sha256Json(prepared.renderSnapshot) !== m.sentTemplateSnapshot.renderSha256) {
        snapshotDiffers = true;
      }
    }

    if (snapshotDiffers && m.template) {
      // Template changed after original failure: keep original SentTemplateSnapshot immutable on the old record
      await tx.message.update({
        where: { id: m.id },
        data: {
          status: "SKIPPED",
          error: "Template updated before Meta billing recovery",
          errorCode: null,
        },
      });
      const replacement = await tx.message.create({
        data: {
          runId: m.runId,
          customerId: m.customerId,
          templateId: m.template.id,
          templateName: m.template.name,
          status: "QUEUED",
          provider: m.provider,
        },
        select: { id: true },
      });
      messageIds.push(replacement.id);
      supersededCount++;
      requeuedCount++;
    } else {
      // Unchanged template: reuse the exact logical Message row & immutable SentTemplateSnapshot (1 bubble in Chats)
      await tx.message.update({
        where: { id: m.id },
        data: {
          status: "QUEUED",
          waMessageId: null,
          error: null,
          errorCode: null,
          failedAt: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          billable: null,
        },
      });
      messageIds.push(m.id);
      requeuedCount++;
    }
  }

  return { requeuedCount, supersededCount, messageIds };
}
