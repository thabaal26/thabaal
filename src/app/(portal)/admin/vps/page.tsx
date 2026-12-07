import type { Metadata } from "next";
import { collectVpsMetrics } from "@/lib/admin/vps-metrics";
import { getVpsAlertOverview } from "@/lib/admin/vps-alerts";
import { requireAdminPage } from "@/lib/session";
import { VpsMonitorClient } from "./vps-monitor-client";

export const metadata: Metadata = { title: "VPS & Database" };
export const dynamic = "force-dynamic";

export default async function AdminVpsPage() {
  await requireAdminPage();
  const metrics = await collectVpsMetrics({ bypassTableCache: true });
  const overview = await getVpsAlertOverview({ metrics });
  return (
    <VpsMonitorClient
      initialMetrics={metrics}
      initialAlertState={overview.state}
      initialCapacitiesSummary={overview.capacitiesSummary!}
      alertConfig={overview.config}
      recipient={overview.recipient}
      initialStateUnavailableReason={overview.stateUnavailableReason}
    />
  );
}
