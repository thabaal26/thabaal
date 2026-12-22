import "server-only";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { db } from "./db";
import { APP_TZ } from "./format";
import { metaError } from "./meta-errors";
import { classifyMetaDeliveryError, type MetaDeliveryPolicyResult } from "./whatsapp/error-policy";
import { marketingGapMessageSenderWhere, type MarketingGapPolicy } from "./marketing-gap";

// Sending rules that protect a number's quality: no marketing at night, no customer
// flooded with offers, and no retrying people Meta says can't be reached.

const minutes = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/**
 * When quiet hours end if `now` falls inside them (in IST), else null. Handles windows
 * that cross midnight, like 21:00–09:00.
 */
type QuietRules = { quietFrom: string | null; quietTo: string | null };

/** Is this HH:mm (IST) inside the quiet window? Windows may cross midnight. */
export function isQuietTime(rules: QuietRules, hhmm: string) {
  if (!rules.quietFrom || !rules.quietTo || rules.quietFrom === rules.quietTo) return false;
  const from = minutes(rules.quietFrom);
  const to = minutes(rules.quietTo);
  const t = minutes(hhmm);
  return from < to ? t >= from && t < to : t >= from || t < to;
}

export function quietUntil(rules: QuietRules, now = new Date()) {
  if (!isQuietTime(rules, formatInTimeZone(now, APP_TZ, "HH:mm"))) return null;
  const today = formatInTimeZone(now, APP_TZ, "yyyy-MM-dd");
  let end = fromZonedTime(`${today}T${rules.quietTo}:00`, APP_TZ);
  if (end <= now) end = new Date(end.getTime() + 86_400_000);
  return end;
}

/**
 * Of these customers, who got a qualifying marketing message (SENT, DELIVERED, or READ) within the gap.
 * Under PORTFOLIO (default), matches across all senders; under PER_NUMBER, matches effectiveSenderId plus legacy null senders.
 */
export async function recentlyMarketed(
  customerIds: string[],
  gapHours: number,
  policy?: Pick<MarketingGapPolicy, "mode" | "effectiveSenderId" | "evaluatedAt"> | null,
) {
  if (!gapHours || !customerIds.length) return new Map<string, Date>();
  const nowMs = policy?.evaluatedAt ? policy.evaluatedAt.getTime() : Date.now();
  const rows = await db.message.findMany({
    where: {
      customerId: { in: customerIds },
      // Exact boundary: cooldownActive = (now - sentAt) < gapHours => sentAt > now - gapHours
      sentAt: { gt: new Date(nowMs - gapHours * 3_600_000), lte: new Date(nowMs) },
      status: { in: ["SENT", "DELIVERED", "READ"] },
      template: { category: "MARKETING" },
      ...marketingGapMessageSenderWhere(policy),
    },
    select: { customerId: true, sentAt: true },
    orderBy: { sentAt: "desc" },
  });
  const last = new Map<string, Date>();
  for (const r of rows) if (!last.has(r.customerId)) last.set(r.customerId, r.sentAt!);
  return last;
}

/** Updates the customer after a failed send, so campaigns stop retrying hopeless numbers. */
export async function applyFailure(
  customerId: string,
  code: number | null | undefined,
  details?: string | null
): Promise<MetaDeliveryPolicyResult | void> {
  // If details is provided, apply strict cause-aware error policy (CAM-03):
  if (details !== undefined) {
    const policy = classifyMetaDeliveryError(code, details);
    if (policy.isUnreachable) {
      await db.customer.update({ where: { id: customerId }, data: { unreachable: true } });
    }
    if (policy.action === "MARKETING_OPT_OUT") {
      await db.customer.update({ where: { id: customerId }, data: { optedOut: true } });
    }
    return policy;
  }

  // Fallback for legacy callers without details:
  const kind = metaError(code)?.kind;
  if (kind === "unreachable") await db.customer.update({ where: { id: customerId }, data: { unreachable: true } });
  if (kind === "stopped-marketing") await db.customer.update({ where: { id: customerId }, data: { optedOut: true } });
}
