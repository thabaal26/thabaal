import { requireUser } from "@/lib/session";
import { getPlatformMetaConfig } from "@/lib/whatsapp-embedded";
import { ManualSetupWizard } from "../manual-setup-wizard";
import { EmbeddedSignupCard } from "../embedded-signup-card";
import { PortalPage } from "@/app/dashboard/portal-ui";
import Link from "@/components/intent-link";

export const dynamic = "force-dynamic";

export default async function ConnectWhatsAppPage({
  searchParams,
}: {
  searchParams?: Promise<{ meta_error?: string }>;
}) {
  const user = await requireUser();
  const metaConfig = getPlatformMetaConfig();
  const params = searchParams ? await searchParams : {};

  return (
    <PortalPage
      title="Connect WhatsApp Business"
      titleTa="WhatsApp இணைக்கவும்"
      sub="Choose your onboarding method to link your Meta Business Portfolio and WhatsApp Business Account."
      subTa="உங்கள் Meta Business மற்றும் WhatsApp வணிக கணக்கை இணைப்பதற்கான முறையை தேர்வு செய்யவும்."
      actions={
        <Link href="/dashboard/settings/whatsapp" className="btn">
          ← Back to Settings
        </Link>
      }
    >
      <div className="grid gap-6 lg:grid-cols-2 items-start">
        {/* Mode 1: Meta Embedded Signup (Facebook Login for Business v4) */}
        <div className="space-y-4">
          <div className="flex items-center space-x-2">
            <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-semibold text-blue-800">
              Official Meta Onboarding
            </span>
            <h2 className="text-lg font-bold">Meta Embedded Signup</h2>
          </div>
          <p className="text-sm text-muted-foreground">
            One-click Facebook Login for Business onboarding: authorize <code>business_management</code> and link your Business Portfolio, WABA, catalogs, and phone number.
          </p>
          <EmbeddedSignupCard
            enabled={metaConfig.enabled}
            appId={metaConfig.appId}
            configId={metaConfig.configId}
            graphVersion={metaConfig.graphVersion}
            initialError={params.meta_error ?? null}
          />
        </div>

        {/* Mode 2: Manual Setup */}
        <div className="space-y-4">
          <div className="flex items-center space-x-2">
            <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
              Guided Setup
            </span>
            <h2 className="text-lg font-bold">Manual Meta App Integration</h2>
          </div>
          <p className="text-sm text-muted-foreground">
            Connect an existing Meta Developer App, WhatsApp Business Account, and registered phone numbers with guided verification.
          </p>
          <ManualSetupWizard clientId={user.clientId ?? undefined} />
        </div>
      </div>
    </PortalPage>
  );
}
