import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requireApiManager } from "@/lib/api-auth";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { exchangeEmbeddedCodeForToken } from "@/lib/whatsapp-embedded";

const ATTEMPT_COOKIE = "thabaal_meta_attempt";

function safeStateEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export async function POST(request: NextRequest) {
  const originCheck = verifySameOrigin(request);
  if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

  const auth = await requireApiManager(true, { evenIfLocked: true });
  if ("response" in auth) return auth.response;
  const scope = auth.scope;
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
  if (!cookieState || !safeStateEqual(cookieState, state)) {
    return NextResponse.json({ ok: false, message: "Session signup attempt missing or mismatched. Please retry connecting." }, { status: 403 });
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
