import { NextResponse } from "next/server";
import { requireApiManager } from "@/lib/api-auth";
import { verifySameOrigin, rejectCrossSite } from "@/lib/csrf";
import { buildMetaOAuthRedirectUrl, createEmbeddedOAuthState, getPlatformMetaConfig } from "@/lib/whatsapp-embedded";

const ATTEMPT_COOKIE = "thabaal_meta_attempt";

export async function POST(request: Request) {
  const originCheck = verifySameOrigin(request);
  if (!originCheck.ok) return rejectCrossSite(originCheck.reason);

  const auth = await requireApiManager(true, { evenIfLocked: true });
  if ("response" in auth) return auth.response;
  const scope = auth.scope;
  const targetClientId = scope.clientId;
  if (!targetClientId) {
    return NextResponse.json({ ok: false, message: "No active business workspace selected." }, { status: 400 });
  }

  const config = getPlatformMetaConfig();
  if (!config.enabled) {
    return NextResponse.json(
      { ok: false, message: "Meta Embedded Signup is disabled on this environment." },
      { status: 403 },
    );
  }
  if (!config.appId || !config.configId) {
    return NextResponse.json(
      { ok: false, message: "Platform Meta App configuration is incomplete." },
      { status: 500 },
    );
  }

  const state = createEmbeddedOAuthState(targetClientId);
  const origin = new URL(request.url).origin;
  const publicOrigin = origin.includes("127.0.0.1") || origin.includes("localhost") ? "https://www.thabaal.in" : origin;
  const oauthFallbackUrl = buildMetaOAuthRedirectUrl(state, publicOrigin);

  const res = NextResponse.json({
    ok: true,
    appId: config.appId,
    configId: config.configId,
    graphVersion: config.graphVersion,
    state,
    oauthFallbackUrl,
  });

  res.cookies.set(ATTEMPT_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 15 * 60,
  });

  return res;
}
