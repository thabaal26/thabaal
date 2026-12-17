export const DEFAULT_CHAT_ARCHIVE_LABEL = "Archived chat";
export const MAX_CHAT_ARCHIVE_LABEL_LEN = 48;
export const CHAT_ARCHIVE_LABEL_PRESETS = [
  "Archived chat",
  "Test chat",
  "Internal",
  "Resolved",
] as const;

export type ChatArchiveState = {
  archivedAt: Date;
  archivedBy: string | null;
  label: string;
  keepArchived: boolean;
  excludeFromAnalytics: boolean;
  excludeFromCampaigns: boolean;
};

/**
 * Normalizes a merchant-supplied chat archive label/tag.
 * Trims surrounding whitespace, collapses runs of whitespace, and falls back to DEFAULT_CHAT_ARCHIVE_LABEL.
 */
export function normalizeChatArchiveLabel(raw?: string | null): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_CHAT_ARCHIVE_LABEL_LEN);
  return cleaned || DEFAULT_CHAT_ARCHIVE_LABEL;
}

/**
 * Normalizes a label key for case-insensitive matching inside tag chips.
 */
export function normalizeChatArchiveLabelKey(raw?: string | null): string {
  return normalizeChatArchiveLabel(raw).toLowerCase();
}

export function buildChatArchiveState(row: {
  chatArchivedAt: Date | null;
  chatArchivedBy?: string | null;
  chatArchiveLabel?: string | null;
  chatArchiveKeepArchived?: boolean | null;
  chatArchiveExcludeAnalytics?: boolean | null;
  chatArchiveExcludeCampaigns?: boolean | null;
}): ChatArchiveState | null {
  if (!row.chatArchivedAt) return null;
  return {
    archivedAt: row.chatArchivedAt,
    archivedBy: row.chatArchivedBy ?? null,
    label: normalizeChatArchiveLabel(row.chatArchiveLabel),
    keepArchived: row.chatArchiveKeepArchived ?? true,
    excludeFromAnalytics: row.chatArchiveExcludeAnalytics ?? true,
    excludeFromCampaigns: row.chatArchiveExcludeCampaigns ?? true,
  };
}
