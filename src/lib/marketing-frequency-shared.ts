/**
 * Browser-safe, pure rolling marketing-frequency policy helpers (Layer 1).
 * Independent of Thabaal's 72h sender cooldown and Meta's 131049 holdback.
 * Applies tenant-wide across ALL WhatsApp numbers, WABAs, and portfolios.
 *
 * These are conservative Thabaal platform safety defaults (not published Meta numerical caps),
 * designed to prevent multi-number promotional spam across concurrent campaigns.
 */

export const MAX_MARKETING_PER_24H = 1;
export const MAX_MARKETING_PER_7D = 3;
export const RISK_POLICY_VERSION = "v2.0";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const ROLLING_24H_MS = 24 * HOUR_MS;
export const ROLLING_7D_MS = 7 * DAY_MS;

export type FrequencyTier = "normal" | "caution" | "protected";
export type FrequencyBlockReason = "ROLLING_24H_CAP" | "ROLLING_7D_CAP" | null;

export type CustomerFrequencyEvaluation = {
  touch24h: number;
  touch7d: number;
  tier: FrequencyTier;
  blocked: boolean;
  blockedReason: FrequencyBlockReason;
  nextEligible24hAt: string | null;
  nextEligible7dAt: string | null;
  nextEligibleAt: string | null;
};

/**
 * Evaluates a customer's rolling 24h and 7d marketing touch timestamps (UTC epoch ms).
 * Caller must pass deduplicated logical marketing touch timestamps (never count retries twice).
 */
export function evaluateCustomerFrequency(
  touchTimestampsMs: readonly number[],
  nowMs = Date.now(),
  caps?: { max24h?: number; max7d?: number },
): CustomerFrequencyEvaluation {
  // Tenants may tighten limits downward; never allow loosening above platform defaults here.
  const max24h = Math.max(0, Math.min(MAX_MARKETING_PER_24H, caps?.max24h ?? MAX_MARKETING_PER_24H));
  const max7d = Math.max(0, Math.min(MAX_MARKETING_PER_7D, caps?.max7d ?? MAX_MARKETING_PER_7D));

  const cutoff24h = nowMs - ROLLING_24H_MS;
  const cutoff7d = nowMs - ROLLING_7D_MS;

  const in7d = touchTimestampsMs
    .filter((ts) => Number.isFinite(ts) && ts > cutoff7d && ts <= nowMs + 60_000)
    .sort((a, b) => a - b);
  const in24h = in7d.filter((ts) => ts > cutoff24h);

  const touch24h = in24h.length;
  const touch7d = in7d.length;

  const hit24h = touch24h >= max24h;
  const hit7d = touch7d >= max7d;

  let nextEligible24hAt: string | null = null;
  let nextEligible7dAt: string | null = null;
  let unlockMs: number | null = null;

  if (hit24h && in24h.length > 0) {
    const idx = Math.max(0, in24h.length - max24h);
    const ms = in24h[idx] + ROLLING_24H_MS;
    nextEligible24hAt = new Date(ms).toISOString();
    unlockMs = unlockMs === null ? ms : Math.max(unlockMs, ms);
  }
  if (hit7d && in7d.length > 0) {
    const idx = Math.max(0, in7d.length - max7d);
    const ms = in7d[idx] + ROLLING_7D_MS;
    nextEligible7dAt = new Date(ms).toISOString();
    unlockMs = unlockMs === null ? ms : Math.max(unlockMs, ms);
  }

  const blocked = hit24h || hit7d;
  const blockedReason: FrequencyBlockReason = hit24h ? "ROLLING_24H_CAP" : hit7d ? "ROLLING_7D_CAP" : null;
  const tier: FrequencyTier = blocked ? "protected" : touch7d >= 2 ? "caution" : "normal";

  return {
    touch24h,
    touch7d,
    tier,
    blocked,
    blockedReason,
    nextEligible24hAt,
    nextEligible7dAt,
    nextEligibleAt: unlockMs !== null ? new Date(unlockMs).toISOString() : null,
  };
}

/**
 * Effective sender capacity = MIN(sender dailyCap left, conservative portfolio capacity left).
 * Never multiplies shared portfolio capacity across numbers.
 */
export function computeEffectiveSenderCapacity(opts: {
  senderDailyCapLeft: number | null;
  portfolioLeft: number | null;
}): number | null {
  const vals = [opts.senderDailyCapLeft, opts.portfolioLeft].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  if (!vals.length) return null;
  return Math.max(0, Math.min(...vals));
}
