import "server-only";
import type { Prisma } from "@prisma/client";
import { AUDIENCE_PREFIX, decodeTags } from "./audience-tags";
import { normalizeExtraFilters } from "./customer-tags";
import { db } from "./db";
import { catalogFor, customersWithProducts } from "./product-scope";
import { withCampaignEligibleCustomer } from "./chat-archive";
import { normKey } from "./catalog-match";
import { INACTIVE_TAG } from "./schedule";
import { SKIP_CODES, SKIP_DAYS } from "./held";
import { withSamePerson } from "./linked-numbers";
import { cleanSegments, segmentCustomerIds } from "./engagement-segments";
import { marketingGapMessageSenderWhere, type MarketingGapPolicy } from "./marketing-gap";

// Saved audiences: a named filter over a client's customers that campaigns can send to.
// Campaigns store it as audienceTag "aud:<id>"; tags work too (see src/lib/audience-tags.ts).

export type AudienceFilter = {
  /** Customer must have every one of these tags. */
  tags?: string[];
  /** And none of these. */
  excludeTags?: string[];
  /** Custom imported Excel column filters (`extra[key]` IN values). */
  extra?: Record<string, string[]>;
  region?: string;
  /** Area as written on the customer, e.g. "Sellur". */
  area?: string;
  /** Text found in what they buy or in any of their orders, e.g. "ghee". */
  bought?: string;
  /** Ordered within the last N days. */
  orderedWithinDays?: number;
  /** Has ordered before, but not in the last N days. */
  noOrderForDays?: number;
  neverOrdered?: boolean;
};

const DAY = 86_400_000;
export { AUDIENCE_PREFIX };

export function cleanFilter(f: AudienceFilter): AudienceFilter {
  const tags = (xs?: string[]) => [...new Set((xs ?? []).map((t) => t.trim()).filter(Boolean))];
  const days = (n?: number) => (n && n > 0 && n <= 3650 ? Math.round(n) : undefined);
  const extra = normalizeExtraFilters(f.extra);
  return {
    ...(tags(f.tags).length && { tags: tags(f.tags) }),
    ...(tags(f.excludeTags).length && { excludeTags: tags(f.excludeTags) }),
    ...(Object.keys(extra).length && { extra }),
    ...(f.region?.trim() && { region: f.region.trim() }),
    ...(f.area?.trim() && { area: f.area.trim() }),
    ...(f.bought?.trim() && { bought: f.bought.trim().slice(0, 60) }),
    ...(days(f.orderedWithinDays) && { orderedWithinDays: days(f.orderedWithinDays) }),
    ...(days(f.noOrderForDays) && { noOrderForDays: days(f.noOrderForDays) }),
    ...(f.neverOrdered && { neverOrdered: true }),
  };
}

/** Customers matching the filter: always opted in, reachable and not archived, like any campaign audience. */
export async function audienceWhere(clientId: string, raw: AudienceFilter, now = new Date(), requirePositiveConsent = false): Promise<Prisma.CustomerWhereInput> {
  const f = cleanFilter(raw);
  const and: Prisma.CustomerWhereInput[] = [
    withCampaignEligibleCustomer({
      clientId,
      optedOut: false,
      unreachable: false,
      deletedAt: null,
      ...(requirePositiveConsent ? { optInAt: { not: null }, optInSource: { not: null } } : {}),
    }),
  ];
  if (f.tags) and.push({ tags: { hasEvery: f.tags } });
  if (f.excludeTags) and.push({ NOT: { tags: { hasSome: f.excludeTags } } });
  if (f.extra) {
    for (const [key, vals] of Object.entries(f.extra)) {
      and.push({ OR: vals.map((v) => ({ extra: { path: [key], equals: v } })) });
    }
  }
  if (f.region) and.push({ region: { equals: f.region, mode: "insensitive" } });
  if (f.area) and.push({ location: { contains: f.area, mode: "insensitive" } });
  if (f.bought) {
    // Catalogue products whose name has the words typed ("ghee" finds "Ghee 100ml"), and who bought them.
    const catalog = await catalogFor(clientId);
    const want = normKey(f.bought);
    const names = catalog.products.filter((p) => normKey(p.name).includes(want)).map((p) => p.name);
    const exact = catalog.item({ name: f.bought });
    if (exact) names.push(exact.name);
    and.push({ id: { in: names.length ? await customersWithProducts(clientId, names) : [] } });
  }
  const live = { status: { not: "CANCELLED" as const } };
  if (f.orderedWithinDays) and.push({ orders: { some: { ...live, createdAt: { gte: new Date(now.getTime() - f.orderedWithinDays * DAY) } } } });
  if (f.noOrderForDays) {
    and.push({ orders: { some: live } });
    and.push({ orders: { none: { ...live, createdAt: { gte: new Date(now.getTime() - f.noOrderForDays * DAY) } } } });
  }
  if (f.neverOrdered) and.push({ orders: { none: live } });
  return { AND: and };
}

/** Plain-language summary, e.g. "tagged ghee · in Sellur · no order for 30 days". */
export function describeFilter(raw: AudienceFilter) {
  const f = cleanFilter(raw);
  const extraDesc = f.extra
    ? Object.entries(f.extra).map(([k, vals]) => `${k}: ${vals.join(" / ")}`)
    : [];
  const parts = [
    f.tags && `tagged ${f.tags.join(" + ")}`,
    f.excludeTags && `not tagged ${f.excludeTags.join(", ")}`,
    ...extraDesc,
    f.region && f.region,
    f.area && `in ${f.area}`,
    f.bought && `bought “${f.bought}”`,
    f.orderedWithinDays && `ordered in the last ${f.orderedWithinDays} days`,
    f.noOrderForDays && `no order for ${f.noOrderForDays}+ days`,
    f.neverOrdered && "never ordered",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "all opted-in customers";
}

/** People added to or left out of a campaign by hand (Campaign.includeIds / excludeIds), and its engagement segments. */
export type CampaignPeople = {
  includeIds?: readonly string[];
  excludeIds?: readonly string[];
  segments?: readonly string[];
  requirePositiveConsent?: boolean;
  isCohortFrozen?: boolean;
};

/**
 * The customer filter for a campaign: its audienceTag (a saved audience, one or more tags, or everyone), plus the
 * people added by hand, minus the people left out (each with all their numbers). With segments (Engaged, Seen, Reached, Dormant,
 * Inactive, Not reached yet; lib/engagement-segments.ts), "Send to" keeps only customers in one of them, worked out
 * from the business's whole campaign history at that moment. Opted-out and unreachable customers are never in it; Inactive
 * ones (INACTIVE_TAG) only when the campaign picks that tag or adds them by hand.
 */
export async function campaignAudienceWhere(
  clientId: string,
  audienceTag: string | null,
  people: CampaignPeople = {},
  options?: { requirePositiveConsent?: boolean }
): Promise<Prisma.CustomerWhereInput> {
  const requirePositiveConsent = Boolean(options?.requirePositiveConsent ?? people.requirePositiveConsent);
  const segments = cleanSegments(people.segments);
  // Every read here is independent: one round.
  const [picked, segmentIds, include, exclude] = await Promise.all([
    sendToWhere(clientId, audienceTag, requirePositiveConsent),
    segments.length ? segmentCustomerIds(clientId, segments) : null,
    // A person with several numbers is added or left out as a whole (lib/linked-numbers.ts).
    withSamePerson(clientId, people.includeIds ?? []),
    withSamePerson(clientId, people.excludeIds ?? []),
  ]);
  const kept = decodeTags(audienceTag)?.tags.includes(INACTIVE_TAG) ? picked : { AND: [picked, { NOT: { tags: { has: INACTIVE_TAG } } }] };
  const send: Prisma.CustomerWhereInput = segmentIds ? { AND: [kept, { id: { in: segmentIds } }] } : kept;

  // Strict child cohort isolation: if cohort is explicitly frozen (or audienceTag is "cohort:frozen"),
  // membership is 100% frozen to the explicit includeIds and NEVER falls back to base / Everyone.
  const isCohortFrozen = Boolean(
    people.isCohortFrozen === true ||
    audienceTag === "cohort:frozen"
  );
  if (isCohortFrozen) {
    const finalIds = exclude.length ? include.filter((id) => !exclude.includes(id)) : include;
    return withCampaignEligibleCustomer({
      id: { in: finalIds },
      clientId,
      optedOut: false,
      unreachable: false,
      deletedAt: null,
      ...(requirePositiveConsent ? { optInAt: { not: null }, optInSource: { not: null } } : {}),
    });
  }

  if (!include.length && !exclude.length) return send;
  const includeBase: Prisma.CustomerWhereInput = withCampaignEligibleCustomer({
    id: { in: include },
    clientId,
    optedOut: false,
    unreachable: false,
    deletedAt: null,
    ...(requirePositiveConsent ? { optInAt: { not: null }, optInSource: { not: null } } : {}),
  });
  return {
    AND: [
      include.length ? { OR: [send, includeBase] } : send,
      ...(exclude.length ? [{ id: { notIn: exclude } }] : []),
    ],
  };
}

/**
 * Customers a campaign starting at `at` would skip at send time (lib/dispatcher.ts): they got an offer within the
 * business's gap between offers (respecting PORTFOLIO vs PER_NUMBER scope), or Meta held one back from them lately (lib/held.ts).
 * Meta 131049/130472 holdbacks are ALWAYS global across all sender numbers.
 */
export function offerSkipWhere(
  gapHours: number,
  at: Date,
  policy?: Pick<MarketingGapPolicy, "mode" | "effectiveSenderId"> | null,
): Prisma.CustomerWhereInput {
  const recent: Prisma.MessageWhereInput[] = [
    { status: "FAILED", errorCode: { in: SKIP_CODES }, failedAt: { gt: new Date(at.getTime() - SKIP_DAYS * DAY) } },
  ];
  if (gapHours > 0) {
    recent.push({
      status: { in: ["SENT", "DELIVERED", "READ"] },
      // Exact boundary: cooldownActive = (at - sentAt) < gapHours => sentAt > at - gapHours
      sentAt: { gt: new Date(at.getTime() - gapHours * 3_600_000) },
      template: { category: "MARKETING" },
      ...marketingGapMessageSenderWhere(policy),
    });
  }
  return { messages: { some: { OR: recent } } };
}

/** A one-time campaign sent again within this many days is the same send carried on (see alreadyReachedWhere). */
export const RESUME_WITHIN_DAYS = 7;

/**
 * Customers this campaign (or its split-child origin family) already reached lately (Meta accepted its message in the last RESUME_WITHIN_DAYS).
 * Prevents resending the same ONCE offer if a campaign's senderId changes or a recipient is moved into a split child draft.
 */
export function alreadyReachedWhere(
  campaignId: string,
  now = new Date(),
  originCampaignId?: string | null,
): Prisma.CustomerWhereInput {
  const since = new Date(now.getTime() - RESUME_WITHIN_DAYS * DAY);
  const familyId = originCampaignId?.trim() || campaignId;
  return {
    messages: {
      some: {
        status: { in: ["SENT", "DELIVERED", "READ"] },
        sentAt: { gte: since },
        run: {
          campaign: {
            OR: [{ id: familyId }, { originCampaignId: familyId }, { id: campaignId }],
          },
        },
      },
    },
  };
}

/** The customer filter for a campaign's audienceTag alone. */
async function sendToWhere(clientId: string, audienceTag: string | null, requirePositiveConsent = false): Promise<Prisma.CustomerWhereInput> {
  const base: Prisma.CustomerWhereInput = withCampaignEligibleCustomer({
    clientId,
    optedOut: false,
    unreachable: false,
    deletedAt: null,
    ...(requirePositiveConsent ? { optInAt: { not: null }, optInSource: { not: null } } : {}),
  });
  if (!audienceTag) return base;
  if (audienceTag === "cohort:frozen") return { id: { in: [] } };
  if (audienceTag.startsWith(AUDIENCE_PREFIX)) {
    const a = await db.audience.findFirst({ where: { id: audienceTag.slice(AUDIENCE_PREFIX.length), clientId } });
    // A deleted audience must not fall back to "everyone".
    if (!a) return { id: { in: [] } };
    return audienceWhere(clientId, a.filter as AudienceFilter, new Date(), requirePositiveConsent);
  }
  const pick = decodeTags(audienceTag);
  // A tag list that can't be read must not fall back to "everyone" either.
  if (!pick?.tags.length) return { id: { in: [] } };
  if (pick.tags.length === 1) return { ...base, tags: { has: pick.tags[0] } };
  return { ...base, tags: pick.match === "all" ? { hasEvery: pick.tags } : { hasSome: pick.tags } };
}

/**
 * Raw audience matcher for preflight, recovery planning, and canonical disjoint counts:
 * applies the exact same `Everyone` / single-tag / multi-tag (`any` vs `all`) / saved-audience /
 * segments / `cohort:frozen` / `includeIds` / `excludeIds` scoping as `campaignAudienceWhere()`,
 * WITHOUT pre-filtering `optedOut`, `unreachable`, `optInAt`, `chatArchivedAt`, or `INACTIVE_TAG`,
 * so callers can classify and display every exclusion truthfully while strictly honoring tag boundaries.
 */
export async function campaignAudienceRawWhere(
  clientId: string,
  audienceTag: string | null,
  people: CampaignPeople = {},
): Promise<Prisma.CustomerWhereInput> {
  const isCohortFrozen = Boolean(people.isCohortFrozen === true || audienceTag === "cohort:frozen");
  const segments = isCohortFrozen ? [] : cleanSegments(people.segments);
  const [segmentIds, include, exclude] = await Promise.all([
    segments.length ? segmentCustomerIds(clientId, segments) : null,
    withSamePerson(clientId, people.includeIds ?? []),
    withSamePerson(clientId, people.excludeIds ?? []),
  ]);

  if (isCohortFrozen) {
    const finalIds = exclude.length ? include.filter((id) => !exclude.includes(id)) : include;
    return { clientId, deletedAt: null, id: { in: finalIds } };
  }

  const tag = audienceTag?.trim() || null;
  let base: Prisma.CustomerWhereInput = { clientId, deletedAt: null };
  if (tag) {
    if (tag.startsWith(AUDIENCE_PREFIX)) {
      const a = await db.audience.findFirst({ where: { id: tag.slice(AUDIENCE_PREFIX.length), clientId } });
      if (!a) {
        base = { id: { in: [] } };
      } else {
        const w = await audienceWhere(clientId, a.filter as AudienceFilter, new Date(), false);
        // Strip optedOut/unreachable filters from the top-level AND[0] so exclusions stay visible
        const andList = Array.isArray(w.AND) ? [...w.AND] : [w];
        if (andList.length > 0 && typeof andList[0] === "object" && andList[0] !== null) {
          const first = { ...(andList[0] as Record<string, unknown>) };
          delete first.optedOut;
          delete first.unreachable;
          andList[0] = first as Prisma.CustomerWhereInput;
        }
        base = { AND: andList };
      }
    } else {
      const pick = decodeTags(tag);
      if (!pick?.tags.length) {
        base = { id: { in: [] } };
      } else if (pick.tags.length === 1) {
        base = { clientId, deletedAt: null, tags: { has: pick.tags[0] } };
      } else {
        base = {
          clientId,
          deletedAt: null,
          tags: pick.match === "all" ? { hasEvery: pick.tags } : { hasSome: pick.tags },
        };
      }
    }
  }

  const send: Prisma.CustomerWhereInput = segmentIds ? { AND: [base, { id: { in: segmentIds } }] } : base;
  if (!include.length && !exclude.length) return send;
  return {
    AND: [
      include.length ? { OR: [send, { id: { in: include }, clientId, deletedAt: null }] } : send,
      ...(exclude.length ? [{ id: { notIn: exclude } }] : []),
    ],
  };
}

/**
 * Resolves customer IDs belonging to an audience tag or saved audience for engagement segment scoping.
 * - null / "" -> returns null (tenant-wide Everyone mode)
 * - aud:<id> -> resolves saved audience and returns matching customer IDs
 * - tags (single or multiple) -> returns all matching active customer IDs in the tenant (including unreachable/paused)
 * - empty tags -> returns [] (0 matches)
 */
export async function audienceTagCustomerIds(
  clientId: string,
  audienceTag?: string | null,
): Promise<string[] | null> {
  const tag = audienceTag?.trim() || null;
  if (!tag) return null;

  if (tag.startsWith(AUDIENCE_PREFIX)) {
    const a = await db.audience.findFirst({ where: { id: tag.slice(AUDIENCE_PREFIX.length), clientId } });
    if (!a) return [];
    const where = await audienceWhere(clientId, a.filter as AudienceFilter);
    const matched = await db.customer.findMany({ where, select: { id: true } });
    return matched.map((m) => m.id);
  }

  const pick = decodeTags(tag);
  if (!pick?.tags.length) {
    return [];
  }

  const tagWhere: Prisma.CustomerWhereInput = withCampaignEligibleCustomer({
    clientId,
    deletedAt: null,
    tags: pick.match === "all" ? { hasEvery: pick.tags } : { hasSome: pick.tags },
  });
  const matched = await db.customer.findMany({ where: tagWhere, select: { id: true } });
  return matched.map((m) => m.id);
}

/**
 * Server-side immutability enforcement for frozen cohorts:
 * Reject any audience or recipient membership changes on an already frozen campaign.
 */
export function assertFrozenCohortImmutable(
  existing: { audienceTag?: string | null; includeIds?: string[] | null },
  incoming: { audienceTag?: string | null; includeIds?: string[] | null; segments?: string[] | null }
) {
  if (existing.audienceTag === "cohort:frozen") {
    const sameSortedIds = (a: string[] = [], b: string[] = []) => {
      if (a.length !== b.length) return false;
      const sA = [...a].sort();
      const sB = [...b].sort();
      return sA.every((v, i) => v === sB[i]);
    };
    const membershipChanged =
      !sameSortedIds(existing.includeIds ?? [], incoming.includeIds ?? []) ||
      incoming.audienceTag !== "cohort:frozen" ||
      (incoming.segments?.length ?? 0) > 0;

    if (membershipChanged) {
      throw new Error("Frozen cohort membership cannot be modified.");
    }
  }
}
