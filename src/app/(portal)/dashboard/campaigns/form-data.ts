import "server-only";
import { db } from "@/lib/db";
import { clientNumbers, numberLabel } from "@/lib/senders";
import { numberHealth, tierLimit } from "@/lib/limits";
import { segmentSummary } from "@/lib/engagement-segments";
import { AUDIENCE_PREFIX, audienceWhere, describeFilter, type AudienceFilter } from "@/lib/audiences";
import { campaignEligibleSql, withCampaignEligibleCustomer } from "@/lib/chat-archive";

/** One client's templates and audience sizes, for the campaign form. */
export async function campaignFormData(clientId: string) {
  const [templates, all, tags, numbers, saved, segments, health] = await Promise.all([
    db.template.findMany({
      where: { clientId, category: { not: "AUTHENTICATION" } },
      select: { id: true, name: true, category: true, status: true, businessAccountId: true },
      orderBy: { name: "asc" },
    }),
    db.customer.count({ where: withCampaignEligibleCustomer({ clientId, optedOut: false, deletedAt: null }) }),
    db.$queryRaw<{ tag: string; n: bigint }[]>`
      SELECT unnest(c.tags) AS tag, count(*) AS n
      FROM "Customer" c
      WHERE c."optedOut" = false AND c."deletedAt" IS NULL AND c."clientId" = ${clientId} AND ${campaignEligibleSql("c")}
      GROUP BY 1 ORDER BY 1`,
    clientNumbers(clientId),
    db.audience.findMany({ where: { clientId }, orderBy: { name: "asc" } }),
    segmentSummary(clientId),
    numberHealth(clientId),
  ]);
  const capacity = new Map(health.map((h) => [h.id, { known: h.tierKnown, limit: h.limit, left: h.left }]));
  // Saved audiences first, with live counts; then plain tags.
  const savedCounts = await Promise.all(saved.map(async (a) => db.customer.count({ where: await audienceWhere(clientId, a.filter as AudienceFilter) })));
  const audiences = saved.map((a, k) => ({ tag: `${AUDIENCE_PREFIX}${a.id}`, label: `★ ${a.name}`, hint: describeFilter(a.filter as AudienceFilter), n: savedCounts[k] }));
  return {
    templates,
    audience: { all, tags: [...audiences, ...tags.map((t) => ({ tag: t.tag, label: t.tag, hint: undefined as string | undefined, n: Number(t.n) }))] },
    numbers: numbers.map((n, index) => {
      const meta = tierLimit(n.messagingTier);
      // Only an admin's warm-up cap spreads a send over days; Meta's limit isn't enforced by Thabaal.
      void meta;
      const dailyLimit = n.dailyCap ?? null;
      return { id: n.id, label: numberLabel(n, index), businessAccountId: n.businessAccountId, isDefault: n.isDefault, dailyLimit, quality: n.qualityRating, capacity: capacity.get(n.id) ?? null };
    }),
    segments,
  };
}
