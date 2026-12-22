import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { checkNumberStatus, clearNumberRefusalCache, freshenNumbers, LIMIT_FRESH_MS } from "@/lib/limits";
import { clientNumbers, normalizeNumberName } from "@/lib/senders";
import { getScope, readSessionUserId, SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

const STALE_HEALTH_MS = 24 * 60 * 60_000;

export type WhatsAppHealthItem = {
  id: string;
  label: string;
  displayPhone: string;
  isDefault: boolean;
  qualityRating: string | null;
  messagingTier: string | null;
  statusCheckedAt: string | null;
  stale: boolean;
  error?: string | null;
};

function toHealthItems(
  rows: Awaited<ReturnType<typeof clientNumbers>>,
  errors?: Map<string, string | null>,
): WhatsAppHealthItem[] {
  const nowMs = Date.now();
  return rows.map((n, index) => {
    const checkedMs = n.statusCheckedAt?.getTime() ?? null;
    const stale = !checkedMs || nowMs - checkedMs > STALE_HEALTH_MS;
    return {
      id: n.id,
      label: normalizeNumberName(n.label, { index, isDefault: n.isDefault }),
      displayPhone: n.displayPhone || "",
      isDefault: n.isDefault,
      qualityRating: n.qualityRating ? n.qualityRating.toUpperCase() : null,
      messagingTier: n.messagingTier ?? null,
      statusCheckedAt: n.statusCheckedAt?.toISOString() ?? null,
      stale,
      ...(errors?.get(n.id) ? { error: errors.get(n.id) } : {}),
    };
  });
}

/**
 * GET /api/whatsapp-health
 * Returns live health status for ALL connected WhatsApp numbers of the signed-in tenant.
 * Automatically refreshes any number whose status is UNKNOWN or older than LIMIT_FRESH_MS (10 min),
 * protected by server-side in-flight deduplication and Meta refusal backoff.
 */
export async function GET() {
  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) return new NextResponse("Unauthorized", { status: 401 });
  const scope = await getScope();
  if (!scope.clientId) {
    return NextResponse.json({ numbers: [], checkedAt: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  }

  // Auto-refresh numbers that are missing/stale (>10 min) or still UNKNOWN, without failing the request if Meta is unreachable.
  await freshenNumbers({ clientId: scope.clientId }, LIMIT_FRESH_MS).catch(() => 0);

  const fresh = await clientNumbers(scope.clientId);
  return NextResponse.json(
    { numbers: toHealthItems(fresh), checkedAt: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * POST /api/whatsapp-health
 * Manual "Sync now" action: clears transient refusal backoff for THIS tenant's numbers only
 * and performs a bounded-concurrency live check against Meta Graph API for every connected number.
 */
export async function POST() {
  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) return new NextResponse("Unauthorized", { status: 401 });
  const scope = await getScope();
  if (!scope.clientId) {
    return NextResponse.json({ numbers: [], checkedAt: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
  }

  const [client, rows] = await Promise.all([
    db.client.findUnique({ where: { id: scope.clientId }, select: { waToken: true } }),
    clientNumbers(scope.clientId),
  ]);
  const clientToken = client?.waToken ?? null;
  const errors = new Map<string, string | null>();

  // Bounded concurrency (max 5 concurrent Meta requests) so multi-number tenants never burst.
  let cursor = 0;
  const workers = Array.from({ length: Math.min(5, rows.length) }, async () => {
    while (cursor < rows.length) {
      const n = rows[cursor++];
      clearNumberRefusalCache(n.id);
      const res = await checkNumberStatus(n, clientToken).catch(() => ({ row: null, error: "Could not reach Meta." }));
      if (res.error) errors.set(n.id, res.error);
    }
  });
  await Promise.all(workers);

  const fresh = await clientNumbers(scope.clientId);
  return NextResponse.json(
    { numbers: toHealthItems(fresh, errors), checkedAt: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
