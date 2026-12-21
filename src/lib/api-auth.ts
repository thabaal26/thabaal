import { NextResponse } from "next/server";
import { getScope, readCurrentSessionUserId, requireManager, requireUser, type Scope } from "./session";

type ApiAuthFail = { response: NextResponse };

/**
 * Authenticates an API Route Handler without throwing Next.js redirects.
 * Returns 401 application/json when no valid session exists.
 */
export async function requireApiUser(): Promise<
  { user: Awaited<ReturnType<typeof requireUser>>; scope: Scope } | ApiAuthFail
> {
  const userId = await readCurrentSessionUserId();
  if (!userId) {
    return { response: NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 }) };
  }
  const [user, scope] = await Promise.all([requireUser(), getScope()]);
  return { user, scope };
}

/**
 * Authenticates & authorizes a manager-level API Route Handler without throwing redirects.
 * Returns 401 application/json if unauthenticated, or 403 application/json if forbidden/plan-locked.
 */
export async function requireApiManager(
  needClient: true,
  opts?: { evenIfLocked?: boolean },
): Promise<{ scope: Scope & { clientId: string } } | ApiAuthFail>;
export async function requireApiManager(
  needClient?: false,
  opts?: { evenIfLocked?: boolean },
): Promise<{ scope: Scope } | ApiAuthFail>;
export async function requireApiManager(
  needClient = false,
  opts: { evenIfLocked?: boolean } = {},
): Promise<{ scope: Scope } | ApiAuthFail> {
  const userId = await readCurrentSessionUserId();
  if (!userId) {
    return { response: NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 }) };
  }
  const s = needClient ? await requireManager(true, opts) : await requireManager(false as never, opts);
  if ("denied" in s) {
    return { response: NextResponse.json({ ok: false, error: s.denied, message: s.denied }, { status: 403 }) };
  }
  return { scope: s };
}
