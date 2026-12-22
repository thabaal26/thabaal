import "server-only";
import type { WhatsAppNumber } from "@prisma/client";
import { db } from "./db";
import { memo } from "./request-memo";
import { formatNumberWithPhone, normalizeNumberName, ordinalNumberLabel } from "./number-labels";
import { waConfig } from "./whatsapp";

export { formatNumberWithPhone, normalizeNumberName, ordinalNumberLabel };

// Which WhatsApp number a client sends from, and the credentials for it.

/** A client's numbers, default first. */
export function clientNumbers(clientId: string) {
  return db.whatsAppNumber.findMany({ where: { clientId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });
}

/**
 * Credentials for one number; its own token wins over the client's shared one. No number, or no token for it,
 * means not connected: never the deployment's own number, which belongs to another business.
 */
export function numberConfig(n: Pick<WhatsAppNumber, "token" | "phoneNumberId" | "businessAccountId"> | null | undefined, clientToken: string | null) {
  return waConfig(n ? { token: n.token ?? clientToken, phoneNumberId: n.phoneNumberId, businessAccountId: n.businessAccountId } : null);
}

export type EffectiveSenderResolution =
  | {
      status: "resolved";
      clientId: string;
      number: WhatsAppNumber;
      cfg: ReturnType<typeof waConfig>;
    }
  | {
      status: "missing_default";
      reason: string;
    }
  | {
      status: "invalid_sender";
      reason: string;
    };

/**
 * Strictly resolves the effective WhatsAppNumber for a client:
 * - explicit requestedSenderId: verifies existence AND clientId ownership (NEVER falls back to default if foreign/deleted).
 * - null/empty requestedSenderId: picks the tenant's default number (else missing_default).
 */
export async function resolveEffectiveSender(
  clientId: string,
  requestedSenderId?: string | null,
): Promise<EffectiveSenderResolution> {
  const cleanId = requestedSenderId?.trim() || null;
  const client = await db.client.findUnique({ where: { id: clientId }, select: { waToken: true } });
  const token = client?.waToken ?? null;

  if (cleanId) {
    const number = await db.whatsAppNumber.findUnique({ where: { id: cleanId } });
    if (!number || number.clientId !== clientId) {
      return {
        status: "invalid_sender",
        reason: "Selected WhatsApp number does not exist or belongs to another workspace.",
      };
    }
    return { status: "resolved", clientId, number, cfg: numberConfig(number, token) };
  }

  const numbers = await clientNumbers(clientId);
  if (!numbers.length) {
    return {
      status: "missing_default",
      reason: "No WhatsApp sender number is connected for this workspace.",
    };
  }
  return { status: "resolved", clientId, number: numbers[0], cfg: numberConfig(numbers[0], token) };
}

/** The number to send from: the chosen one, else the client's default. Without one the config is not connected. */
export function senderFor(clientId: string, senderId?: string | null) {
  return memo(`sender:${clientId}:${senderId ?? ""}`, async () => {
    const [client, numbers] = await Promise.all([
      db.client.findUnique({ where: { id: clientId }, select: { waToken: true } }),
      clientNumbers(clientId),
    ]);
    const number = (senderId && numbers.find((n) => n.id === senderId)) || numbers[0] || null;
    return { number, cfg: numberConfig(number, client?.waToken ?? null) };
  });
}

/**
 * A number in the given WhatsApp Business Account (the default one when it's there), for
 * template work and test sends. No account means the client isn't connected yet.
 */
export async function senderForAccount(clientId: string, businessAccountId: string | null) {
  if (!businessAccountId) return { number: null, cfg: waConfig(null) };
  const [client, number] = await Promise.all([
    db.client.findUnique({ where: { id: clientId }, select: { waToken: true } }),
    db.whatsAppNumber.findFirst({ where: { clientId, businessAccountId }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }),
  ]);
  return { number, cfg: numberConfig(number, client?.waToken ?? null) };
}

/** Each WhatsApp Business Account a client has numbers in, with credentials for it. */
export async function clientAccounts(clientId: string) {
  const [client, numbers] = await Promise.all([
    db.client.findUnique({ where: { id: clientId }, select: { waToken: true } }),
    clientNumbers(clientId),
  ]);
  const seen = new Map<
    string,
    { businessAccountId: string; labels: string[]; phones: string[]; displayLabels: string[]; cfg: ReturnType<typeof waConfig> }
  >();
  for (let i = 0; i < numbers.length; i++) {
    const n = numbers[i];
    const cleanName = normalizeNumberName(n.label, { index: i, isDefault: n.isDefault });
    const disp = numberLabel(n, i);
    const acc = seen.get(n.businessAccountId);
    if (acc) {
      acc.labels.push(cleanName);
      if (n.displayPhone) acc.phones.push(n.displayPhone);
      acc.displayLabels.push(disp);
    } else {
      seen.set(n.businessAccountId, {
        businessAccountId: n.businessAccountId,
        labels: [cleanName],
        phones: n.displayPhone ? [n.displayPhone] : [],
        displayLabels: [disp],
        cfg: numberConfig(n, client?.waToken ?? null),
      });
    }
  }
  return [...seen.values()];
}

/** How a number appears in lists: "Main · +91 98765 43210". */
/**
 * Prisma filter for templates this client can actually send: those in a WhatsApp Business Account one of
 * its numbers belongs to. Hides templates synced from other accounts, such as Meta's test account samples.
 */
export async function sendableTemplates(clientId: string) {
  const numbers = await db.whatsAppNumber.findMany({ where: { clientId }, select: { businessAccountId: true } });
  if (!numbers.length) return {};
  return { OR: [{ businessAccountId: null }, { businessAccountId: { in: [...new Set(numbers.map((n) => n.businessAccountId))] } }] };
}

/** How a number appears in lists: "Main Number · +91 98765 43210". */
export const numberLabel = (n: { label: string; displayPhone: string | null; isDefault?: boolean }, index?: number) =>
  formatNumberWithPhone(n, index);

export type QualityRating = "GREEN" | "YELLOW" | "RED" | "UNKNOWN" | "NA";

export class SenderHealthError extends Error {
  public readonly connectionStatus?: string | null;
  constructor(message: string, public readonly qualityRating?: string | null, public readonly status?: string | null) {
    super(message);
    this.name = "SenderHealthError";
    this.connectionStatus = status;
  }
}

/**
 * Asserts that a sender number is healthy enough for outbound dispatches.
 *
 * For MARKETING campaigns:
 * - Strictly requires GREEN rating.
 * - Blocks YELLOW (Medium Quality Warning), RED (Low Quality), FLAGGED, RESTRICTED, BANNED, DISABLED.
 * - Fails closed on UNKNOWN, NA, or missing credentials.
 *
 * For UTILITY / Transactional messages:
 * - Allowed even if RED/YELLOW, unless number is BANNED, DISABLED, or disconnected.
 */
export async function assertSenderHealthy(
  clientId: string,
  senderId?: string | null,
  category: string = "MARKETING"
) {
  const { number } = await senderFor(clientId, senderId);
  if (!number) return;

  const rawRating = number.qualityRating;
  const rating = (rawRating || "GREEN").toUpperCase();
  const isMarketing = category === "MARKETING";

  // Check linked WhatsApp connection status if present
  if (number.connectionId) {
    const conn = await db.whatsAppConnection.findUnique({
      where: { id: number.connectionId },
      select: { status: true },
    });
    const cStatus = conn?.status ? String(conn.status).toUpperCase() : null;
    if (cStatus && (cStatus === "DISCONNECTED" || cStatus === "NEEDS_REAUTH" || cStatus === "ERROR" || cStatus === "DRAFT" || cStatus === "RESTRICTED" || cStatus === "VALIDATING" || cStatus === "PENDING_WEBHOOK")) {
      throw new SenderHealthError(
        `WhatsApp sender connection status is ${cStatus}. Reconnect in Settings first.`,
        rating,
        cStatus
      );
    }
  }

  // Stale health check: verified health record checked longer than 24 hours ago
  const STALE_HEALTH_MS = 24 * 60 * 60_000;
  if (number.statusCheckedAt && (Date.now() - number.statusCheckedAt.getTime() > STALE_HEALTH_MS)) {
    throw new SenderHealthError(
      "WhatsApp sender health information is stale (>24h). Fresh sync from Meta required.",
      rating,
      "STALE_HEALTH"
    );
  }

  if (!isMarketing) {
    // Utility / Transactional messages: allowed under RED or YELLOW quality rating,
    // but strictly blocked if account/number is RESTRICTED, BANNED, DISABLED, RATE_LIMITED, UNKNOWN, or NA
    if (rating === "BANNED" || rating === "DISABLED" || rating === "RESTRICTED" || rating === "RATE_LIMITED" || rating === "UNKNOWN" || rating === "NA") {
      throw new SenderHealthError(
        `Transactional dispatch blocked: Number status is ${rating}. The account is restricted or disabled by Meta.`,
        rating
      );
    }
    return;
  }

  // Marketing dispatch checks: strictly require GREEN rating and block low quality/restricted states
  if (rating === "RED") {
    throw new SenderHealthError(
      "Marketing dispatch blocked: Number quality is RED (Low Quality). Promotional sending is paused to protect your WhatsApp account from a permanent ban.",
      rating
    );
  }
  if (rating === "YELLOW") {
    throw new SenderHealthError(
      "Marketing dispatch blocked: Number quality is YELLOW (Medium Quality Warning). Bulk promotional sending is paused to prevent your number from downgrading to RED.",
      rating
    );
  }
  if (rating === "FLAGGED" || rating === "RESTRICTED" || rating === "BANNED" || rating === "DISABLED" || rating === "RATE_LIMITED") {
    throw new SenderHealthError(
      `Marketing dispatch blocked: Number status is ${rating}. WhatsApp has restricted promotional outbound messaging for this account.`,
      rating
    );
  }
  if (rawRating && (rating === "UNKNOWN" || rating === "NA")) {
    throw new SenderHealthError(
      `Marketing dispatch blocked: Number health is ${rating}. Sync number status from Meta first.`,
      rating
    );
  }
  if (rating && rating !== "GREEN") {
    throw new SenderHealthError(
      `Marketing dispatch blocked: Number quality must be GREEN (actual: ${rating}).`,
      rating
    );
  }
}

