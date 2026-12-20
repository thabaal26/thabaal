import type { Prisma } from "@prisma/client";

export type MarketingGapScope = "PORTFOLIO" | "PER_NUMBER";

export type MarketingGapPolicy =
  | {
      mode: "PORTFOLIO";
      effectiveSenderId: string | null;
      gapHours: number;
      evaluatedAt: Date;
    }
  | {
      mode: "PER_NUMBER";
      effectiveSenderId: string;
      gapHours: number;
      evaluatedAt: Date;
    };

export type GapSourceBucket = "this_number" | "unattributed" | "other_number";

export function normalizeMarketingGapScope(raw?: string | null): MarketingGapScope {
  return raw === "PER_NUMBER" ? "PER_NUMBER" : "PORTFOLIO";
}

/**
 * Constructs a typed MarketingGapPolicy.
 * If PER_NUMBER is requested without a resolved non-empty effectiveSenderId,
 * fails conservatively to PORTFOLIO so missing sender identity never silently bypasses cooldown.
 */
export function buildMarketingGapPolicy(opts: {
  scope?: string | null;
  effectiveSenderId?: string | null;
  gapHours: number;
  evaluatedAt?: Date;
}): MarketingGapPolicy {
  const gapHours = Math.max(0, Math.round(opts.gapHours || 0));
  const evaluatedAt = opts.evaluatedAt ?? new Date();
  const senderId = opts.effectiveSenderId?.trim() || null;
  if (normalizeMarketingGapScope(opts.scope) === "PER_NUMBER" && senderId) {
    return {
      mode: "PER_NUMBER",
      effectiveSenderId: senderId,
      gapHours,
      evaluatedAt,
    };
  }
  return {
    mode: "PORTFOLIO",
    effectiveSenderId: senderId,
    gapHours,
    evaluatedAt,
  };
}

/**
 * Prisma Message filter for Thabaal's internal marketing cooldown.
 * - PORTFOLIO: counts marketing messages sent from any number on the client.
 * - PER_NUMBER: counts marketing messages from effectiveSenderId AND conservatively includes
 *   legacy rows where senderId IS NULL (unknown sender attribution).
 * Never used for Meta 131049/130472 holdbacks, opt-outs, or unreachable flags.
 */
export function marketingGapMessageSenderWhere(
  policy?: Pick<MarketingGapPolicy, "mode" | "effectiveSenderId"> | null,
): Prisma.MessageWhereInput {
  if (!policy || policy.mode !== "PER_NUMBER" || !policy.effectiveSenderId) return {};
  return {
    OR: [{ senderId: policy.effectiveSenderId }, { senderId: null }],
  };
}

/**
 * Classifies a customer's recent qualifying marketing sends into a single disjoint bucket.
 * Priority: this_number > unattributed (senderId IS NULL) > other_number.
 */
export function classifyGapSource(
  senderIds: readonly (string | null | undefined)[],
  effectiveSenderId: string | null,
): GapSourceBucket | null {
  if (!senderIds.length) return null;
  let sawNull = false;
  let sawOther = false;
  for (const sid of senderIds) {
    if (effectiveSenderId && sid === effectiveSenderId) return "this_number";
    if (!sid) sawNull = true;
    else sawOther = true;
  }
  if (sawNull) return "unattributed";
  if (sawOther) return "other_number";
  return null;
}
