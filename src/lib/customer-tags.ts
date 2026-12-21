/** Client-safe helpers for distinguishing user/Excel customer tags from internal ledger/product tags. */

export function isInternalCustomerTag(tag: string): boolean {
  const t = tag.trim().toLowerCase();
  if (!t) return true;
  return t.startsWith("product:") || t.startsWith("loyalty-adj:") || t.startsWith("loyalty-bonus:");
}

export function displayCustomerTags(tags: readonly string[] | null | undefined): string[] {
  if (!tags?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim();
    if (!t || isInternalCustomerTag(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function normalizeExtraFilters(raw: Record<string, readonly string[] | undefined> | null | undefined): Record<string, string[]> {
  if (!raw) return {};
  const out: Record<string, string[]> = {};
  for (const [k, vals] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || !vals?.length) continue;
    const clean = [...new Set(vals.map((v) => v.trim()).filter(Boolean))];
    if (clean.length) out[key] = clean;
  }
  return out;
}

export function matchesExtraFilters(
  rowExtra: Record<string, string> | null | undefined,
  filters: Record<string, readonly string[] | undefined> | null | undefined,
): boolean {
  if (!filters) return true;
  for (const [key, allowed] of Object.entries(filters)) {
    if (!allowed?.length) continue;
    const val = (rowExtra?.[key] ?? "").trim();
    if (!val || !allowed.includes(val)) return false;
  }
  return true;
}
