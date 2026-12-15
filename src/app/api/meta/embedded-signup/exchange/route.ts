import { NextResponse, type NextRequest } from "next/server";
import { requireManager } from "@/lib/session";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { exchangeEmbeddedCodeForToken } from "@/lib/whatsapp-embedded";

const ATTEMPT_COOKIE = "thabaal_meta_attempt";

export async function POST(request: NextRequest) {
  const scope = await requireManager(true, { evenIfLocked: true });
  if ("denied" in scope) {
    return NextResponse.json({ ok: false, message: scope.denied }, { status: 403 });
  }
  const targetClientId = scope.clientId;
  if (!targetClientId) {
    return NextResponse.json({ ok: false, message: "No active business workspace selected." }, { status: 400 });
  }

  const body = (await request.json().catch(() => ({}))) as {
    code?: unknown;
    state?: unknown;
    businessId?: unknown;
    wabaId?: unknown;
    phoneNumberId?: unknown;
  };

  const code = typeof body.code === "string" ? body.code.trim() : "";
  const state = typeof body.state === "string" ? body.state.trim() : "";
  const cookieState = request.cookies.get(ATTEMPT_COOKIE)?.value?.trim() || "";

  if (!code || !state) {
    return NextResponse.json({ ok: false, message: "Authorization code and state are required." }, { status: 400 });
  }
  if (cookieState && cookieState !== state) {
    return NextResponse.json({ ok: false, message: "Session signup attempt mismatch. Please retry connecting." }, { status: 403 });
  }

  const result = await exchangeEmbeddedCodeForToken(code, state, {
    expectedClientId: targetClientId,
    businessId: typeof body.businessId === "string" ? body.businessId : null,
    wabaId: typeof body.wabaId === "string" ? body.wabaId : null,
    phoneNumberId: typeof body.phoneNumberId === "string" ? body.phoneNumberId : null,
  });

  const res = NextResponse.json(result, { status: result.ok ? 200 : 400 });
  res.cookies.delete(ATTEMPT_COOKIE);

  if (result.ok) {
    safeRevalidatePath("/dashboard/settings/whatsapp");
    safeRevalidatePath("/dashboard/settings/whatsapp/connect");
    safeRevalidatePath("/dashboard");
  }
  return res;
}
