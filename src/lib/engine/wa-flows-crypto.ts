/**
 * V3-C Meta WhatsApp Flows Cryptographic Helpers:
 * - Signed flow_token binding (clientId, flowId, nodeId, sessionId, issuedAt) via HMAC-SHA256
 * - RSA-OAEP (SHA-256) + AES-128-GCM data exchange request decryption & response encryption
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  constants,
  timingSafeEqual,
} from "node:crypto";
import { seal, unseal } from "../secret-box";

const TOKEN_PREFIX = "thf1.";
const TOKEN_TTL_MS = 24 * 60 * 60_000;

export type SignedFlowTokenPayload = {
  clientId: string;
  flowId: string;
  nodeId: string;
  sessionId: string;
  issuedAt: number;
};

function flowHmacKey(): Buffer {
  const raw = process.env.DATA_ENC_KEY?.trim() || process.env.SESSION_SECRET?.trim() || "thabaal-dev-flow-hmac-key-32bytes!";
  return Buffer.from(raw, "utf8").subarray(0, 32);
}

/** Issues an HMAC-verified opaque flow_token bound strictly to tenant, flow, node, and active session. */
export function signFlowSessionToken(payload: Omit<SignedFlowTokenPayload, "issuedAt"> & { issuedAt?: number }): string {
  const full: SignedFlowTokenPayload = {
    ...payload,
    issuedAt: payload.issuedAt ?? Date.now(),
  };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = createHmac("sha256", flowHmacKey()).update(body).digest("base64url").slice(0, 24);
  return `${TOKEN_PREFIX}${body}.${sig}`;
}

/** Timing-safe verification of flow_token returned inside Meta interactive.nfm_reply payloads. */
export function verifyFlowSessionToken(token: string | null | undefined, nowMs = Date.now()): SignedFlowTokenPayload | null {
  if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
  const parts = token.slice(TOKEN_PREFIX.length).split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [body, sig] = parts;
  const expected = createHmac("sha256", flowHmacKey()).update(body).digest("base64url").slice(0, 24);
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<SignedFlowTokenPayload>;
    if (!parsed.clientId || !parsed.flowId || !parsed.nodeId || !parsed.sessionId || typeof parsed.issuedAt !== "number") {
      return null;
    }
    if (nowMs - parsed.issuedAt > TOKEN_TTL_MS || parsed.issuedAt > nowMs + 60_000) return null;
    return parsed as SignedFlowTokenPayload;
  } catch {
    return null;
  }
}

/** Generates a 2048-bit RSA keypair and seals the private key with AES-256-GCM DATA_ENC_KEY. */
export function generateWhatsAppFlowKeyPair(): { publicKeyPem: string; privateKeyEnc: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyEnc: seal(privateKey) ?? privateKey,
  };
}

/** Extracts ONLY the public SPKI PEM and SHA-256 fingerprint from an encrypted Flow private key (never exposes private PEM). */
export function deriveFlowPublicKeyInfo(privateKeyEnc: string | null | undefined): { publicKeyPem: string; fingerprint: string } | null {
  if (!privateKeyEnc?.trim()) return null;
  try {
    const pem = unseal(privateKeyEnc) ?? privateKeyEnc;
    const pub = createPublicKey(pem).export({ type: "spki", format: "pem" }).toString();
    const fingerprint = createHash("sha256").update(pub).digest("hex").slice(0, 16).toUpperCase();
    return { publicKeyPem: pub, fingerprint };
  } catch {
    return null;
  }
}

/** Decrypts Meta WhatsApp Flows endpoint request payload using tenant's RSA private key. */
export function decryptWhatsAppFlowRequest(params: {
  encryptedFlowDataB64: string;
  encryptedAesKeyB64: string;
  initialVectorB64: string;
  privateKeyPemOrEnc: string;
}): { decryptedBody: Record<string, unknown>; aesKey: Buffer; initialVector: Buffer } {
  const pem = unseal(params.privateKeyPemOrEnc) ?? params.privateKeyPemOrEnc;
  const encryptedAesKey = Buffer.from(params.encryptedAesKeyB64, "base64");
  const aesKey = privateDecrypt(
    {
      key: pem,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    encryptedAesKey,
  );

  const initialVector = Buffer.from(params.initialVectorB64, "base64");
  const flowDataBuf = Buffer.from(params.encryptedFlowDataB64, "base64");
  const authTag = flowDataBuf.subarray(flowDataBuf.length - 16);
  const cipherText = flowDataBuf.subarray(0, flowDataBuf.length - 16);

  const algo = aesKey.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
  const decipher = createDecipheriv(algo, aesKey, initialVector);
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  return {
    decryptedBody: JSON.parse(plain) as Record<string, unknown>,
    aesKey,
    initialVector,
  };
}

/** Encrypts WhatsApp Flows endpoint response using flipped request IV per Meta specification. */
export function encryptWhatsAppFlowResponse(responseObj: Record<string, unknown>, aesKey: Buffer, requestIv: Buffer): string {
  const flippedIv = Buffer.from(requestIv.map((b) => ~b & 0xff));
  const algo = aesKey.length === 16 ? "aes-128-gcm" : "aes-256-gcm";
  const cipher = createCipheriv(algo, aesKey, flippedIv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(responseObj), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return enc.toString("base64");
}
