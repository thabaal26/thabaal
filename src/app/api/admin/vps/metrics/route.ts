import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { readSessionUserId, requireAdmin, SESSION_COOKIE } from "@/lib/session";
import { collectVpsMetrics } from "@/lib/admin/vps-metrics";
import { getVpsAlertOverview } from "@/lib/admin/vps-alerts";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

export async function GET() {
  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const admin = await requireAdmin();
  if ("denied" in admin) {
    return NextResponse.json({ error: admin.denied }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const metrics = await collectVpsMetrics();
  const overview = await getVpsAlertOverview({ metrics });
  return NextResponse.json(
    {
      metrics,
      recipient: overview.recipient,
      alertConfig: overview.config,
      alertState: overview.state,
      capacitiesSummary: overview.capacitiesSummary,
      stateUnavailableReason: overview.stateUnavailableReason,
    },
    { headers: NO_STORE_HEADERS },
  );
}
