import { NextResponse, type NextRequest } from "next/server";
import { requireManager } from "@/lib/session";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { exchangeEmbeddedCodeForToken } from "@/lib/whatsapp-embedded";

const ATTEMPT_COOKIE = "thabaal_meta_attempt";

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const baseOrigin = url.origin.includes("127.0.0.1") || url.origin.includes("localhost") ? "https://www.thabaal.in" : url.origin;

  const metaError = url.searchParams.get("error_message") || url.searchParams.get("error_description") || url.searchParams.get("error");
  if (metaError) {
    const failUrl = new URL("/dashboard/settings/whatsapp/connect", baseOrigin);
    failUrl.searchParams.set("meta_error", metaError.slice(0, 180));
    const res = NextResponse.redirect(failUrl);
    res.cookies.delete(ATTEMPT_COOKIE);
    return res;
  }

  const scope = await requireManager(true, { evenIfLocked: true });
  if ("denied" in scope || !scope.clientId) {
    return NextResponse.redirect(new URL("/login", baseOrigin));
  }

  const code = url.searchParams.get("code")?.trim() || "";
  const state = url.searchParams.get("state")?.trim() || "";
  const cookieState = request.cookies.get(ATTEMPT_COOKIE)?.value?.trim() || "";

  if (!code || !state || (cookieState && cookieState !== state)) {
    const failUrl = new URL("/dashboard/settings/whatsapp/connect", baseOrigin);
    failUrl.searchParams.set("meta_error", "Invalid or incomplete Meta authorization callback. Please try again.");
    const res = NextResponse.redirect(failUrl);
    res.cookies.delete(ATTEMPT_COOKIE);
    return res;
  }

  const result = await exchangeEmbeddedCodeForToken(code, state, {
    expectedClientId: scope.clientId,
    redirectUri: `${baseOrigin}/auth/whatsapp/callback`,
  });

  if (result.ok) {
    safeRevalidatePath("/dashboard/settings/whatsapp");
    safeRevalidatePath("/dashboard/settings/whatsapp/connect");
    safeRevalidatePath("/dashboard");
    const okUrl = new URL("/dashboard/settings/whatsapp", baseOrigin);
    okUrl.searchParams.set("connected", "1");
    const res = NextResponse.redirect(okUrl);
    res.cookies.delete(ATTEMPT_COOKIE);
    return res;
  }

  const errUrl = new URL("/dashboard/settings/whatsapp/connect", baseOrigin);
  errUrl.searchParams.set("meta_error", (result.message || "Failed to connect Meta Business account.").slice(0, 180));
  const res = NextResponse.redirect(errUrl);
  res.cookies.delete(ATTEMPT_COOKIE);
  return res;
}
