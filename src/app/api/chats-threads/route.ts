import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getScope, readSessionUserId, SESSION_COOKIE } from "@/lib/session";
import {
  CHAT_THREADS_DEFAULT_LIMIT,
  clampChatThreadsLimit,
  listQualifyingChatThreads,
  parseChatThreadCursor,
} from "@/lib/chat-threads";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const userId = await readSessionUserId((await cookies()).get(SESSION_COOKIE)?.value);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  }

  const scope = await getScope();
  if (!scope.isAdmin && !scope.clientId) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: { "Cache-Control": "private, no-store, max-age=0" } });
  }

  const { searchParams } = new URL(req.url);
  const view = searchParams.get("view") === "archived" ? "archived" : "active";
  const archiveLabel = searchParams.get("archiveLabel") ?? "";
  const group = searchParams.get("group") ?? "";
  const q = searchParams.get("q") ?? "";
  const rawLimit = searchParams.get("limit");
  const rawCursorAt = searchParams.get("cursorLastActivityAt");
  const rawCursorId = searchParams.get("cursorCustomerId");

  let limit = CHAT_THREADS_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    const parsedLimit = Number(rawLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
      return NextResponse.json({ error: "Invalid limit parameter" }, { status: 400 });
    }
    limit = clampChatThreadsLimit(parsedLimit);
  }

  let cursor = null;
  if (rawCursorAt || rawCursorId) {
    cursor = parseChatThreadCursor(rawCursorAt, rawCursorId);
    if (!cursor) {
      return NextResponse.json({ error: "Invalid pagination cursor" }, { status: 400 });
    }
  }

  const page = await listQualifyingChatThreads({
    clientId: scope.clientId,
    view,
    archiveLabel,
    group,
    q,
    cursor,
    limit,
  });

  return NextResponse.json(page, {
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}
