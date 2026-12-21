import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/api-auth";
import { readClientBusinessAssets } from "@/lib/meta-business-assets";

export async function GET(request: Request) {
  const auth = await requireApiUser();
  if ("response" in auth) return auth.response;
  const { user } = auth;
  const requestedClientId = new URL(request.url).searchParams.get("clientId")?.trim();
  const targetClientId = user.role === "ADMIN" && requestedClientId ? requestedClientId : user.clientId;
  if (!targetClientId) {
    return NextResponse.json({ ok: false, message: "No tenant context found." }, { status: 400 });
  }

  const data = await readClientBusinessAssets(targetClientId);
  return NextResponse.json({ ok: true, data });
}
