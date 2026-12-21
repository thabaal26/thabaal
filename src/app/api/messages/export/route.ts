import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { fmtDate } from "@/lib/format";
import { messageWhere } from "@/lib/queries";
import { messageScope } from "@/lib/filter-scope";
import { keepFilters, readFilters, resolvePeriod } from "@/lib/filters";
import { getScope, ownedMessages, readSessionUserId, SESSION_COOKIE, PLAN_LOCKED_MESSAGE } from "@/lib/session";
import { sanitizeFormulaInjection } from "@/lib/import-engine";

export async function GET(req: NextRequest) {
  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) return new NextResponse("Unauthorized", { status: 401 });
  const scope = await getScope();
  // Unpaid business: closed until the plan payment is verified (lib/plan-access.ts).
  if (scope.planLocked) return new NextResponse(PLAN_LOCKED_MESSAGE, { status: 403 });

  const esc = (v: unknown) => {
    const s = sanitizeFormulaInjection(String(v ?? ""));
    return `"${s.replace(/"/g, '""')}"`;
  };

  // Strictly segregate DEMO mode: export returns synthetic records only, never real customer messages.
  const clientRecord = scope.clientId
    ? await db.client.findUnique({ where: { id: scope.clientId }, select: { workspaceMode: true } })
    : null;
  if (clientRecord?.workspaceMode === "DEMO") {
    const { DEMO_INBOX_MESSAGES } = await import("@/lib/demo-fixtures");
    const demoLines = [
      ["Customer", "Phone", "Campaign", "Template", "Status", "Sent", "Delivered", "Read", "Error", "Message", "Notice"].join(","),
      ...DEMO_INBOX_MESSAGES.map((m) =>
        [
          m.customerName,
          m.customerPhone,
          "[DEMO] Sample Campaign",
          "[DEMO] sample_template",
          "SENT",
          m.time,
          m.time,
          m.unread ? "—" : m.time,
          "",
          m.lastMessage,
          "[DEMO] Synthetic Sample Record",
        ]
          .map(esc)
          .join(","),
      ),
    ];
    return new NextResponse("\uFEFF" + demoLines.join("\n"), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="demo-message-log-${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    });
  }

  const params: Record<string, string | string[]> = {};
  for (const [k, v] of req.nextUrl.searchParams) params[k] = k in params ? [...[params[k]].flat(), v] : v;
  const filters = keepFilters(readFilters(params, "all"), ["period"]);
  const scoped = await messageScope(scope.clientId, filters, resolvePeriod(filters));
  const first = Object.fromEntries(req.nextUrl.searchParams);
  const rows = await db.message.findMany({
    where: { ...messageWhere({ ...first, range: first.range === "1d" ? "1d" : undefined }), ...ownedMessages(scope), ...scoped },
    include: { customer: true, run: { include: { campaign: true } } },
    orderBy: { createdAt: "desc" },
    take: 50_000,
  });
  const lines = [
    ["Customer", "Phone", "Campaign", "Template", "Status", "Sent", "Delivered", "Read", "Error", "Message"].join(","),
    ...rows.map((m) =>
      [m.customer.name, `+${m.customer.phone}`, m.run?.campaign.name ?? "Test", m.templateName, m.status,
        fmtDate(m.sentAt), fmtDate(m.deliveredAt), fmtDate(m.readAt), m.error, m.body].map(esc).join(","),
    ),
  ];
  return new NextResponse("\uFEFF" + lines.join("\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="message-log-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}
