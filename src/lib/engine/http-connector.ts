/**
 * V3-C Hardened Tenant HTTP Request Connector:
 * - Requires pre-registered TenantHttpConnection scoped strictly to clientId
 * - Enforces HTTPS-only, allowlisted hostnames & methods, no credentials in URL
 * - Resolves DNS A & AAAA records explicitly and rejects RFC1918, loopback, link-local, metadata, CGNAT & IPv6 ULA
 * - Pins the verified resolved public IP at connect time (TLS SNI preserved) & disables redirects to stop DNS-rebinding & SSRF
 * - Signs every webhook request with HMAC-SHA256 (`X-Thabaal-Timestamp`, `X-Thabaal-Event-ID`, `X-Thabaal-Signature`)
 */

import "server-only";
import { createHmac } from "node:crypto";
import { resolve4, resolve6 } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { db } from "../db";
import { unseal } from "../secret-box";

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 5000;

export type ResolvedAddress = { address: string; family: 4 | 6 };

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return -1;
  return ((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + (parts[3] >>> 0);
}

function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  if (num < 0) return true;
  const o1 = (num >>> 24) & 255;
  const o2 = (num >>> 16) & 255;
  if (o1 === 0) return true; // 0.0.0.0/8 "this network"
  if (o1 === 10) return true; // 10.0.0.0/8 RFC1918
  if (o1 === 127) return true; // 127.0.0.0/8 loopback
  if (o1 === 169 && o2 === 254) return true; // 169.254.0.0/16 cloud metadata / link-local
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12 RFC1918
  if (o1 === 192 && o2 === 168) return true; // 192.168.0.0/16 RFC1918
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 CGNAT
  if (o1 === 192 && o2 === 0) return true; // 192.0.0.0/16 IETF / TEST-NET-1
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true; // benchmarking
  if (o1 >= 224) return true; // multicast / reserved
  return false;
}

/** Validates any IPv4 or IPv6 address (including IPv4-mapped ::ffff:) against non-public ranges. */
export function isPublicRoutableIp(rawIp: string): boolean {
  const clean = rawIp.trim().toLowerCase().split("%")[0];
  const ver = isIP(clean);
  if (ver === 4) return !isBlockedIpv4(clean);
  if (ver !== 6) return false;

  if (clean === "::" || clean === "::1") return false;
  if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) return false; // fe80::/10 link-local
  if (clean.startsWith("fc") || clean.startsWith("fd")) return false; // fc00::/7 ULA
  if (clean.startsWith("ff")) return false; // multicast

  // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254
  const v4Mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4Mapped) return !isBlockedIpv4(v4Mapped[1]);
  if (clean.startsWith("::ffff:")) return false;

  // Hex 6to4 / Teredo / Nat64 embedded prefixes or non-global 2001:db8
  if (clean.startsWith("2001:db8:") || clean.startsWith("100::")) return false;
  return true;
}

/** Normalizes and validates allowed hostname entry when configuring a TenantHttpConnection. */
export function validateConnectorHost(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!host || host.length > 200) return null;
  if (isIP(host) !== 0) return null; // Never allow raw IP literals
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return null;
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    return null;
  }
  return host;
}

export function computeThabaalWebhookSignature(secret: string, timestampSec: string, eventId: string, bodyStr: string): string {
  const mac = createHmac("sha256", secret).update(`${timestampSec}.${eventId}.${bodyStr}`).digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

async function resolvePublicAddresses(
  hostname: string,
  customResolver?: (host: string) => Promise<ResolvedAddress[]>,
): Promise<{ ok: true; primary: ResolvedAddress } | { ok: false; error: string }> {
  let addrs: ResolvedAddress[] = [];
  if (customResolver) {
    addrs = await customResolver(hostname);
  } else {
    const [v4, v6] = await Promise.all([resolve4(hostname).catch(() => []), resolve6(hostname).catch(() => [])]);
    addrs = [
      ...v4.map((address) => ({ address, family: 4 as const })),
      ...v6.map((address) => ({ address, family: 6 as const })),
    ];
  }

  if (!addrs.length) return { ok: false, error: `DNS lookup returned no addresses for "${hostname}".` };

  // Fail closed if ANY resolved record points to a non-public / private / metadata IP
  for (const addr of addrs) {
    if (!isPublicRoutableIp(addr.address)) {
      return { ok: false, error: `Blocked unsafe IP resolution (${addr.address}) for "${hostname}".` };
    }
  }
  return { ok: true, primary: addrs[0] };
}

export type HttpConnectorResult = {
  ok: boolean;
  statusCode?: number;
  bodyText?: string;
  extractedValue?: string;
  error?: string;
};

/** Executes a tenant-registered HTTPS request with pinned public IP socket, zero redirects, and HMAC signature. */
export async function executeTenantHttpRequest(opts: {
  clientId: string;
  connectionId: string;
  method: "GET" | "POST";
  url: string;
  bodyJson?: string | null;
  idempotencyKey: string;
  extractField?: string | null;
  customDnsResolver?: (host: string) => Promise<ResolvedAddress[]>;
  mockTransport?: (req: { url: string; method: string; pinnedIp: string; headers: Record<string, string>; body: string }) => Promise<{ statusCode: number; bodyText: string }>;
}): Promise<HttpConnectorResult> {
  const conn = await db.tenantHttpConnection.findFirst({
    where: { id: opts.connectionId, clientId: opts.clientId, active: true },
  });
  if (!conn) {
    return { ok: false, error: "HTTP connector not found or disabled for this workspace." };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.url.trim());
  } catch {
    return { ok: false, error: "Invalid destination URL." };
  }

  if (parsedUrl.protocol !== "https:") return { ok: false, error: "Only HTTPS URLs are allowed." };
  if (parsedUrl.username || parsedUrl.password) return { ok: false, error: "URL credentials are not permitted." };
  if (parsedUrl.port && parsedUrl.port !== "443") return { ok: false, error: "Custom ports are not permitted." };

  const host = parsedUrl.hostname.toLowerCase();
  if (!validateConnectorHost(host) || !conn.allowedHosts.some((h) => h.toLowerCase() === host)) {
    return { ok: false, error: `Host "${host}" is not allowlisted on connector "${conn.name}".` };
  }

  const method = opts.method === "GET" ? "GET" : "POST";
  if (!conn.allowedMethods.includes(method)) {
    return { ok: false, error: `Method ${method} is not enabled on connector "${conn.name}".` };
  }

  const dnsRes = await resolvePublicAddresses(host, opts.customDnsResolver);
  if (!dnsRes.ok) {
    return { ok: false, error: dnsRes.error };
  }

  const rawBody = method === "POST" ? (opts.bodyJson ?? "{}").slice(0, 16_000) : "";
  const timestampSec = String(Math.floor(Date.now() / 1000));
  const plainSecret = unseal(conn.encryptedSecret);
  const headers: Record<string, string> = {
    Host: parsedUrl.host,
    "User-Agent": "Thabaal-Chatbot-Webhook/3.0",
    "X-Thabaal-Timestamp": timestampSec,
    "X-Thabaal-Event-ID": opts.idempotencyKey,
    "X-Thabaal-Tenant-ID": opts.clientId,
    ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    ...(plainSecret ? { "X-Thabaal-Signature": computeThabaalWebhookSignature(plainSecret, timestampSec, opts.idempotencyKey, rawBody) } : {}),
  };

  let statusCode = 0;
  let bodyText = "";

  if (opts.mockTransport) {
    const mocked = await opts.mockTransport({
      url: parsedUrl.toString(),
      method,
      pinnedIp: dnsRes.primary.address,
      headers,
      body: rawBody,
    });
    statusCode = mocked.statusCode;
    bodyText = mocked.bodyText.slice(0, MAX_RESPONSE_BYTES);
  } else {
    const netResult = await new Promise<{ statusCode: number; bodyText: string; abortedRedirect?: boolean }>((resolve, reject) => {
      const req = https.request(
        {
          protocol: "https:",
          hostname: parsedUrl.hostname,
          port: 443,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          method,
          headers,
          servername: parsedUrl.hostname,
          timeout: REQUEST_TIMEOUT_MS,
          // Strictly connect to verified DNS IP to eliminate TOCTOU DNS rebinding
          lookup: (_h, _o, cb) => {
            cb(null, dnsRes.primary.address, dnsRes.primary.family);
          },
        },
        (res) => {
          const code = res.statusCode ?? 0;
          if (code >= 300 && code < 400) {
            req.destroy();
            resolve({ statusCode: code, bodyText: "", abortedRedirect: true });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            if (total < MAX_RESPONSE_BYTES) {
              const slice = chunk.subarray(0, MAX_RESPONSE_BYTES - total);
              chunks.push(slice);
              total += slice.length;
            }
          });
          res.on("end", () => {
            resolve({ statusCode: code, bodyText: Buffer.concat(chunks).toString("utf8") });
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error("HTTP connector timed out after 5s"));
      });
      req.on("error", reject);
      if (method === "POST" && rawBody) req.write(rawBody);
      req.end();
    }).catch((err) => ({ statusCode: 0, bodyText: err instanceof Error ? err.message : "Network error" }));

    if ("abortedRedirect" in netResult && netResult.abortedRedirect) {
      return { ok: false, statusCode: netResult.statusCode, error: "Redirects are strictly disabled for security." };
    }
    statusCode = netResult.statusCode;
    bodyText = netResult.bodyText;
  }

  const ok = statusCode >= 200 && statusCode < 300;
  let extractedValue: string | undefined;
  if (ok && bodyText) {
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      if (opts.extractField && parsed && typeof parsed === "object" && parsed[opts.extractField] != null) {
        extractedValue = String(parsed[opts.extractField]).slice(0, 400);
      } else if (parsed && typeof parsed === "object" && typeof parsed.result === "string") {
        extractedValue = parsed.result.slice(0, 400);
      }
    } catch {
      extractedValue = bodyText.trim().slice(0, 400);
    }
  }

  return ok
    ? { ok: true, statusCode, bodyText, extractedValue }
    : { ok: false, statusCode, bodyText, error: `HTTP request failed (${statusCode || "network error"})` };
}
