import { NextRequest, NextResponse } from "next/server";
import { APP_ORIGIN, APP_HOST } from "./app-host";

const SESSION_COOKIE = "wp_session";

function getTrustedOrigins(): Set<string> {
  const origins = new Set<string>([APP_ORIGIN.toLowerCase()]);
  const extraOrigins = process.env.ALLOWED_APP_ORIGINS ?? "";
  for (const part of extraOrigins.split(",")) {
    const clean = part.trim().toLowerCase().replace(/\/+$/, "");
    if (clean) origins.add(clean);
  }
  return origins;
}

function getTrustedHosts(): Set<string> {
  const hosts = new Set<string>([APP_HOST.toLowerCase()]);
  const extra = process.env.ALLOWED_APP_HOSTS ?? "";
  for (const part of extra.split(",")) {
    const clean = part.trim().toLowerCase().replace(/:\d+$/, "");
    if (clean) hosts.add(clean);
  }
  return hosts;
}

function isTrustedOriginUrl(u: URL): boolean {
  const exactOrigin = u.origin.toLowerCase();
  if (getTrustedOrigins().has(exactOrigin)) return true;
  const host = u.hostname.toLowerCase();
  if (process.env.NODE_ENV !== "production" && (host === "localhost" || host === "127.0.0.1")) {
    return u.protocol === "http:" || u.protocol === "https:";
  }
  if (u.protocol !== "https:") return false;
  return getTrustedHosts().has(host);
}

/**
 * Validates that a browser state-changing request (POST, PUT, PATCH, DELETE)
 * originates from the trusted application allowlist itself.
 *
 * Security invariant: client-supplied Host / X-Forwarded-Host headers NEVER expand trust.
 */
export function verifySameOrigin(req: NextRequest | Request): { ok: boolean; reason?: string } {
  const headers = req.headers;

  // 1. Sec-Fetch-Site: if a modern browser marks the request explicitly cross-site, reject.
  const secFetchSite = headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site request blocked by Sec-Fetch-Site" };
  }

  // 2. Origin header check (standard browser behavior for POST/PUT/DELETE)
  const origin = headers.get("origin");
  if (origin) {
    if (origin === "null" || origin.trim() === "") {
      return { ok: false, reason: "Origin header is null or opaque" };
    }
    try {
      const u = new URL(origin);
      if (isTrustedOriginUrl(u) || origin === APP_ORIGIN) {
        return { ok: true };
      }
      return { ok: false, reason: `Origin ${origin} does not match trusted origin allowlist` };
    } catch {
      return { ok: false, reason: "Invalid Origin header format" };
    }
  }

  // 3. Referer fallback (if Origin is omitted by older browser or proxy)
  const referer = headers.get("referer");
  if (referer) {
    try {
      const u = new URL(referer);
      if (isTrustedOriginUrl(u)) {
        return { ok: true };
      }
      return { ok: false, reason: `Referer ${referer} does not match trusted origin allowlist` };
    } catch {
      return { ok: false, reason: "Invalid Referer header format" };
    }
  }

  // 4. If neither Origin nor Referer is present:
  // If the request carries user session cookies, reject because browser fetch() with credentials
  // always attaches Origin in modern browsers. Missing both suggests stripped/spoofed CSRF vector.
  const cookieHeader = headers.get("cookie") || "";
  if (cookieHeader.includes(SESSION_COOKIE)) {
    return { ok: false, reason: "Cookie-authenticated mutation requires Origin or Referer header" };
  }

  // For non-browser automated machine requests without session cookies (e.g. webhooks with signatures), allow.
  return { ok: true };
}

/**
 * Standard HTTP 403 response for cross-site mutation rejection.
 */
export function rejectCrossSite(reason?: string) {
  return NextResponse.json(
    { ok: false, error: "CSRF_ORIGIN_VERIFICATION_FAILED", message: reason || "Cross-site mutation rejected" },
    { status: 403 }
  );
}
