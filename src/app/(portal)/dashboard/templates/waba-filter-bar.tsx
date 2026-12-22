"use client";

import { useRouter } from "next/navigation";
import { Phone, Plus } from "@/components/icons";
import Link from "@/components/intent-link";
import { useLanguage } from "@/lib/i18n/context";

export type WabaFilterOption = {
  businessAccountId: string;
  label: string;
  count: number;
};

/**
 * Highlighted WhatsApp Number / Account dropdown filter for multi-WABA tenants on /dashboard/templates.
 * Navigating preserves active category/search/status/language/format/sort query params.
 */
export function WabaFilterBar({
  accounts,
  allTotal,
  activeWaba,
  preserveParams,
  canCreate,
}: {
  accounts: WabaFilterOption[];
  allTotal: number;
  activeWaba: string;
  preserveParams: Record<string, string | undefined>;
  canCreate: boolean;
}) {
  const router = useRouter();
  const { lang } = useLanguage();
  const ta = lang === "ta";

  const selected = accounts.find((a) => a.businessAccountId === activeWaba) ?? null;

  function hrefFor(waba: string) {
    const entries = Object.entries({
      ...preserveParams,
      waba: waba || undefined,
    }).filter(([, v]) => Boolean(v)) as [string, string][];
    const sp = new URLSearchParams(entries);
    return `/dashboard/templates${sp.size ? `?${sp.toString()}` : ""}`;
  }

  return (
    <div
      data-testid="templates-waba-filter"
      className="mb-4 flex flex-col gap-3 rounded-card border-2 border-brand/45 bg-gradient-to-r from-brand-soft/65 via-panel to-gold-soft/45 p-3.5 shadow-sm sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand text-ink shadow-sm ring-1 ring-brand-deep/15">
          <Phone aria-hidden className="size-5 shrink-0" />
        </div>
        <div className="min-w-0 flex-1">
          <label
            htmlFor="templates-waba-select"
            className="block text-[11px] font-bold uppercase tracking-wider text-brand-deep"
          >
            {ta ? "செயலில் உள்ள WhatsApp எண்" : "WhatsApp Number Filter"}
          </label>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <select
              id="templates-waba-select"
              aria-label={ta ? "WhatsApp எண்ணைத் தேர்ந்தெடுக்கவும்" : "Select WhatsApp number"}
              value={activeWaba}
              onChange={(e) => router.push(hrefFor(e.target.value), { scroll: false })}
              className="field min-w-[14rem] flex-1 border-brand/55 bg-panel py-2 text-sm font-bold text-ink shadow-sm focus:border-brand-deep sm:max-w-md"
            >
              <option value="">
                {ta ? `அனைத்து WhatsApp எண்கள் (${allTotal})` : `All WhatsApp numbers (${allTotal})`}
              </option>
              {accounts.map((a) => (
                <option key={a.businessAccountId} value={a.businessAccountId}>
                  {a.label} ({a.count})
                </option>
              ))}
            </select>
            <span className="inline-flex shrink-0 items-center rounded-full bg-brand-soft px-2.5 py-1 text-xs font-bold text-brand-deep ring-1 ring-brand/25">
              {selected
                ? ta
                  ? `${selected.count} டெம்ப்ளேட்`
                  : `${selected.count} template${selected.count === 1 ? "" : "s"}`
                : ta
                  ? `${accounts.length} எண்கள் · ${allTotal} மொத்தம்`
                  : `${accounts.length} accounts · ${allTotal} total`}
            </span>
          </div>
        </div>
      </div>

      {canCreate && (
        <Link
          className="btn primary sm shrink-0"
          href={activeWaba ? `/dashboard/templates/new?waba=${encodeURIComponent(activeWaba)}` : "/dashboard/templates/new"}
        >
          <Plus aria-hidden className="ic shrink-0" style={{ width: 15, height: 15 }} />
          {selected
            ? ta
              ? "இந்த எண்ணிற்கு புதிய டெம்ப்ளேட்"
              : "New for this number"
            : ta
              ? "புதிய டெம்ப்ளேட்"
              : "New template"}
        </Link>
      )}
    </div>
  );
}
