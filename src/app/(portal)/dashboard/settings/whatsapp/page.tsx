import { requireUser } from "@/lib/session";
import { getBusinessAssetsAction } from "@/app/(portal)/dashboard/actions/business-assets";
import { getProfilePictureWorkspace } from "@/app/dashboard/actions/profile-picture";
import { getClientWhatsAppConnection } from "@/app/dashboard/actions/whatsapp-connect";
import { BusinessPortfolioCard } from "@/components/settings/business-portfolio-card";
import { ProfilePictureCard } from "@/components/settings/profile-picture-card";
import { PortalPage } from "@/app/dashboard/portal-ui";
import { normalizeNumberName } from "@/lib/number-labels";
import Link from "@/components/intent-link";

export const dynamic = "force-dynamic";

export default async function WhatsAppSettingsPage({
  searchParams,
}: {
  searchParams?: Promise<{ connected?: string }>;
}) {
  const user = await requireUser();
  const params = searchParams ? await searchParams : {};
  const [res, assetsRes, profilePicWorkspace] = await Promise.all([
    getClientWhatsAppConnection(user.clientId ?? undefined),
    getBusinessAssetsAction(user.clientId ?? undefined),
    getProfilePictureWorkspace(user.clientId ?? undefined).catch(() => null),
  ]);
  const data = res.ok && res.data ? res.data : null;
  const businessAssets = assetsRes.ok && assetsRes.data ? assetsRes.data : null;

  return (
    <PortalPage
      title="WhatsApp Integration"
      titleTa="WhatsApp இணைப்பு"
      sub="Manage your Meta Business Portfolio, WhatsApp Business connections, phone numbers, and webhooks."
      subTa="உங்கள் Meta Business மற்றும் WhatsApp எண்கள் அமைப்புகளை நிர்வகிக்கவும்."
      actions={
        <Link href="/dashboard/settings/whatsapp/connect" className="btn btn-primary">
          {data?.connected ? "Reconnect WhatsApp" : "Connect WhatsApp"}
        </Link>
      }
    >
      <div className="space-y-6">
        {params.connected === "1" && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
            Meta Business authorization succeeded and your Business Portfolio &amp; WhatsApp assets have been synced below.
          </div>
        )}

        {/* Meta Business Portfolio & Assets Card (business_management) */}
        {businessAssets && (
          <BusinessPortfolioCard initialData={businessAssets} clientId={user.clientId ?? undefined} />
        )}

        {/* Connection Overview Card */}
        <section className="card space-y-4">
          <div className="flex items-center justify-between border-b pb-4">
            <div>
              <h2 className="text-base font-semibold">Connection Status</h2>
              <p className="text-sm text-muted-foreground">
                Current WhatsApp Cloud API integration status for your business.
              </p>
            </div>
            <div>
              {data?.connected ? (
                <span className="rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-800">
                  ● ACTIVE
                </span>
              ) : (
                <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800">
                  ○ NOT CONNECTED
                </span>
              )}
            </div>
          </div>

          {data?.connected ? (
            <div className="grid gap-4 sm:grid-cols-2 text-sm">
              <div>
                <span className="text-xs text-muted-foreground">Onboarding Method</span>
                <p className="font-medium">{data.onboardingMode === "MANUAL" ? "Manual Meta App" : "Embedded Signup (Facebook Login for Business)"}</p>
              </div>
              <div>
                <span className="text-xs text-muted-foreground">WhatsApp Business Account (WABA ID)</span>
                <p className="font-mono">{data.wabaId || "—"}</p>
              </div>
              <div>
                <span className="text-xs text-muted-foreground">Meta App ID</span>
                <p className="font-mono">{data.appId || "—"}</p>
              </div>
              <div>
                <span className="text-xs text-muted-foreground">Access Token</span>
                <p className="font-mono">{data.maskedToken || "—"}</p>
              </div>
              <div>
                <span className="text-xs text-muted-foreground">Webhook Subscription</span>
                <p className="font-medium text-emerald-600">✓ Active &amp; Verified</p>
              </div>
              <div>
                <span className="text-xs text-muted-foreground">Last Validated</span>
                <p className="text-xs text-muted-foreground">
                  {data.lastValidatedAt ? new Date(data.lastValidatedAt).toLocaleString() : "Recently"}
                </p>
              </div>
            </div>
          ) : (
            <div className="py-6 text-center space-y-3">
              <p className="text-sm text-muted-foreground">
                No active WhatsApp Business integration found for this account.
              </p>
              <Link href="/dashboard/settings/whatsapp/connect" className="btn btn-primary">
                Start WhatsApp Setup Wizard →
              </Link>
            </div>
          )}
        </section>

        {/* Connected Numbers Card */}
        {data?.connected && data.phoneNumbers.length > 0 && (
          <section className="card space-y-4">
            <div>
              <h2 className="text-base font-semibold">Registered Phone Numbers</h2>
              <p className="text-sm text-muted-foreground">
                Phone numbers available for campaigns, automated notifications, and customer chats.
              </p>
            </div>

            <div className="space-y-3">
              {data.phoneNumbers.map((num, index) => {
                const displayLabel = normalizeNumberName(num.label, { index, isDefault: num.isDefault });
                return (
                <div key={num.id} className="flex items-center justify-between rounded border p-3">
                  <div>
                    <div className="font-medium text-sm">
                      {displayLabel} · {num.displayPhone || "Unknown number"} {num.verifiedName ? `(${num.verifiedName})` : ""}
                      {num.isDefault && (
                        <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary font-semibold">
                          Default
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Phone Number ID: {num.phoneNumberId}
                    </div>
                  </div>
                  <span className="rounded bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">
                    Connected
                  </span>
                </div>
                );
              })}
            </div>
          </section>
        )}

        {profilePicWorkspace && <ProfilePictureCard data={profilePicWorkspace} />}
      </div>
    </PortalPage>
  );
}
