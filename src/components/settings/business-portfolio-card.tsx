"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { AlertCircle, CheckCircle2, RefreshCw } from "@/components/icons";
import { toastResult } from "@/components/toast";
import {
  selectBusinessWabaAction,
  syncBusinessAssetsAction,
} from "@/app/(portal)/dashboard/actions/business-assets";
import type { ClientBusinessAssetsView } from "@/lib/meta-business-assets";

interface Props {
  initialData: ClientBusinessAssetsView;
  clientId?: string;
}

export function BusinessPortfolioCard({ initialData, clientId }: Props) {
  const router = useRouter();
  const [data, setData] = useState<ClientBusinessAssetsView>(initialData);
  const [isPending, startTransition] = useTransition();
  const [selectingWabaId, setSelectingWabaId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const perms = data.permissions;
  const assets = data.assets;
  const allWabas = [...(assets?.ownedWabas ?? []), ...(assets?.clientWabas ?? [])];

  const handleSyncAssets = () => {
    setError(null);
    startTransition(async () => {
      const res = await syncBusinessAssetsAction(clientId, assets?.businessId ?? null);
      if (!res.ok || !res.data) {
        const msg = res.message || "Could not refresh Meta Business Portfolio assets.";
        setError(msg);
        toastResult({ ok: false, message: msg });
        return;
      }
      setData(res.data);
      toastResult({ ok: true, message: res.message || "Business assets synced." });
      router.refresh();
    });
  };

  const handleLinkWaba = (wabaId: string) => {
    setError(null);
    setSelectingWabaId(wabaId);
    startTransition(async () => {
      const res = await selectBusinessWabaAction(wabaId, clientId);
      setSelectingWabaId(null);
      if (!res.ok || !res.data) {
        const msg = res.message || "Could not switch or link WABA.";
        setError(msg);
        toastResult({ ok: false, message: msg });
        return;
      }
      setData(res.data);
      toastResult({ ok: true, message: res.message || `Connected WABA ${wabaId}.` });
      router.refresh();
    });
  };

  return (
    <section className="card space-y-5" aria-labelledby="meta-portfolio-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="meta-portfolio-heading" className="text-base font-semibold">
              Meta Business Portfolio &amp; Assets
            </h2>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                perms?.hasBusinessManagement
                  ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                  : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
              }`}
              title="Reflects whether the currently authorized token for this workspace includes Meta's business_management permission."
            >
              {perms?.hasBusinessManagement ? "business_management Authorized" : "Authorization Pending"}
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Powered by Meta&apos;s Business Manager API (<code>business_management</code>). Connect via Facebook Login for Business to inspect your verified Business Portfolio, owned/shared WhatsApp Business Accounts, and product catalogs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleSyncAssets}
            disabled={isPending}
            title="Fetches live Business Portfolio details, verification status, owned WABAs, client-shared WABAs, and owned catalogs via business_management."
            className="btn text-xs flex items-center gap-1.5"
          >
            <RefreshCw className={`size-3.5 ${isPending && !selectingWabaId ? "animate-spin" : ""}`} />
            {isPending && !selectingWabaId ? "Syncing Assets..." : "Sync Business Assets"}
          </button>
          <Link
            href="/dashboard/settings/whatsapp/connect"
            title="Launch Facebook Login for Business (Embedded Signup) to authorize or reconnect a Meta Business Portfolio."
            className="btn btn-primary text-xs"
          >
            {perms?.customerAuthorized ? "Reconnect Meta Business" : "Connect Meta Business"}
          </Link>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Authorization & Asset Access Summary */}
      <div className="grid gap-3 sm:grid-cols-3 text-xs">
        <div className="rounded-lg border border-line bg-canvas/50 p-3">
          <div className="text-muted-foreground">Customer Authorization</div>
          <div className="mt-1 font-semibold flex items-center gap-1.5">
            {perms?.customerAuthorized ? (
              <>
                <CheckCircle2 className="size-3.5 text-emerald-600" />
                <span>Verified ({perms.tokenType || "Token"})</span>
              </>
            ) : (
              <span>Not yet authorized via Meta Login</span>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-line bg-canvas/50 p-3">
          <div className="text-muted-foreground">Business Management Scope</div>
          <div className="mt-1 font-semibold">
            {perms?.hasBusinessManagement ? "Granted (business_management)" : "Not yet granted"}
          </div>
        </div>

        <div className="rounded-lg border border-line bg-canvas/50 p-3">
          <div className="text-muted-foreground">Last Asset Sync</div>
          <div className="mt-1 font-semibold">
            {assets?.syncedAt ? new Date(assets.syncedAt).toLocaleString() : "Not synced yet"}
          </div>
        </div>
      </div>

      {assets ? (
        <div className="space-y-5">
          {/* Level 1: Meta Business Portfolio (business_management) */}
          <div className="rounded-xl border border-line p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Business Portfolio (business_management)
                </div>
                <div className="mt-1 text-base font-semibold">
                  {assets.businessName || "Authorized Meta Business"}
                </div>
                <div className="font-mono text-xs text-muted-foreground">
                  Business ID: {assets.businessId || "Not disclosed"}
                </div>
              </div>
              {assets.verificationStatus && (
                <span
                  className={`rounded-full px-2.5 py-1 text-xs font-semibold uppercase ${
                    assets.verificationStatus.toLowerCase() === "verified"
                      ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                      : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                  }`}
                >
                  Meta Verification: {assets.verificationStatus}
                </span>
              )}
            </div>

            {/* Owned & Shared WABAs under Business Portfolio */}
            <div className="space-y-2 pt-2">
              <div className="text-xs font-semibold text-ink">
                WhatsApp Business Accounts under Portfolio ({allWabas.length})
              </div>
              {allWabas.length > 0 ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {allWabas.map((waba) => {
                    const isActive = data.wabaId === waba.id;
                    return (
                      <div
                        key={waba.id}
                        className={`flex items-center justify-between gap-2 rounded-lg border p-3 text-xs ${
                          isActive ? "border-emerald-500/60 bg-emerald-50/40 dark:bg-emerald-950/20" : "border-line"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-semibold truncate">{waba.name}</div>
                          <div className="font-mono text-muted-foreground">WABA: {waba.id}</div>
                          <div className="mt-0.5 text-muted-foreground">
                            {waba.ownership === "OWNED" ? "Owned by Portfolio" : "Client-Shared WABA"}
                            {waba.currency ? ` · ${waba.currency}` : ""}
                            {waba.accountReviewStatus ? ` · ${waba.accountReviewStatus}` : ""}
                          </div>
                        </div>
                        {isActive ? (
                          <span className="shrink-0 rounded bg-emerald-100 px-2 py-1 font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
                            Active WABA
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() => handleLinkWaba(waba.id)}
                            title="Link this WhatsApp Business Account from your Business Portfolio, subscribe webhooks, and sync its registered numbers."
                            className="btn btn-primary shrink-0 px-2.5 py-1 text-xs"
                          >
                            {selectingWabaId === waba.id ? "Linking..." : "Select & Sync"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No WhatsApp Business Accounts returned under this Business Portfolio yet.
                </p>
              )}
            </div>

            {/* Owned Product Catalogs under Business Portfolio */}
            <div className="space-y-2 border-t border-line/60 pt-3">
              <div className="text-xs font-semibold text-ink">
                Owned Business Catalogs ({assets.ownedCatalogs.length})
              </div>
              {assets.ownedCatalogs.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {assets.ownedCatalogs.map((cat) => (
                    <div key={cat.id} className="rounded-lg border border-line bg-canvas px-3 py-1.5 text-xs">
                      <span className="font-medium">{cat.name}</span>{" "}
                      <span className="font-mono text-muted-foreground">({cat.id})</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  No product catalogs owned directly by this Business Portfolio.
                </p>
              )}
            </div>
          </div>

          {assets.partialErrors && assets.partialErrors.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
              <div className="font-semibold">Notes from latest sync:</div>
              <ul className="mt-1 list-disc pl-4 space-y-0.5">
                {assets.partialErrors.map((errMsg, idx) => (
                  <li key={idx}>{errMsg}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-line p-5 text-center space-y-2">
          <p className="text-sm font-medium">No Business Portfolio assets synced yet</p>
          <p className="text-xs text-muted-foreground max-w-xl mx-auto">
            Click <strong>Connect Meta Business</strong> to log in with Facebook, authorize <code>business_management</code>, select your Meta Business Portfolio &amp; WhatsApp account, and inspect your verified portfolio assets here.
          </p>
        </div>
      )}
    </section>
  );
}
