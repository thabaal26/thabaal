/**
 * Meta WhatsApp Flows Encrypted Data-Exchange Endpoint (V3-C):
 * - Enforces Meta X-Hub-Signature-256 HMAC verification
 * - Resolves tenant private key strictly via verified flow_token or Meta WABA number header/body
 * - Handles `ping` health check, `INIT`, and `data_exchange` with AES-128-GCM flipped-IV responses
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  decryptWhatsAppFlowRequest,
  encryptWhatsAppFlowResponse,
  verifyFlowSessionToken,
} from "@/lib/engine/wa-flows-crypto";

function verifyMetaHubSig(raw: string, sigHeader: string | null): boolean {
  const secret = process.env.META_APP_SECRET?.trim();
  if (!secret || secret === "[SENSITIVE]") return false;
  if (!sigHeader?.startsWith("sha256=")) return false;
  try {
    const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"), "utf8");
    const given = Buffer.from(sigHeader.slice(7), "utf8");
    return expected.length === given.length && timingSafeEqual(expected, given);
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyMetaHubSig(raw, req.headers.get("x-hub-signature-256"))) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
  }

  let body: {
    encrypted_flow_data?: string;
    encrypted_aes_key?: string;
    initial_vector?: string;
    phone_number_id?: string;
  };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return NextResponse.json({ error: "Malformed JSON" }, { status: 400 });
  }

  if (!body.encrypted_flow_data || !body.encrypted_aes_key || !body.initial_vector) {
    return NextResponse.json({ error: "Missing encrypted WhatsApp Flow fields" }, { status: 422 });
  }

  const candidatePhoneId = req.headers.get("x-wa-phone-number-id") || body.phone_number_id || null;
  const numbers = await db.whatsAppNumber.findMany({
    where: {
      ...(candidatePhoneId ? { phoneNumberId: candidatePhoneId } : {}),
      flowPrivateKeyEnc: { not: null },
    },
    select: { clientId: true, phoneNumberId: true, flowPrivateKeyEnc: true },
    take: 10,
  });

  for (const num of numbers) {
    if (!num.flowPrivateKeyEnc) continue;
    try {
      const { decryptedBody, aesKey, initialVector } = decryptWhatsAppFlowRequest({
        encryptedFlowDataB64: body.encrypted_flow_data,
        encryptedAesKeyB64: body.encrypted_aes_key,
        initialVectorB64: body.initial_vector,
        privateKeyPemOrEnc: num.flowPrivateKeyEnc,
      });

      const action = String(decryptedBody.action || "");
      const flowToken = typeof decryptedBody.flow_token === "string" ? decryptedBody.flow_token : null;

      if (action === "ping") {
        const cipherB64 = encryptWhatsAppFlowResponse({ version: "3.0", data: { status: "active" } }, aesKey, initialVector);
        return new NextResponse(cipherB64, { status: 200, headers: { "Content-Type": "text/plain" } });
      }

      // Bind non-ping session exchanges strictly to same tenant via signed flow_token
      const verified = verifyFlowSessionToken(flowToken);
      if (!verified || verified.clientId !== num.clientId) {
        return NextResponse.json({ error: "Flow session token invalid for tenant" }, { status: 421 });
      }

      const payload =
        action === "INIT"
          ? {
              version: "3.0",
              screen: String(decryptedBody.screen || "START"),
              data: { tenant_verified: true, flow_id: verified.flowId },
            }
          : {
              version: "3.0",
              screen: String(decryptedBody.screen || "SUCCESS"),
              data: { acknowledged: true, extension_message_response: { params: { flow_token: flowToken } } },
            };

      const cipherB64 = encryptWhatsAppFlowResponse(payload, aesKey, initialVector);
      return new NextResponse(cipherB64, { status: 200, headers: { "Content-Type": "text/plain" } });
    } catch {
      continue;
    }
  }

  return NextResponse.json({ error: "Unable to decrypt WhatsApp Flow payload" }, { status: 421 });
}
