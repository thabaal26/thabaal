import { Prisma } from "@prisma/client";
import { db } from "./db";
export {
  buildChatArchiveState,
  CHAT_ARCHIVE_LABEL_PRESETS,
  DEFAULT_CHAT_ARCHIVE_LABEL,
  MAX_CHAT_ARCHIVE_LABEL_LEN,
  normalizeChatArchiveLabel,
  normalizeChatArchiveLabelKey,
  type ChatArchiveState,
} from "./chat-archive-shared";

/**
 * Prisma filters derived from the Customer chat-archive columns.
 * Rule:
 * - chatArchivedAt === null  => chat is Active; analytics and campaigns always include it.
 * - chatArchivedAt !== null  => excluded from analytics when chatArchiveExcludeAnalytics = true,
 *                               excluded from campaigns when chatArchiveExcludeCampaigns = true.
 */
export const ACTIVE_CHAT_CUSTOMER_WHERE: Prisma.CustomerWhereInput = {
  chatArchivedAt: null,
};

export const ARCHIVED_CHAT_CUSTOMER_WHERE: Prisma.CustomerWhereInput = {
  chatArchivedAt: { not: null },
};

export const ANALYTICS_ELIGIBLE_CUSTOMER_WHERE: Prisma.CustomerWhereInput = {
  OR: [{ chatArchivedAt: null }, { chatArchiveExcludeAnalytics: false }],
};

export const CAMPAIGN_ELIGIBLE_CUSTOMER_WHERE: Prisma.CustomerWhereInput = {
  OR: [{ chatArchivedAt: null }, { chatArchiveExcludeCampaigns: false }],
};

/** Safely combines an existing CustomerWhereInput with the analytics-eligible archive exclusion. */
export function withAnalyticsEligibleCustomer(where?: Prisma.CustomerWhereInput): Prisma.CustomerWhereInput {
  if (!where || Object.keys(where).length === 0) {
    return ANALYTICS_ELIGIBLE_CUSTOMER_WHERE;
  }
  return { AND: [where, ANALYTICS_ELIGIBLE_CUSTOMER_WHERE] };
}

/** Safely combines an existing CustomerWhereInput with the campaign-eligible archive exclusion. */
export function withCampaignEligibleCustomer(where?: Prisma.CustomerWhereInput): Prisma.CustomerWhereInput {
  if (!where || Object.keys(where).length === 0) {
    return CAMPAIGN_ELIGIBLE_CUSTOMER_WHERE;
  }
  return { AND: [where, CAMPAIGN_ELIGIBLE_CUSTOMER_WHERE] };
}

/**
 * Safely wraps a relational `{ ...where, customer: CustomerWhereInput }` filter (used on Message / Reply / Order)
 * so the `ANALYTICS_ELIGIBLE_CUSTOMER_WHERE` condition never overwrites `customer.OR`.
 */
export function withAnalyticsEligibleRelation<T extends object>(
  where?: T,
): Omit<T, "customer"> & { customer: Prisma.CustomerWhereInput } {
  const base = (where ?? {}) as T & { customer?: Prisma.CustomerWhereInput };
  return {
    ...base,
    customer: withAnalyticsEligibleCustomer(base.customer),
  };
}

export function withCampaignEligibleRelation<T extends object>(
  where?: T,
): Omit<T, "customer"> & { customer: Prisma.CustomerWhereInput } {
  const base = (where ?? {}) as T & { customer?: Prisma.CustomerWhereInput };
  return {
    ...base,
    customer: withCampaignEligibleCustomer(base.customer),
  };
}

function safeSqlAlias(alias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
    throw new Error(`Invalid SQL alias: ${alias}`);
  }
  return alias;
}

/** Raw SQL predicate (unsafe-template string helper) for analytics queries. */
export function analyticsEligibleSqlRaw(alias = "c"): string {
  const a = safeSqlAlias(alias);
  return `(${a}."chatArchivedAt" IS NULL OR ${a}."chatArchiveExcludeAnalytics" = false)`;
}

/** Prisma.sql tagged predicate for analytics queries. */
export function analyticsEligibleSql(alias = "c"): Prisma.Sql {
  return Prisma.raw(analyticsEligibleSqlRaw(alias));
}

/** Raw SQL predicate (unsafe-template string helper) for campaign queries. */
export function campaignEligibleSqlRaw(alias = "c"): string {
  const a = safeSqlAlias(alias);
  return `(${a}."chatArchivedAt" IS NULL OR ${a}."chatArchiveExcludeCampaigns" = false)`;
}

/** Prisma.sql tagged predicate for campaign queries. */
export function campaignEligibleSql(alias = "c"): Prisma.Sql {
  return Prisma.raw(campaignEligibleSqlRaw(alias));
}

export function activeChatSql(alias = "c"): Prisma.Sql {
  const a = safeSqlAlias(alias);
  return Prisma.raw(`${a}."chatArchivedAt" IS NULL`);
}

export function archivedChatSql(alias = "c"): Prisma.Sql {
  const a = safeSqlAlias(alias);
  return Prisma.raw(`${a}."chatArchivedAt" IS NOT NULL`);
}

/** Values written when restoring an archived chat (either manually or via auto-unarchive). */
export const CHAT_UNARCHIVE_RESET_DATA = {
  chatArchivedAt: null,
  chatArchivedBy: null,
  chatArchiveLabel: null,
  chatArchiveKeepArchived: true,
  chatArchiveExcludeAnalytics: true,
  chatArchiveExcludeCampaigns: true,
} as const;

type DbLike = Pick<typeof db, "customer">;

/**
 * Restores an archived chat to Active Chats when genuine message activity occurs and
 * `chatArchiveKeepArchived` was explicitly turned OFF.
 *
 * Rules:
 * - Only runs when `chatArchivedAt IS NOT NULL AND chatArchiveKeepArchived = false`.
 * - Conditional update avoids clobbering concurrent toggles.
 * - Treating auto-unarchive identically to manual Restore resets archive flags cleanly.
 * - Never call this for failed outbound sends, duplicate webhook deliveries, or TEST_PREVIEW tests.
 */
export async function maybeAutoUnarchiveOnActivity(
  customerId: string,
  opts: { clientId?: string; skipAutoUnarchive?: boolean; dbClient?: DbLike } = {},
): Promise<boolean> {
  if (opts.skipAutoUnarchive) return false;
  const client = opts.dbClient ?? db;
  const res = await client.customer.updateMany({
    where: {
      id: customerId,
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
      chatArchivedAt: { not: null },
      chatArchiveKeepArchived: false,
    },
    data: CHAT_UNARCHIVE_RESET_DATA,
  });
  return res.count > 0;
}
