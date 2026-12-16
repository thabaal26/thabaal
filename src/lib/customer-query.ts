import "server-only";
import type { Prisma } from "@prisma/client";
import { normalizeExtraFilters } from "./customer-tags";
import { customersWithProducts } from "./product-scope";

export type ScopeLike = { clientId?: string | null; isAdmin?: boolean };
const owned = (s: ScopeLike) => (s.clientId ? { clientId: s.clientId } : {});

export type CustomerFilters = {
  q?: string;
  tag?: string;
  tags?: string[];
  area?: string;
  extra?: Record<string, string[]>;
  archivedOnly?: boolean;
  includeArchived?: boolean;
};

const paramList = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []).map((s) => s.trim()).filter(Boolean);

/** Reads the Customers page filters from its URL search params. */
export function customerFilters(sp: Record<string, string | string[] | undefined>): CustomerFilters & {
  q: string;
  tag: string;
  area: string;
  archivedOnly: boolean;
  includeArchived: boolean;
} {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
  const tags = [...new Set(paramList(sp.tag))];
  const extra: Record<string, string[]> = {};
  for (const [k, rawVal] of Object.entries(sp)) {
    if (!k.startsWith("cf_") || k.length <= 3) continue;
    const vals = paramList(rawVal);
    if (vals.length) extra[k.slice(3)] = vals;
  }
  const archivedOnly = sp.tab === "archived" || sp.archived === "true";
  const includeArchived = sp.includeArchived === "true";
  return {
    q: one(sp.q),
    tag: one(sp.tag),
    ...(tags.length > 1 ? { tags } : {}),
    ...(Object.keys(extra).length ? { extra } : {}),
    area: one(sp.area),
    archivedOnly,
    includeArchived,
  };
}

/**
 * The customers the Customers page lists for these filters; the CSV export uses the same
 * query, so a download always matches what's on screen.
 *  tag / tags: one or more tags, or "__optout" for opted-out customers
 *  area: "region:Madurai city", "loc:Sellur" or "none" (no location noted)
 *  extra: dynamic custom Excel columns (`cf_<key>=val`)
 *  q: part of a name, area, phone number, purchases, or exact tag
 *  tag "product:<catalogue name>": customers who ordered or noted buying that catalogue product
 */
export async function customerWhere(
  scope: ScopeLike,
  { q = "", tag = "", tags, area = "", extra, archivedOnly = false, includeArchived = false }: CustomerFilters,
): Promise<Prisma.CustomerWhereInput> {
  const productFilter = tag.startsWith("product:") ? tag.slice(8).trim() : "";
  const buyers = productFilter && scope.clientId ? await customersWithProducts(scope.clientId, [productFilter]) : [];
  const digits = q.replace(/\D/g, "");
  const cleanTags = tags?.length ? tags : tag && !productFilter && tag !== "__optout" ? [tag] : [];
  const extraClauses: Prisma.CustomerWhereInput[] = [];
  for (const [key, vals] of Object.entries(normalizeExtraFilters(extra))) {
    extraClauses.push({ OR: vals.map((v) => ({ extra: { path: [key], equals: v } })) });
  }
  const and: Prisma.CustomerWhereInput[] = [...extraClauses];
  if (q) {
    and.push({
      OR: [
        { name: { contains: q, mode: "insensitive" } },
        { purchases: { contains: q, mode: "insensitive" } },
        { location: { contains: q, mode: "insensitive" } },
        { phone: { contains: digits || q } },
        { tags: { has: q } },
      ],
    });
  }
  return {
    ...owned(scope),
    ...(archivedOnly
      ? { deletedAt: { not: null } }
      : includeArchived
        ? {}
        : { deletedAt: null }),
    ...(tag === "__optout"
      ? { optedOut: true }
      : productFilter
        ? { id: { in: buyers } }
        : cleanTags.length === 1
          ? { tags: { has: cleanTags[0] } }
          : cleanTags.length > 1
            ? { tags: { hasSome: cleanTags } }
            : {}),
    ...(area === "none" ? { location: null } : area.startsWith("region:") ? { region: area.slice(7) } : area.startsWith("loc:") ? { location: area.slice(4) } : {}),
    ...(and.length ? { AND: and } : {}),
  };
}
