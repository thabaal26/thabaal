import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { extractHandoffContext, type BotHandoffContext } from "./field-registry";

// Staff control over automatic replies for one customer's chat. Today's behaviour stays: after staff type in Chats,
// automatic replies keep quiet for the business's staffPauseMinutes (default 2 hours). On top of that, staff can
// pause them (for a while, or until resumed) and resume them, which also ends the quiet time after a typed reply.

/** Messages staff typed in Chats (or sent from an order). */
export const STAFF_LABELS = ["Typed reply", "Media reply"];
/** "Until someone resumes": a date far enough away. */
export const PAUSE_FOREVER = new Date("2999-01-01T00:00:00Z");

export type ChatAutomation = {
  paused: boolean;
  until: Date | null;
  by: string | null;
  reason: "paused" | "staff-typing" | null;
  handoffContext: BotHandoffContext | null;
};

/** Are automatic replies off for this customer now, and why. */
export async function chatAutomation(customerId: string, now = new Date()): Promise<ChatAutomation> {
  // One query: the pause settings and staff's newest typed message (the quiet time below needs only the newest one).
  const c = await db.customer.findUnique({
    where: { id: customerId },
    select: {
      client: { select: { staffPauseMinutes: true } },
      conversation: { select: { pausedUntil: true, pausedBy: true, resumedAt: true, flowState: true } },
      messages: { where: { templateName: { in: STAFF_LABELS } }, orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } },
    },
  });
  const conv = c?.conversation;
  const handoffContext = extractHandoffContext(conv?.flowState);
  if (conv?.pausedUntil && conv.pausedUntil > now) {
    return {
      paused: true,
      until: conv.pausedUntil.getTime() >= PAUSE_FOREVER.getTime() ? null : conv.pausedUntil,
      by: conv.pausedBy,
      reason: "paused",
      handoffContext,
    };
  }
  const minutes = c?.client.staffPauseMinutes ?? 120;
  const windowStart = new Date(now.getTime() - minutes * 60_000);
  const since = conv?.resumedAt && conv.resumedAt > windowStart ? conv.resumedAt : windowStart;
  const newest = c?.messages[0];
  const typed = newest && newest.createdAt > since ? newest : null;
  return typed
    ? { paused: true, until: new Date(typed.createdAt.getTime() + minutes * 60_000), by: null, reason: "staff-typing", handoffContext }
    : { paused: false, until: null, by: null, reason: null, handoffContext };
}

/** Pause automatic replies for this customer: for some minutes, or until resumed (null). */
export async function pauseChat(clientId: string, customerId: string, minutes: number | null, by: string, now = new Date()) {
  const pausedUntil = minutes == null ? PAUSE_FOREVER : new Date(now.getTime() + minutes * 60_000);
  await db.conversation.upsert({
    where: { customerId },
    create: { clientId, customerId, pausedUntil, pausedBy: by },
    update: { pausedUntil, pausedBy: by },
  });
  return pausedUntil;
}

/** Automatic replies on again now, also right after a staff reply. */
export async function resumeChat(clientId: string, customerId: string, now = new Date()) {
  await db.conversation.upsert({
    where: { customerId },
    create: { clientId, customerId, resumedAt: now },
    update: { pausedUntil: null, pausedBy: null, resumedAt: now },
  });
}

/**
 * Guarded Resume Bot from a Chats handoff banner: enforces tenant ownership, non-opted-out customer,
 * and marks any stored handoffContext as resumed without altering the 24-hour customer service window.
 */
export async function resumeFromBotHandoff(
  clientId: string,
  customerId: string,
  now = new Date(),
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const customer = await db.customer.findFirst({
    where: { id: customerId, clientId },
    select: {
      id: true,
      optedOut: true,
      conversation: { select: { id: true, flowState: true } },
    },
  });
  if (!customer) return { ok: false, message: "Customer not found in this workspace." };
  if (customer.optedOut) return { ok: false, message: "Customer opted out (STOP); automation must remain off." };

  const existingCtx = extractHandoffContext(customer.conversation?.flowState);
  if (existingCtx) {
    const flow = await db.botFlow.findFirst({
      where: { id: existingCtx.flowId, clientId },
      select: { status: true, version: true },
    });
    if (flow && flow.status === "PAUSED") {
      // Clear handoff pause cleanly so staff / future active flows can run, while notifying operator flow is paused.
      await db.conversation.updateMany({
        where: { customerId: customer.id, clientId },
        data: {
          pausedUntil: null,
          pausedBy: null,
          resumedAt: now,
          flowState: { schemaVersion: 1, handoffContext: { ...existingCtx, resumable: false, handedOffBy: "STAFF" } } as unknown as Prisma.InputJsonValue,
        },
      });
      return { ok: true, message: "Staff handoff cleared. Note: this chatbot flow is currently Paused." };
    }
  }

  await db.conversation.upsert({
    where: { customerId: customer.id },
    create: { clientId, customerId, resumedAt: now },
    update: {
      pausedUntil: null,
      pausedBy: null,
      resumedAt: now,
      ...(existingCtx
        ? {
            flowState: {
              schemaVersion: 1,
              handoffContext: { ...existingCtx, resumable: false, handedOffBy: "STAFF" },
            } as unknown as Prisma.InputJsonValue,
          }
        : {}),
    },
  });
  return { ok: true, message: "Automatic replies and published chatbot flows resumed for future messages." };
}
