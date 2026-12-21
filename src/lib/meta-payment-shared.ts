/**
 * Shared constants and pure classifiers for Meta WhatsApp billing/payment and
 * account-eligibility pauses (safe for both client and server modules).
 */

export const META_PAYMENT_PAUSE_REASON = "META_PAYMENT" as const;
export const META_VERIFICATION_PAUSE_REASON = "META_BUSINESS_VERIFICATION" as const;
export const META_RESTRICTED_PAUSE_REASON = "META_ACCOUNT_RESTRICTED" as const;

export type MetaSendBlockReason =
  | typeof META_PAYMENT_PAUSE_REASON
  | typeof META_VERIFICATION_PAUSE_REASON
  | typeof META_RESTRICTED_PAUSE_REASON
  | "META_PERMISSION"
  | "META_UNKNOWN";

export type MetaAccountHealth = "AVAILABLE" | "LIMITED" | "BLOCKED" | "UNKNOWN";

export type MetaAccountIssue =
  | "PAYMENT_ELIGIBILITY"
  | "BUSINESS_VERIFICATION"
  | "ACCOUNT_RESTRICTED"
  | "PERMISSION"
  | "UNKNOWN";

export type ActiveMetaPaymentPause = {
  campaignId: string;
  campaignName: string;
  runId: string;
  pausedAt: string;
  pausedErrorCode: number;
  pausedError: string;
  pausedWabaId: string | null;
  failedCount: number;
  queuedCount: number;
  billingUrl: string;
};

/**
 * Defense-in-depth future timestamp for META_PAYMENT paused runs so legacy code
 * without pauseReason awareness cannot accidentally auto-wake them via nextBatchAt <= now.
 */
export const META_HOLD_UNTIL_RESUME = new Date("2099-01-01T00:00:00.000Z");

/** Delivery error codes confirmed as Meta WABA payment / billing eligibility failures. */
export const META_PAYMENT_DELIVERY_CODES: ReadonlySet<number> = new Set([131042]);

/** WABA health_status error codes indicating billing / payment method block (141010 is Business Verification, NOT payment). */
export const META_PAYMENT_HEALTH_CODES: ReadonlySet<number> = new Set([131042, 141006]);

export const ATTEMPT_CALLBACK_PREFIX = "att:";

export function classifyMetaAccountIssue(errorCode: number | null | undefined): MetaAccountIssue {
  const code = errorCode != null ? Number(errorCode) : NaN;
  if (!Number.isFinite(code)) return "UNKNOWN";
  if (code === 131042 || code === 141006) return "PAYMENT_ELIGIBILITY";
  if (code === 141010) return "BUSINESS_VERIFICATION";
  if (code === 131031 || code === 368 || code === 131048) return "ACCOUNT_RESTRICTED";
  if (code === 0 || code === 3 || code === 10 || code === 190 || code === 200 || code === 131005) return "PERMISSION";
  return "UNKNOWN";
}

export function isMetaPaymentDeliveryError(code: number | null | undefined): boolean {
  return code != null && META_PAYMENT_DELIVERY_CODES.has(Number(code));
}

export function isMetaPaymentPauseReason(reason: string | null | undefined): boolean {
  return reason === META_PAYMENT_PAUSE_REASON;
}

export function encodeAttemptCallbackData(attemptId: string): string {
  const value = `${ATTEMPT_CALLBACK_PREFIX}${attemptId}`;
  if (value.length > 512) {
    throw new Error("Callback correlation payload exceeds Meta 512-char limit");
  }
  return value;
}

export function decodeAttemptCallbackData(
  raw: string | null | undefined,
): { kind: "attempt"; attemptId: string } | { kind: "message"; messageId: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(ATTEMPT_CALLBACK_PREFIX)) {
    const attemptId = trimmed.slice(ATTEMPT_CALLBACK_PREFIX.length).trim();
    return attemptId ? { kind: "attempt", attemptId } : null;
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { attemptId?: unknown };
      if (typeof parsed.attemptId === "string" && parsed.attemptId.trim()) {
        return { kind: "attempt", attemptId: parsed.attemptId.trim() };
      }
    } catch {
      // Fall through to raw messageId check
    }
  }
  return { kind: "message", messageId: trimmed };
}
