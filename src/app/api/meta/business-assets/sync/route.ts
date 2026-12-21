import { NextResponse } from "next/server";
import { requireApiManager } from "@/lib/api-auth";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { readClientBusinessAssets, syncMetaBusinessAssets } from "@/lib/meta-business-assets";

export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request);
  if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

  const auth = await requireApiManager(true, { evenIfLocked: true });
  if ("response" in auth) return auth.response;
  const scope = auth.scope;
  const body = (await request.json().catch(() => ({}))) as { clientId?: string; businessId?: string };
  const targetClientId = scope.isAdmin && body.clientId ? body.clientId.trim() : scope.clientId;
  if (!targetClientId) {
    return NextResponse.json({ ok: false, message: "No active business workspace selected." }, { status: 400 });
  }

  const synced = await syncMetaBusinessAssets({
    clientId: targetClientId,
    businessId: typeof body.businessId === "string" ? body.businessId : null,
    persist: true,
  });

  if (!synced.ok) {
    return NextResponse.json({ ok: false, message: synced.message }, { status: 400 });
  }

  safeRevalidatePath("/dashboard/settings/whatsapp");
  const updated = await readClientBusinessAssets(targetClientId);
  return NextResponse.json({ ok: true, data: updated });
}
