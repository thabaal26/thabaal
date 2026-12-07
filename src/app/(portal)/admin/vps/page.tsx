import type { Metadata } from "next";
import { collectVpsMetrics } from "@/lib/admin/vps-metrics";
import { getVpsAlertOverview } from "@/lib/admin/vps-alerts";
import { requireAdminPage } from "@/lib/session";
import { VpsMonitorClient } from "./vps-monitor-client";

export const metadata: Metadata = { title: "VPS & Database" };
export const dynamic = "force-dynamic";

export default async function AdminVpsPage() {
  await requireAdminPage();
  const [metrics, overview] = await Promise.all([collectVpsMetrics(), getVpsAlertOverview()]);
  return (
    <VpsMonitorClient
      initialMetrics={metrics}
      initialAlertState={overview.state}
      alertConfig={overview.config}
      recipient={overview.recipient}
      initialStateUnavailableReason={overview.stateUnavailableReason}
    />
  );
}
