import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { rejectCrossSite, verifySameOrigin } from "@/lib/csrf";
import { readSessionUserId, requireAdmin, SESSION_COOKIE } from "@/lib/session";
import { sendTestVpsAlertEmail } from "@/lib/admin/vps-alerts";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store, max-age=0" };

export async function POST(req: Request) {
  const csrf = verifySameOrigin(req);
  if (!csrf.ok) return rejectCrossSite(csrf.reason);

  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const admin = await requireAdmin();
  if ("denied" in admin) {
    return NextResponse.json({ error: admin.denied }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const result = await sendTestVpsAlertEmail();
  const headers: Record<string, string> = { ...NO_STORE_HEADERS };
  if (!result.ok && result.retryAfterSeconds) {
    headers["Retry-After"] = String(result.retryAfterSeconds);
  }
  return NextResponse.json(result, { status: result.status, headers });
}
