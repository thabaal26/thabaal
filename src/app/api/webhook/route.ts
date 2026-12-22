import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { safeAfter } from "@/lib/safe-revalidate";
import { checkMultiAppSignature, verifyWebhookToken } from "@/lib/multi-app-webhook";
import { kickCampaigns } from "@/lib/dispatcher";
import { db } from "@/lib/db";
import { newMemo } from "@/lib/request-memo";
import { getSettings } from "@/lib/provider";
import { ordersElsewhere, replyOrdersElsewhere } from "@/lib/orders-elsewhere";
import { pushOrderToSheet, pushToGoogleSheet } from "@/lib/google-sheets-live";
import { refreshNumberStatus } from "@/lib/limits";
import { recordMetaAccountAlert } from "@/lib/meta-balance";
import { recordMetaSignup } from "@/lib/meta-signup";
import { explainError } from "@/lib/meta-errors";
import { applyFailure } from "@/lib/rules";
import { money, orderRef, orderWhereRef, recordOrder } from "@/lib/orders";
import { ORDER_REF_RE } from "@/lib/order-ref";
import { metaReplyContent, receivingNumber, recordReply } from "@/lib/replies";
import { resolveAndTranscribeVoiceNote } from "@/lib/engine/voice-stt";
import { verifyFlowSessionToken } from "@/lib/engine/wa-flows-crypto";
import { ADDRESS_FORM, askNewAddress, confirmSavedAddress, handleAddressReply, sendAddressFallback } from "@/lib/delivery-address";
import { confirmCod } from "@/lib/cod";
import { afterNewOrder } from "@/lib/order-intake";
import { handleAssistantButton, handleAssistantText, handleCancelRequest, noteSource, staffActive } from "@/lib/order-assistant";
import { codBlocked } from "@/lib/pay-settings";
import { paySettingsFor } from "@/lib/pay-settings-server";
import { confirmPayment, parseMetaAmount, recordPaymentClaim, recordPaymentFailure, sendPaymentRequestFor, textInWindow, updateOrderCard } from "@/lib/payments";
import { detectPaymentApp } from "@/lib/payment-app";
import { autoSendCatalogue, catalogueTrigger, firstMessageToday } from "@/lib/catalog";
import { canTransitionStatus, mapMetaStatus } from "@/lib/whatsapp";
import { findUtr, logPaymentEvent } from "@/lib/payment-events";
import { JOIN_RE, joinFromWhatsApp } from "@/lib/optin";
import { chargeMessage } from "@/lib/wallet";
import { applyOwnerStatus } from "@/lib/owner-messages";
import { claimInbound, markProcessed, releaseInbound } from "@/lib/engine/inbound";
import { handleButtonTap, isAutoReplyOff } from "@/lib/engine/buttons";
import { parseFlowPayload } from "@/lib/engine/flow-engine-core";
import { runBotEngine } from "@/lib/engine/flow-runner";
import { normalizePhone } from "@/lib/phone";
import {
  decodeAttemptCallbackData,
  isMetaPaymentDeliveryError,
  pauseWabaRunsForMetaPayment,
  resolveCampaignWabaScope,
} from "@/lib/meta-payment";

export const dynamic = "force-dynamic";

// Meta calls GET once to verify the webhook URL.
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  const mode = p.get("hub.mode");
  const token = p.get("hub.verify_token");
  const challenge = p.get("hub.challenge");

  if (mode === "subscribe" && challenge && (await verifyWebhookToken(token))) {
    return new NextResponse(challenge, { status: 200 });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

const RANK = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, SKIPPED: 4 } as const;
const OPT_OUT = /^\s*(stop|unsubscribe|opt[\s-]?out|cancel|dont\s*send|don't\s*send|no\s*more|நிறுத்து|நிறுத்தவும்|வேண்டாம்|बंद\s*करो|quit|end)\s*$/i;

type StatusUpdate = {
  id: string;
  status: string;
  timestamp: string;
  recipient_id?: string;
  biz_opaque_callback_data?: string;
  pricing?: { category?: string; billable?: boolean };
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
};

/**
 * "signed": Meta's signature checks out. "unchecked": no app secret is configured, so messages are still taken
 * (nothing is lost) but nothing in them can mark an order paid; payments become "customer says paid" for staff
 * to verify. "invalid": a wrong or missing signature while a secret is configured; rejected.
 */
type SignatureCheck = "signed" | "unchecked" | "invalid";

function checkSignature(raw: string, header: string | null): SignatureCheck {
  const secret = process.env.META_APP_SECRET;
  if (!secret || secret === "[SENSITIVE]") return "unchecked";
  if (!header?.startsWith("sha256=")) return "invalid";
  try {
    const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"));
    const given = Buffer.from(header.slice(7));
    return expected.length === given.length && timingSafeEqual(expected, given) ? "signed" : "invalid";
  } catch {
    return "invalid";
  }
}

const UNVERIFIED_NOTE = "WhatsApp reported a payment, but the webhook couldn't be verified (META_APP_SECRET is not set). Check your UPI app before packing.";

/** A transaction status other than success: failed, pending, expired. */
const notSucceeded = (status: unknown) => typeof status === "string" && !["success", "completed", "captured", "paid"].includes(status.toLowerCase());

async function applyStatus(s: StatusUpdate) {
  const messageSelect = {
    id: true,
    status: true,
    error: true,
    errorCode: true,
    waMessageId: true,
    runId: true,
    senderId: true,
    customerId: true,
    templateName: true,
    pricingCategory: true,
    template: { select: { category: true } },
    run: { select: { campaign: { select: { clientId: true, senderId: true } } } },
    sender: { select: { businessAccountId: true } },
    customer: { select: { phone: true, name: true, clientId: true, client: { select: { name: true } } } },
  } as const;

  const decodedCb = decodeAttemptCallbackData(s.biz_opaque_callback_data);

  // 1. Correlate to exact MessageDeliveryAttempt by WAMID or deterministic att:<attemptId> callback payload
  let matchedAttempt = await db.messageDeliveryAttempt.findUnique({
    where: { providerMessageId: s.id },
    include: { message: { select: messageSelect } },
  });

  if (!matchedAttempt && decodedCb?.kind === "attempt") {
    const byId = await db.messageDeliveryAttempt.findUnique({
      where: { id: decodedCb.attemptId },
      include: { message: { select: messageSelect } },
    });
    if (byId) {
      const candidateNorm = normalizePhone(byId.message.customer?.phone ?? "");
      const recipientNorm = normalizePhone(s.recipient_id ?? "");
      const phoneOk = !candidateNorm || !recipientNorm || candidateNorm === recipientNorm;
      if (phoneOk && (!byId.providerMessageId || byId.providerMessageId === s.id)) {
        if (!byId.providerMessageId) {
          await db.messageDeliveryAttempt
            .update({ where: { id: byId.id }, data: { providerMessageId: s.id } })
            .catch(() => {});
        }
        matchedAttempt = byId;
      }
    }
  }

  let msg = matchedAttempt?.message ?? null;
  let isLatestAttempt = true;

  if (matchedAttempt) {
    const latest = await db.messageDeliveryAttempt.findFirst({
      where: { messageId: matchedAttempt.messageId },
      orderBy: { attemptNumber: "desc" },
      select: { attemptNumber: true },
    });
    isLatestAttempt = !latest || latest.attemptNumber === matchedAttempt.attemptNumber;
  }

  // 2. Fallback for direct/legacy sends without MessageDeliveryAttempt rows
  if (!msg && !matchedAttempt) {
    msg = await db.message.findUnique({
      where: { waMessageId: s.id },
      select: messageSelect,
    });
  }

  // Crash window reconciliation for legacy raw message.id callback (never if attempt rows exist or waMessageId differs)
  if (!msg && !matchedAttempt && decodedCb?.kind === "message") {
    const candidate = await db.message.findUnique({
      where: { id: decodedCb.messageId },
      select: {
        ...messageSelect,
        _count: { select: { deliveryAttempts: true } },
      },
    });
    if (
      candidate &&
      candidate._count.deliveryAttempts === 0 &&
      (!candidate.waMessageId || candidate.waMessageId === s.id)
    ) {
      const candidateNorm = normalizePhone(candidate.customer?.phone ?? "");
      const recipientNorm = normalizePhone(s.recipient_id ?? "");
      if (candidateNorm && recipientNorm && candidateNorm === recipientNorm) {
        await db.message
          .updateMany({ where: { id: candidate.id, waMessageId: null }, data: { waMessageId: s.id } })
          .catch(() => {});
        msg = candidate;
      }
    }
  }

  // Not a business's message: maybe one of Thabaal's own messages to an owner (admin › Messages).
  if (!msg) {
    await applyOwnerStatus(s).catch((e) => console.error("[owner message status]", e));
    return;
  }

  const at = new Date(Number(s.timestamp) * 1000);
  const next = s.status.toUpperCase();

  // Keep attempt-level ledger updated monotonically; ignore stale superseded attempts on logical Message & run state
  if (matchedAttempt) {
    const attemptCurrentAsMsg =
      matchedAttempt.status === "SUBMITTING"
        ? "QUEUED"
        : matchedAttempt.status === "ACCEPTED"
          ? "SENT"
          : matchedAttempt.status;
    if (canTransitionStatus(attemptCurrentAsMsg, next)) {
      if (next === "FAILED") {
        const err = s.errors?.[0];
        const code = err?.code ?? null;
        const errorDetail = err?.error_data?.details || err?.message || err?.title || "Delivery failed";
        await db.messageDeliveryAttempt.update({
          where: { id: matchedAttempt.id },
          data: {
            status: "FAILED",
            errorCode: code,
            error: explainError(code, errorDetail),
            completedAt: at,
          },
        }).catch(() => {});
      } else {
        const mappedAttempt =
          next === "SENT" ? "ACCEPTED" : next === "DELIVERED" ? "DELIVERED" : next === "READ" ? "READ" : null;
        if (mappedAttempt) {
          await db.messageDeliveryAttempt.update({
            where: { id: matchedAttempt.id },
            data: {
              status: mappedAttempt,
              ...((next === "DELIVERED" || next === "READ") && { completedAt: at }),
            },
          }).catch(() => {});
        }
      }
    }
    if (!isLatestAttempt) {
      // Stale callback from an older superseded WAMID: recorded on that attempt row only, never corrupting retry state.
      return;
    }
    if (!msg.waMessageId && s.id) {
      await db.message.updateMany({ where: { id: msg.id, waMessageId: null }, data: { waMessageId: s.id } }).catch(() => {});
    }
  }

  const clientName = msg.customer?.client?.name || "Thabaal";
  // Every status carries Meta's pricing; keep it for cost reporting even when the status itself is stale.
  if (s.pricing?.category) {
    await db.message.update({ where: { id: msg.id }, data: { pricingCategory: s.pricing.category.toLowerCase(), billable: s.pricing.billable ?? null } });
    // Thabaal-wallet clients pay for what Meta charges: delivered messages Meta marks billable (charged once).
    if (s.pricing.billable === true && ["DELIVERED", "READ"].includes(s.status.toUpperCase())) {
      await chargeMessage(msg.id, s.pricing.category.toLowerCase()).catch((e) => console.error("[wallet] charge failed", msg.id, e));
    }
  } else if (!msg.pricingCategory && (s.status.toUpperCase() === "DELIVERED" || s.status.toUpperCase() === "READ")) {
    const inferred = msg.template?.category?.toLowerCase() ?? (["Catalogue", "Price list", "Payment request", "Freeform reply", "Auto reply", "Typed reply", "Media reply", "Welcome"].includes(msg.templateName) ? "service" : null);
    if (inferred) {
      await db.message.update({ where: { id: msg.id }, data: { pricingCategory: inferred, billable: inferred !== "service" } });
    }
  }

  // Enforce strict state-transition matrix:
  // Discard out-of-order, delayed, or duplicate webhooks that attempt to downgrade or overwrite terminal statuses.
  // Specifically: FAILED cannot overwrite DELIVERED or READ; SENT cannot downgrade DELIVERED/READ; FAILED/READ are terminal.
  // Exception: Ambiguous UNKNOWN_OUTCOME / timeouts stored as FAILED can be safely reconciled by late valid Meta webhooks.
  if (!canTransitionStatus(msg.status, next, { currentError: msg.error, currentErrorCode: msg.errorCode })) return;

  if (next === "FAILED") {
    const err = s.errors?.[0];
    const code = err?.code ?? null;
    const errorDetail = err?.error_data?.details || err?.message || err?.title || "Delivery failed";
    await db.message.update({
      where: { id: msg.id },
      data: { status: "FAILED", failedAt: at, billable: false, errorCode: code, error: explainError(code, errorDetail) },
    });
    if (isMetaPaymentDeliveryError(code)) {
      const clientId = msg.run?.campaign?.clientId ?? msg.customer?.clientId ?? null;
      if (clientId) {
        const wabaId =
          msg.sender?.businessAccountId ??
          (await resolveCampaignWabaScope(clientId, msg.run?.campaign?.senderId ?? msg.senderId ?? null)).wabaId;
        await pauseWabaRunsForMetaPayment({
          clientId,
          wabaId,
          triggerRunId: msg.runId,
          errorCode: code,
          error: errorDetail,
          at,
        });
      }
    }
    await applyFailure(msg.customerId, code, errorDetail);
    // The address form can't show on this customer's WhatsApp (old app): ask them to type it or share a location.
    if (code === 1026 && msg.templateName === ADDRESS_FORM) await sendAddressFallback(msg.customerId).catch((e) => console.error("Address fallback failed", e));
    pushToGoogleSheet(msg.customer?.clientId, "CAMPAIGN_STATUS", {
      campaign: msg.templateName || "Campaign Message",
      phone: msg.customer?.phone || "",
      status: "FAILED",
      waMessageId: s.id,
      client: clientName,
    });
    return;
  }
  await db.message.update({
    where: { id: msg.id },
    data: {
      status: next as "SENT" | "DELIVERED" | "READ",
      error: null,
      errorCode: null,
      failedAt: null,
      ...(next === "SENT" && { sentAt: at }),
      ...(next === "DELIVERED" && { deliveredAt: at }),
      ...(next === "READ" && { readAt: at }),
    },
  });

  pushToGoogleSheet(msg.customer?.clientId, "CAMPAIGN_STATUS", {
    campaign: msg.templateName || "Campaign Message",
    phone: msg.customer?.phone || "",
    status: next,
    waMessageId: s.id,
    client: clientName,
  });
}

type PaymentUpdate = {
  id?: string;
  status?: string;
  recipient_id?: string;
  payment?: {
    reference_id?: string;
    amount?: { value?: number; offset?: number };
    currency?: string;
    transaction?: { id?: string; status?: string; error?: { code?: string | number; reason?: string; message?: string } };
  };
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
};

/** The customer paid (or failed to pay) through "Review and pay"; reference_id is our order number (e.g. FM-1001). */
async function applyPayment(s: PaymentUpdate, phoneNumberId: string | undefined, signed: boolean) {
  const txn = s.payment?.transaction;
  const paid =
    txn?.status === "success" ||
    txn?.status === "completed" ||
    s.status === "captured" ||
    s.status === "paid" ||
    s.status === "completed";
  const failed = !paid && (txn?.status === "failed" || s.status === "failed" || Boolean(txn?.error) || Boolean(s.errors?.length));
  const reference = s.payment?.reference_id;
  const { number: receiver, customers } = await receivingNumber(phoneNumberId);
  // Every payment update is kept with Meta's full message (and the bank reference, if Meta sent one).
  const utr = findUtr(s);
  const logEvent = (orderId: string | null, note?: string) =>
    logPaymentEvent({
      clientId: receiver?.clientId ?? null,
      orderId,
      source: "meta_status",
      status: paid ? "paid" : failed ? "failed" : String(txn?.status ?? s.status ?? "pending"),
      transactionId: txn?.id ?? null,
      utr,
      amount: parseMetaAmount(s.payment?.amount),
      currency: s.payment?.currency ?? null,
      note: note ?? (reference ? `Order ${reference}` : null),
      raw: s,
    });
  if (!paid && !failed) {
    // pending / processing: the final update follows.
    console.warn("WhatsApp payment not completed yet", JSON.stringify(s));
    await logEvent(null);
    return;
  }
  // The order must belong to the business whose number received the payment.
  let order = reference
    ? await db.order.findFirst({
        // A number Thabaal doesn't know only reaches businesses without numbers of their own (like customers above),
        // so another business's order reference is never paid from it.
        where: { ...orderWhereRef(reference), ...(receiver ? { clientId: receiver.clientId } : { client: { numbers: { none: {} } } }) },
        select: { id: true, number: true, ref: true, total: true, currency: true },
      })
    : null;
  if (!order && s.recipient_id) {
    const cust = await db.customer.findFirst({ where: { phone: s.recipient_id, ...customers }, select: { id: true } });
    if (cust) {
      order = await db.order.findFirst({
        where: { customerId: cust.id, paidAt: null, status: { in: ["NEW", "CONFIRMED"] }, paymentRequestedAt: { not: null } },
        orderBy: [{ paymentRequestedAt: "desc" }, { createdAt: "desc" }],
        select: { id: true, number: true, ref: true, total: true, currency: true },
      });
    }
  }
  await logEvent(order?.id ?? null, order ? undefined : `No matching order for ${reference ?? "this payment"}`);
  if (!order) return;
  if (failed) {
    const reason = txn?.error?.reason ?? txn?.error?.message ?? s.errors?.[0]?.error_data?.details ?? s.errors?.[0]?.title ?? "The UPI payment didn't go through";
    await recordPaymentFailure(order.id, String(reason));
    return;
  }
  if (utr) await db.order.updateMany({ where: { id: order.id, paymentUtr: null }, data: { paymentUtr: utr } }).catch(() => {});
  // Meta sends the amount in paise-like units: value / offset (divisor 100) or value / 10^offset (exponent 2).
  const amount = parseMetaAmount(s.payment?.amount);
  if (amount != null && !(amount > 0)) {
    await recordPaymentClaim(order.id, "WhatsApp reported a payment of ₹0. Check your UPI app before packing.").catch(() => {});
    return;
  }
  if (!signed) {
    await recordPaymentClaim(order.id, UNVERIFIED_NOTE, txn?.id ?? null).catch(() => {});
    return;
  }
  // A payment in another currency is never counted as this order's money; staff check it.
  const currency = s.payment?.currency;
  if (currency && currency.toUpperCase() !== order.currency.toUpperCase()) {
    await recordPaymentClaim(order.id, `WhatsApp reported a payment in ${currency.toUpperCase()}, but the order is in ${order.currency}. Check your UPI app before packing.`, txn?.id ?? null).catch(() => {});
    return;
  }
  // confirmPayment keeps a smaller amount as a part payment, so the order is only "Paid" when the full total arrived.
  // Meta's details sometimes carry the payer's UPI ID or app: kept when they do; otherwise it was WhatsApp's own pay.
  const app = detectPaymentApp(JSON.stringify(s.payment ?? {})) ?? "whatsapp";
  await confirmPayment(order.id, txn?.id ?? s.id ?? null, { method: "upi_whatsapp", source: "meta", amount, utr, app });
}



const NEGATIVE_PAY_RE = /\b(not\s+paid|haven'?t\s+paid|didn'?t\s+pay|how\s+to\s+pay|will\s+pay|pay\s+later|failed|pending|error|issue|problem|unable|can'?t\s+pay|cannot\s+pay)\b/i;
const POSITIVE_PAY_RE = /\b(paid|payment\s+(done|sent|completed|successful|success)|gpay\s+done|phonepe\s+done|paytm\s+done|upi\s+(done|paid|sent)|money\s+sent|amount\s+(sent|paid))\b/i;
const UTR_RE = /\b(\d{12})\b/;
const COD_ASK_RE = /\b(cod|cash\s+on\s+delivery|pay\s+(by|in|with)\s+cash|cash\s+payment|pay\s+on\s+delivery)\b/i;
const NO_COD_RE = /\b(no|not|don'?t|without)\s+(cod|cash)\b/i;

/**
 * Detects when an inbound WhatsApp message represents a completed UPI payment (from WhatsApp's native
 * "Pay now" bubble across any UPI app, or an explicit GPay/PhonePe/Paytm UTR/confirmation text, or a payment screenshot).
 */
async function detectAndApplyUpiPayment(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  m: Record<string, any>,
  phoneNumberId: string | undefined,
  base: { text: string; kind: "text" | "button" | "media" | "order"; media?: { id: string; type: string } },
  signed: boolean,
): Promise<{ text: string; kind: "text" | "button" | "media" | "order"; media?: { id: string; type: string }; handledAsPayment: boolean }> {
  if (!m.from || m.type === "order") return { ...base, handledAsPayment: false };

  const { customers } = await receivingNumber(phoneNumberId);
  const cust = await db.customer.findFirst({
    where: { phone: m.from, ...customers },
    select: {
      id: true,
      clientId: true,
      orders: {
        where: { paidAt: null, status: { in: ["NEW", "CONFIRMED"] } },
        // The order last asked for payment first (orders never asked come after, newest first). Postgres puts empty
        // dates first in a descending sort, so without nulls: "last" an unrequested order would win.
        orderBy: [{ paymentRequestedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
        take: 5,
        select: { id: true, clientId: true, number: true, ref: true, total: true, currency: true, paymentRequestedAt: true, createdAt: true },
      },
    },
  });
  if (!cust || !cust.orders.length) return { ...base, handledAsPayment: false };

  // 1. Try matching the exact order via payment.reference_id, context message ID, or an order number in the text
  let targetOrder = cust.orders[0];
  const explicitRef = m.payment?.reference_id ?? ORDER_REF_RE.exec(base.text)?.[1];
  if (explicitRef) {
    const matched = cust.orders.find((o) => orderRef(o).toUpperCase() === String(explicitRef).toUpperCase());
    if (matched) {
      targetOrder = matched;
    } else {
      const oldCancelled = await db.order.findFirst({
        where: { customerId: cust.id, ...orderWhereRef(String(explicitRef)), status: "CANCELLED" },
        select: { id: true, number: true, ref: true },
      });
      if (oldCancelled && cust.orders.length > 0) {
        console.log(`Payment referenced superseded cart ${orderRef(oldCancelled)}, auto-routing to active cart ${orderRef(cust.orders[0])}`);
        targetOrder = cust.orders[0];
      }
    }
  } else if (m.context?.id) {
    const ctxMsg = await db.message.findUnique({ where: { waMessageId: String(m.context.id) }, select: { body: true } });
    const ctxRef = ctxMsg?.body ? ORDER_REF_RE.exec(ctxMsg.body)?.[1] : null;
    if (ctxRef) {
      const matched = cust.orders.find((o) => orderRef(o).toUpperCase() === ctxRef.toUpperCase());
      if (matched) targetOrder = matched;
    }
  }

  const ref = orderRef(targetOrder);
  const totalFormatted = money(targetOrder.total, targetOrder.currency);
  const hasRecentPaymentRequest =
    Boolean(targetOrder.paymentRequestedAt) &&
    Date.now() - targetOrder.paymentRequestedAt!.getTime() < 7 * 86_400_000;

  // Path A: Native WhatsApp UPI payment bubble (triggered when customer pays via GPay/PhonePe/Paytm/WhatsApp Pay from "Pay now" button).
  // With a direct merchant_vpa (UPI Intent), Meta Cloud API delivers the blue "Sent to <Merchant> · Completed" bubble in v.messages[]
  // as type "errors" or "unsupported" (131051) or "payment".
  const isNativePaymentBubble = m.type === "payment" || Boolean(m.payment) || m.interactive?.type === "payment";

  if (isNativePaymentBubble) {
    const txnId = m.payment?.transaction?.id ?? m.id ?? "WA-UPI";
    const amount = parseMetaAmount(m.payment?.amount);
    const bubbleUtr = findUtr(m);
    await logPaymentEvent({
      orderId: targetOrder.id,
      source: "meta_bubble",
      status: notSucceeded(m.payment?.transaction?.status) ? "failed" : amount != null && amount > 0 && signed ? "paid" : "claimed",
      transactionId: m.payment?.transaction?.id ?? null,
      utr: bubbleUtr,
      amount,
      currency: m.payment?.currency ?? null,
      raw: m,
    });
    if (bubbleUtr) await db.order.updateMany({ where: { id: targetOrder.id, paymentUtr: null }, data: { paymentUtr: bubbleUtr } }).catch(() => {});
    // Only a bubble that says how much was paid is recorded straight away (a smaller amount stays part paid);
    // without an amount, staff check the UPI app first, like any other "I paid".
    if (notSucceeded(m.payment?.transaction?.status)) {
      const reason = m.payment?.transaction?.error?.reason ?? m.payment?.transaction?.error?.message ?? `UPI payment ${m.payment.transaction.status}`;
      await recordPaymentFailure(targetOrder.id, String(reason)).catch(() => {});
      return { text: `UPI payment for ${ref} didn't go through (${reason})`, kind: "order", media: base.media, handledAsPayment: true };
    }
    if (!(amount != null && amount > 0) || !signed) {
      const note = signed ? `WhatsApp showed a completed UPI payment without the amount. Check your UPI app for ${totalFormatted}.` : UNVERIFIED_NOTE;
      await recordPaymentClaim(targetOrder.id, note, String(txnId)).catch(() => {});
      return { text: `UPI payment on WhatsApp for ${ref} (${totalFormatted}) · check the amount`, kind: "order", media: base.media, handledAsPayment: true };
    }
    const app = detectPaymentApp(JSON.stringify(m.payment ?? {})) ?? "whatsapp";
    await confirmPayment(targetOrder.id, String(txnId), { method: "upi_whatsapp", source: "meta", amount, utr: bubbleUtr, app }).catch((e) => console.error("Auto confirmPayment on UPI bubble failed", e));
    return {
      text: `UPI payment completed on WhatsApp (${money(amount, targetOrder.currency)} for ${ref})`,
      kind: "order",
      media: base.media,
      handledAsPayment: true,
    };
  }

  // A bubble WhatsApp can't show us (often "Sent to <shop> · Completed" from a UPI app) right after a pay link:
  // likely a payment, but nothing proves it, so staff verify it against the UPI app before packing.
  if ((m.type === "errors" || m.type === "unsupported") && hasRecentPaymentRequest) {
    await recordPaymentClaim(targetOrder.id, "WhatsApp showed a payment message we can't read. Check your UPI app for this amount.").catch(() => {});
    return { text: `Possible UPI payment for ${ref} (${totalFormatted}) · check and verify`, kind: "order", media: base.media, handledAsPayment: true };
  }

  // The customer asks to pay cash on delivery: set it on the order and send 1-click confirmation prompt. Not when the shop
  // takes orders on its main number (orders elsewhere): that reply tells them where to order, nothing is confirmed here.
  if (m.type === "text" && COD_ASK_RE.test(base.text) && !NO_COD_RE.test(base.text) && !(await ordersElsewhere(cust.clientId))) {
    // Payment settings › Cash on delivery: off, over the limit or outside the allowed areas → a polite no.
    const asked = await db.order.findUnique({ where: { id: targetOrder.id }, select: { total: true, clientId: true, customer: true, paymentRequestedAt: true } });
    const blocked = asked ? codBlocked((await paySettingsFor(asked.clientId)).settings, asked.total, asked.customer) : null;
    if (asked && blocked) {
      // The payment link may not have gone yet (e.g. we're still waiting for the delivery address).
      const how = asked.paymentRequestedAt ? "Please pay using the payment link we sent, and we will pack it right away." : "You can pay online: the payment link comes with your order details.";
      await textInWindow(asked.customer, `Sorry, cash on delivery isn't available for order ${ref}. ${how}`, "COD not available").catch(() => false);
      return { text: `${base.text} · Asked for cash on delivery on ${ref}; not allowed (${blocked})`, kind: base.kind, media: base.media, handledAsPayment: false };
    }
    await db.order.updateMany({ where: { id: targetOrder.id, paymentMethod: null }, data: { paymentMethod: "cod" } });
    // Typed "COD" works like the Cash on delivery button: confirmed now, or right after the address if we're waiting for it.
    const waitingAddress = await db.order.findFirst({ where: { id: targetOrder.id, addressAskedAt: { not: null }, addressConfirmedAt: null }, select: { id: true } });
    if (waitingAddress && asked) await textInWindow(asked.customer, "Sure, cash on delivery it is. Please share your delivery address and we'll confirm your order.", "COD noted").catch(() => false);
    else await confirmCod(targetOrder.id).catch((e) => console.error("COD confirm failed", e));
    return { text: `${base.text} · Chose cash on delivery on ${ref}`, kind: base.kind, media: base.media, handledAsPayment: false };
  }

  // Path B: Customer paid via external UPI app (GPay / PhonePe / Paytm / BHIM) and sent UTR or explicit payment confirmation text.
  if (m.type === "text" && hasRecentPaymentRequest && !NEGATIVE_PAY_RE.test(base.text)) {
    const utrMatch = UTR_RE.exec(base.text);
    const isExplicitPaidText = POSITIVE_PAY_RE.test(base.text) || Boolean(utrMatch && /\b(utr|ref|upi|txn|paid|sent|done)\b/i.test(base.text));
    if (isExplicitPaidText) {
      // Anyone can type "paid" or 12 digits, so nothing here marks the order paid: staff check the UPI app or
      // bank (the reference makes that quick) and confirm with one tap, and the order isn't packed until then.
      if (utrMatch) {
        const dupOrder = await db.order.findFirst({
          where: {
            clientId: targetOrder.clientId,
            OR: [
              { paymentUtr: utrMatch[1] },
              { paymentTxnId: { contains: utrMatch[1] } },
              { paymentClaimNote: { contains: utrMatch[1] } },
            ],
            id: { not: targetOrder.id },
          },
          select: { id: true, number: true, ref: true, customer: { select: { name: true } } },
        });

        if (dupOrder) {
          const dupRef = orderRef(dupOrder);
          await recordPaymentClaim(
            targetOrder.id,
            `⚠️ DUPLICATE UTR ALERT: ${utrMatch[1]} was already claimed for ${dupRef} (${dupOrder.customer.name})! Check bank carefully.`,
            `DUP-${utrMatch[1]}`,
          ).catch(() => {});
          return {
            text: `${base.text} · ⚠️ DUPLICATE UPI ref ${utrMatch[1]} (already used on ${dupRef}) · inspect`,
            kind: "order",
            media: base.media,
            handledAsPayment: true,
          };
        }

        await recordPaymentClaim(targetOrder.id, `UPI reference ${utrMatch[1]} sent by the customer`, `UTR-${utrMatch[1]}`).catch(() => {});
        await logPaymentEvent({ orderId: targetOrder.id, source: "customer_text", status: "claimed", utr: utrMatch[1], note: base.text.slice(0, 300) });
        return { text: `${base.text} · Says paid ${ref} (${totalFormatted}), UPI ref ${utrMatch[1]} · check`, kind: "order", media: base.media, handledAsPayment: true };
      }
      await recordPaymentClaim(targetOrder.id, `Customer wrote: "${base.text.slice(0, 200)}"`).catch(() => {});
      return { text: `${base.text} · Says paid for ${ref} (${totalFormatted}) · verify`, kind: "order", media: base.media, handledAsPayment: true };
    }
  }

  // Path C: Customer sent a Photo screenshot right after a UPI payment request.
  if (m.type === "image" && hasRecentPaymentRequest) {
    const caption = m.image?.caption?.trim();
    // A caption saying "paid" or carrying a 12-digit UTR: flag it with the reference for staff to check.
    if (caption && !NEGATIVE_PAY_RE.test(caption) && (POSITIVE_PAY_RE.test(caption) || UTR_RE.test(caption))) {
      const utrMatch = UTR_RE.exec(caption);
      let isDup = false;
      let dupRefStr = "";
      if (utrMatch) {
        const dupOrder = await db.order.findFirst({
          where: {
            clientId: targetOrder.clientId,
            OR: [
              { paymentUtr: utrMatch[1] },
              { paymentTxnId: { contains: utrMatch[1] } },
              { paymentClaimNote: { contains: utrMatch[1] } },
            ],
            id: { not: targetOrder.id },
          },
          select: { id: true, number: true, ref: true, customer: { select: { name: true } } },
        });
        if (dupOrder) {
          isDup = true;
          dupRefStr = orderRef(dupOrder);
        }
      }

      await recordPaymentClaim(
        targetOrder.id,
        isDup
          ? `⚠️ DUPLICATE UTR ALERT: Screenshot shows ${utrMatch![1]} already used on ${dupRefStr}! Check bank.`
          : utrMatch
            ? `Payment screenshot with UPI reference ${utrMatch[1]}`
            : `Payment screenshot: "${caption.slice(0, 200)}"`,
        utrMatch ? (isDup ? `DUP-${utrMatch[1]}` : `UTR-${utrMatch[1]}`) : null,
      ).catch(() => {});
      await logPaymentEvent({ orderId: targetOrder.id, source: "screenshot", status: isDup ? "duplicate" : "claimed", utr: utrMatch && !isDup ? utrMatch[1] : null, note: caption.slice(0, 300) });
      return {
        text: isDup
          ? `⚠️ DUPLICATE UPI screenshot (${totalFormatted} for ${ref}, ref ${utrMatch![1]} used on ${dupRefStr})`
          : `UPI payment screenshot (${totalFormatted} for ${ref}): ${caption}`,
        kind: "media",
        media: base.media,
        handledAsPayment: true,
      };
    }
    await recordPaymentClaim(targetOrder.id, caption ? `Photo after the pay link: "${caption.slice(0, 200)}"` : "Photo sent after the pay link (maybe a payment screenshot)").catch(() => {});
    return {
      text: caption
        ? `Payment screenshot for ${ref} (${totalFormatted}): ${caption}`
        : `[Payment screenshot / Photo for ${ref} (${totalFormatted})]`,
      kind: "media",
      media: base.media,
      handledAsPayment: false,
    };
  }

  return { ...base, handledAsPayment: false };
}

/** STOP only opts out of the business whose number received it. */
async function optOut(phone: string, phoneNumberId?: string) {
  const { customers } = await receivingNumber(phoneNumberId);
  const matched = await db.customer.findMany({ where: { phone, ...customers } });
  for (const c of matched) {
    if (!c.optedOut) {
      const client = await db.client.findUnique({ where: { id: c.clientId }, select: { name: true } });
      const shopTitle = client?.name ?? "our business";
      const confirmMsg = `You have been successfully unsubscribed from marketing offers from ${shopTitle}. You may still receive necessary service or order updates. Reply START at any time to resubscribe.\n\n${shopTitle} விளம்பரச் செய்திகளிலிருந்து நீங்கள் விலகியுள்ளீர்கள். அத்தியாவசிய சேவை அல்லது ஆர்டர் தகவல்கள் மட்டும் வரலாம். மீண்டும் பெற START என அனுப்பவும்.`;
      await textInWindow(c, confirmMsg, "Offers stopped").catch(() => false);
    }
    // Shared atomic coordination with dispatch claim via Customer row lock
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${c.id} FOR UPDATE`;
      await tx.customer.update({
        where: { id: c.id },
        data: { optedOut: true, optInAt: null, optInSource: null },
      });
      // Safely suppress pending marketing messages without deleting history or non-marketing messages.
      // Excludes messages already claimed into external SUBMITTING flight.
      await tx.message.updateMany({
        where: {
          customerId: c.id,
          status: "QUEUED",
          OR: [{ error: null }, { error: { not: "SUBMITTING" } }],
          template: { is: { category: "MARKETING" } },
          run: { is: { campaign: { is: { clientId: c.clientId } } } },
        },
        data: {
          status: "SKIPPED",
          error: "MARKETING_OPT_OUT_BEFORE_DISPATCH",
          errorCode: null,
        },
      });
    }).catch(() => {});
  }
}

type CallEvent = { id: string; from?: string; to?: string; event?: string; direction?: string; status?: string; duration?: number; session?: { sdp?: string; sdp_type?: string } };
type CallStatusUpdate = { id: string; type?: string; status?: string };

/** A customer calling one of our numbers: "connect" rings the portal, "terminate" ends it. */
async function applyCall(c: CallEvent, v: { metadata?: { phone_number_id?: string }; contacts?: { wa_id?: string; profile?: { name?: string } }[] }) {
  // A call we placed: the customer picked up and this carries their SDP answer for the dialling browser.
  if (c.event === "connect" && (c.session?.sdp_type === "answer" || c.direction === "BUSINESS_INITIATED")) {
    await db.call.upsert({
      where: { waCallId: c.id },
      update: { answerSdp: c.session?.sdp, status: "ANSWERED", answeredAt: new Date() },
      create: { waCallId: c.id, direction: "OUTGOING", fromPhone: c.to ?? "", answerSdp: c.session?.sdp, status: "ANSWERED", answeredAt: new Date() },
    });
  } else if (c.event === "connect" && c.from) {
    const { number, customers } = await receivingNumber(v.metadata?.phone_number_id);
    const customer = await db.customer.findFirst({ where: { phone: c.from, ...customers }, select: { id: true, clientId: true } });
    const callerName = v.contacts?.find((x) => x.wa_id === c.from)?.profile?.name ?? null;
    await db.call.upsert({
      where: { waCallId: c.id },
      update: {},
      create: {
        waCallId: c.id,
        senderId: number?.id,
        clientId: number?.clientId ?? customer?.clientId,
        customerId: customer?.id,
        fromPhone: c.from,
        callerName,
        offerSdp: c.session?.sdp,
      },
    });
  } else if (c.event === "terminate") {
    const call = await db.call.findUnique({ where: { waCallId: c.id }, select: { id: true, status: true } });
    if (!call) return;
    await db.call.update({
      where: { id: call.id },
      data: {
        status: call.status === "RINGING" ? "MISSED" : call.status === "REJECTED" ? "REJECTED" : "ENDED",
        endedAt: new Date(),
        duration: c.duration ?? null,
        offerSdp: null,
      },
    });
  }
}

/** Progress of a call we placed: ringing, accepted or declined by the customer. */
async function applyCallStatus(s: CallStatusUpdate) {
  const status = s.status?.toUpperCase();
  if (status === "REJECTED")
    await db.call.updateMany({ where: { waCallId: s.id, status: { in: ["RINGING", "ANSWERED"] } }, data: { status: "REJECTED", endedAt: new Date() } });
}

/** The customer's answer to "may we call you?"; Meta says until when the permission lasts. */
async function applyCallPermission(phone: string, phoneNumberId: string | undefined, reply: { response?: string; expiration_timestamp?: number | string }) {
  const { customers } = await receivingNumber(phoneNumberId);
  const until = reply.response === "accept"
    ? new Date(reply.expiration_timestamp ? Number(reply.expiration_timestamp) * 1000 : Date.now() + 7 * 86_400_000)
    : null;
  await db.customer.updateMany({ where: { phone, ...customers }, data: { callAllowedUntil: until } });
}

async function loadOrderForButton(orderId: string) {
  return db.order.findUnique({
    where: { id: orderId },
    include: { customer: { include: { client: true } } },
  });
}

export async function POST(req: NextRequest) {
  const raw = await req.text();
  const sigResult = await checkMultiAppSignature(raw, req.headers.get("x-hub-signature-256"));
  if (
    sigResult.status === "invalid" ||
    (sigResult.status === "unchecked" &&
      process.env.NODE_ENV === "production" &&
      process.env.ALLOW_UNVERIFIED_WEBHOOKS !== "true")
  ) {
    return new NextResponse("Invalid signature", { status: 401 });
  }
  const signed = sigResult.status === "signed";
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new NextResponse("Bad request", { status: 400 });
  }

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      if (change.field === "messages") {
        for (const s of v.statuses ?? []) {
          await (s.type === "payment" || Boolean(s.payment)
            ? applyPayment(s, v.metadata?.phone_number_id, signed)
            : applyStatus(s));
        }
        for (const m of v.messages ?? []) {
          // Meta retries webhooks for days: a message already handled (or being handled) is not handled again.
          const inboundId = m.id ? String(m.id) : "";
          // This message's memo. While the claim is written, the reads every answer needs start in it: the number it
          // came in on, the portal settings, and that business's payment settings (reads only; unused if a duplicate).
          const inMemo = newMemo();
          void inMemo(async () => {
            getSettings().catch(() => null);
            const { number } = await receivingNumber(v.metadata?.phone_number_id);
            if (number?.clientId) await paySettingsFor(number.clientId);
          }).catch(() => null);
          if (inboundId && (await claimInbound(inboundId, null, new Date(), m.type ? String(m.type) : null)) === "duplicate") continue;
          // One message at a time, each with its own memo: the settings, the number to answer from and the shop's
          // details are read once while it is answered (lib/request-memo.ts), not again for every step. If handling
          // fails, the claim is dropped so Meta's retry handles the message again.
          try {
          await inMemo(async () => {
            const base = metaReplyContent(m);
            const phoneNumberId = v.metadata?.phone_number_id;
            const { text: payText, kind, media, handledAsPayment } = await detectAndApplyUpiPayment(m, phoneNumberId, base, signed);
            let text = payText;
            let voiceTranscript: string | null = null;
            let voiceClassification: "PUBLIC_BUSINESS" | "GENERAL" | "SENSITIVE" | null = null;
            if (m.type === "audio" && m.audio?.id && signed && !handledAsPayment) {
              const { number } = await receivingNumber(phoneNumberId).catch(() => ({ number: null }));
              if (number?.clientId) {
                const stt = await resolveAndTranscribeVoiceNote({
                  clientId: number.clientId,
                  phoneNumberId,
                  sourceMessageId: inboundId || String(m.id || ""),
                  mediaId: String(m.audio.id),
                  mimeType: m.audio.mime_type ? String(m.audio.mime_type) : null,
                }).catch(() => ({ ok: false as const, reason: "stt_error" }));
                if (stt.ok) {
                  voiceTranscript = stt.result.text;
                  voiceClassification = stt.result.classification;
                  // Keep raw audio playable cleanly while attaching verified transcript for staff/bot audit
                  text = `[Voice Note]: ${stt.result.text}`;
                }
              }
            }
            if (m.interactive?.type === "call_permission_reply") await applyCallPermission(m.from, phoneNumberId, m.interactive.call_permission_reply ?? {});
            // "JOIN van" from an opt-in QR code or link: add them as an opted-in customer first.
            const join = JOIN_RE.exec(text);
            if (join) {
              const profileName = v.contacts?.find((c: { wa_id?: string }) => c.wa_id === m.from)?.profile?.name;
              await joinFromWhatsApp({ phone: m.from, profileName, source: join[1], phoneNumberId }).catch((e) => console.error("Could not add joining customer", e));
            }
            const profileName = v.contacts?.find((c: { wa_id?: string }) => c.wa_id === m.from)?.profile?.name ?? null;
            const customer = await recordReply({
              phone: m.from,
              text,
              kind,
              media,
              waMessageId: m.id,
              contextId: m.context?.id ? String(m.context.id) : null,
              phoneNumberId,
              at: m.timestamp ? new Date(Number(m.timestamp) * 1000) : undefined,
              profileName,
              referral: m.referral
                ? {
                    source_type: m.referral.source_type,
                    source_id: m.referral.source_id,
                    headline: m.referral.headline,
                    ctwa_clid: m.referral.ctwa_clid,
                  }
                : undefined,
            });
            const clientName = customer?.client?.name || "Thabaal";
            // Global Chats master toggle: stops ALL automatic chat replies across every WhatsApp number for this business.
            // Inbound replies and STOP opt-outs are still saved so staff can answer manually and stay compliant.
            const autoReplyOff = customer
              ? isAutoReplyOff(
                  (await db.client.findUnique({ where: { id: customer.clientId }, select: { automationMode: true } }))
                    ?.automationMode,
                )
              : false;

            // An answer to our "may we call you?" prompt is saved above (applyCallPermission); it isn't a campaign button,
            // so it gets no catalogue or "please call" reply.
            if (m.interactive?.type === "call_permission_reply") return;

            // A tapped template button the business mapped to an action (lib/engine/buttons.ts): in engine mode that
            // action answers instead of the built-in replies; in legacy and shadow modes nothing changes here.
            const inboundActionVal = m.button?.payload ?? m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? null;
            const isFlowBtn = typeof inboundActionVal === "string" && Boolean(parseFlowPayload(inboundActionVal));
            if (customer && !autoReplyOff && kind === "button" && !handledAsPayment && !isFlowBtn && (await handleButtonTap(customer, m, { inboundId, phoneNumberId, signed }).catch((e) => (console.error("Button action failed", e), false)))) return;

            // The shop takes orders and payments on its main number (Payment settings › How orders work): no carts,
            // payments or order replies here; the customer is told to call it (with the price list when asked) or gets a
            // "Chat to Order" button. STOP still works.
            const mainNumber = customer && !handledAsPayment ? await ordersElsewhere(customer.clientId) : null;
            if (customer && mainNumber) {
              if (OPT_OUT.test(text)) {
                await optOut(m.from, phoneNumberId);
                return;
              }
              await noteSource(customer.id, m, text).catch(() => {});
              const contactName = v.contacts?.find((c: { wa_id?: string }) => c.wa_id === m.from)?.profile?.name;
              pushToGoogleSheet(customer.clientId, "NEW_CHAT", { phone: m.from, name: customer.name || contactName || "", message: text, source: "Inbound WhatsApp", client: clientName });
              if (!autoReplyOff) {
                await replyOrdersElsewhere(customer, m, mainNumber, text).catch((e) => console.error("Orders-elsewhere reply failed", e));
              }
              return;
            }

            // "cancel" while an order is open is about that order, not about stopping messages.
            const cancelHandled = customer && m.type === "text" ? await handleCancelRequest(customer, text).catch((e) => (console.error("Cancel request failed", e), false)) : false;
            if (!cancelHandled && OPT_OUT.test(text)) await optOut(m.from, phoneNumberId);
            if (customer) await noteSource(customer.id, m, text).catch(() => {});

            let handledByOrderButton = cancelHandled;
            if (kind === "button") {
              const contactName = v.contacts?.find((c: { wa_id?: string }) => c.wa_id === m.from)?.profile?.name;
              const actionVal = m.button?.payload ?? m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? text;
              pushToGoogleSheet(customer?.clientId, "BUTTON_CLICK", {
                phone: m.from,
                name: customer?.name || contactName || "",
                campaign: "WhatsApp Portal",
                buttonText: text,
                actionValue: actionVal,
                client: clientName,
              });

              // Delivery address step: "Yes, deliver here" / one of their saved addresses / "New address" (lib/delivery-address.ts)
              if (typeof actionVal === "string" && customer && /^addr_(ok|new|pick):/.test(actionVal)) {
                handledByOrderButton = true;
                const [kind, orderId, key] = actionVal.split(":");
                await (kind === "addr_new" ? askNewAddress(orderId, customer.id) : confirmSavedAddress(orderId, customer.id, kind === "addr_pick" ? key : undefined)).catch((e) => console.error("Address button failed", e));
              }

              // The order assistant's buttons: add to order / separate, cancel yes/no, delivered feedback, reorder, stop offers.
              if (typeof actionVal === "string" && customer && !handledByOrderButton) {
                if (await handleAssistantButton(customer, actionVal, text, m.id).catch((e) => (console.error("Assistant button failed", e), false))) handledByOrderButton = true;
              }

              // 1-Click Payment Choice Flow (pay_online / pay_cod)
              if (typeof actionVal === "string" && (actionVal.startsWith("pay_online:") || actionVal.startsWith("pay_cod:"))) {
                handledByOrderButton = true;
                const isOnline = actionVal.startsWith("pay_online:");
                const orderId = actionVal.slice(isOnline ? 11 : 8);
                const order = await loadOrderForButton(orderId);
                const mine = Boolean(order && customer && order.customerId === customer.id);
                if (order && mine) {
                  const ref = orderRef(order);
                  if (order.status === "CANCELLED") {
                    await textInWindow(
                      order.customer,
                      `This cart (${ref}) was replaced by your newer order, so nothing was changed. Please use the latest message.`,
                      "Payment choice (cancelled)",
                    ).catch(() => {});
                  } else if (order.paidAt || (order.paidAmount ?? 0) > 0 || order.packedAt || ["PAID", "DISPATCHED", "DELIVERED"].includes(order.status)) {
                    await textInWindow(
                      order.customer,
                      `Order ${ref} is already ${order.status === "DELIVERED" ? "delivered" : order.status === "DISPATCHED" ? "on its way" : order.packedAt ? "packed" : "paid"}, so nothing was changed. If you need help with it, reply here.`,
                      "Payment choice (no change)",
                    ).catch(() => {});
                  } else if (order.status === "CONFIRMED" && order.paymentMethod === "cod") {
                    if (!isOnline) {
                      await textInWindow(order.customer, `Your Cash on Delivery order ${ref} is already confirmed.`, "COD already confirmed").catch(() => {});
                    } else {
                      await textInWindow(order.customer, "Your order is already confirmed as Cash on Delivery. Reply here if you want to change it.", "COD already confirmed").catch(() => {});
                    }
                  } else if (isOnline) {
                    if (order.paymentMethod === "cod") await db.order.updateMany({ where: { id: order.id, paymentMethod: "cod", status: "NEW", paidAt: null }, data: { paymentMethod: null } });
                    const res = await sendPaymentRequestFor(order.id);
                    if (!res.ok) {
                      await db.order.update({ where: { id: order.id }, data: { paymentFailedAt: new Date(), paymentFailReason: `Payment link didn't go: ${res.message}`.slice(0, 200) } });
                      await textInWindow(order.customer, "Sorry, we couldn't create your payment link just now. Our team will send it to you shortly.", "Payment link problem").catch(() => {});
                      console.warn(`sendPaymentRequestFor failed for order ${order.id}: ${res.message}`);
                    }
                    pushOrderToSheet(order.id, "ORDER_UPDATE", "Customer chose online payment");
                  } else {
                    // pay_cod: re-check codBlocked
                    const pay = await paySettingsFor(order.clientId);
                    const blocked = codBlocked(pay.settings, order.total, order.customer);
                    if (blocked) {
                      await textInWindow(order.customer, `Sorry, cash on delivery isn't available for order ${ref}. Here is the payment link.`, "COD unavailable").catch(() => {});
                      await sendPaymentRequestFor(order.id);
                    } else {
                      await confirmCod(order.id);
                    }
                  }
                }
              }

              // 1-Click COD Confirmation Flow
              if (typeof actionVal === "string" && (actionVal.startsWith("cod_confirm:") || actionVal.startsWith("cod_cancel:"))) {
                handledByOrderButton = true;
                const isConfirm = actionVal.startsWith("cod_confirm:");
                const orderId = actionVal.slice(isConfirm ? 12 : 11);
                const order = await loadOrderForButton(orderId);
                // Only the customer the buttons were sent to, and only while the order still waits for this answer:
                // an old button pressed after payment, packing or dispatch must not move the order back or cancel it.
                const mine = Boolean(order && customer && order.customerId === customer.id);
                const settled = Boolean(order && (order.paidAt || (order.paidAmount ?? 0) > 0 || order.packedAt || ["PAID", "DISPATCHED", "DELIVERED"].includes(order.status)));
                const alreadyConfirmed = Boolean(order && isConfirm && order.status === "CONFIRMED" && order.paymentMethod === "cod");
                if (order && mine && order.status !== "CANCELLED" && settled) {
                  await textInWindow(
                    order.customer,
                    `Order ${orderRef(order)} is already ${order.status === "DELIVERED" ? "delivered" : order.status === "DISPATCHED" ? "on its way" : order.packedAt ? "packed" : "paid"}, so nothing was changed. If you need help with it, reply here.`,
                    "COD button (no change)",
                  ).catch(() => {});
                } else if (order && mine && order.status !== "CANCELLED" && !alreadyConfirmed) {
                  const ref = orderRef(order);
                  if (isConfirm) {
                    await confirmCod(order.id);
                  } else {
                    await db.order.update({
                      where: { id: order.id },
                      data: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: "Customer (tapped Cancel on WhatsApp)" },
                    });
                    pushOrderToSheet(order.id, "ORDER_UPDATE", "Customer cancelled COD");
                    await textInWindow(order.customer, `Your order ${ref} has been cancelled as requested. If you need any assistance or want to order later, feel free to message us anytime!`, "COD Cancelled").catch(() => {});
                    await updateOrderCard(order, "canceled", "Order cancelled").catch(() => {});
                  }
                }
              }
            } else if (m.type !== "order") {
              const contactName = v.contacts?.find((c: { wa_id?: string }) => c.wa_id === m.from)?.profile?.name;
              pushToGoogleSheet(customer?.clientId, "NEW_CHAT", {
                phone: m.from,
                name: customer?.name || contactName || "",
                message: text,
                source: join ? `Opt-in (${join[1]})` : handledAsPayment ? "UPI Payment" : "Inbound WhatsApp",
                client: clientName,
              });
            }

            // Check if nfm_reply carries a signed BotFlow flow_token before falling back to cart address matching.
            let verifiedFlowReply: {
              flowToken: string | null;
              responseJson: string;
              verifiedClientId: string | null;
              verifiedSessionId: string | null;
              verifiedNodeId: string | null;
            } | null = null;
            if (m.interactive?.nfm_reply?.response_json) {
              try {
                const parsedNfm = JSON.parse(m.interactive.nfm_reply.response_json) as { flow_token?: unknown };
                const rawToken = typeof parsedNfm?.flow_token === "string" ? parsedNfm.flow_token : null;
                const verifiedTok = rawToken ? verifyFlowSessionToken(rawToken) : null;
                if (verifiedTok && customer && verifiedTok.clientId === customer.clientId) {
                  verifiedFlowReply = {
                    flowToken: rawToken,
                    responseJson: m.interactive.nfm_reply.response_json,
                    verifiedClientId: verifiedTok.clientId,
                    verifiedSessionId: verifiedTok.sessionId,
                    verifiedNodeId: verifiedTok.nodeId,
                  };
                }
              } catch {}
            }

            // Check if customer currently sits inside a multi-step BotFlow prompt before matching cart address fallback.
            const activeConv =
              customer && !handledAsPayment && !handledByOrderButton && (!m.interactive?.nfm_reply || verifiedFlowReply != null)
                ? await db.conversation.findUnique({ where: { customerId: customer.id }, select: { activeNodeId: true, flowExpiresAt: true } }).catch(() => null)
                : null;
            const hasActiveFlowSession = Boolean(activeConv?.activeNodeId && (!activeConv.flowExpiresAt || activeConv.flowExpiresAt > new Date()));

            const tryHandleAddress = async () => {
              if (customer && !handledAsPayment && !handledByOrderButton && kind !== "button" && m.type !== "order") {
                if (await handleAddressReply(customer, m, text).catch((e) => (console.error("Address reply failed", e), false))) handledByOrderButton = true;
              }
            };

            // Native WhatsApp address form and non-flow address replies run before fallback prompts.
            if (!autoReplyOff && !hasActiveFlowSession) await tryHandleAddress();

            // Multi-tenant Chatbot Flow Engine + Tenant Knowledge lookup (respects off/legacy/shadow/engine mode & locks).
            const isSystemOrPayment = handledAsPayment || handledByOrderButton || m.type === "order" || m.type === "errors" || m.type === "unsupported" || m.type === "payment";
            if (customer && !autoReplyOff && !isSystemOrPayment) {
              const inboundMimeType = m.image?.mime_type ?? m.document?.mime_type ?? m.video?.mime_type ?? m.audio?.mime_type ?? undefined;
              const mediaWithMeta = media ? { id: media.id, type: media.type, ...(inboundMimeType ? { mimeType: inboundMimeType } : {}) } : null;
              const flowHandled = await runBotEngine(
                customer,
                {
                  kind: voiceTranscript && voiceClassification !== "SENSITIVE" ? "text" : kind,
                  rawType: m.type ? String(m.type) : null,
                  text: voiceTranscript ?? text,
                  voiceClassification,
                  buttonPayload: typeof inboundActionVal === "string" ? inboundActionVal : null,
                  media: mediaWithMeta,
                  location:
                    m.type === "location" && m.location && m.location.latitude != null && m.location.longitude != null
                      ? {
                          latitude: Number(m.location.latitude),
                          longitude: Number(m.location.longitude),
                          name: m.location.name ?? null,
                          address: m.location.address ?? null,
                        }
                      : null,
                  flowReply: verifiedFlowReply,
                  providerMessageId: inboundId,
                  providerTimestamp: m.timestamp ? Number(m.timestamp) || Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000),
                  referral: m.referral
                    ? {
                        source_type: m.referral.source_type ?? null,
                        source_id: m.referral.source_id ?? null,
                        headline: m.referral.headline ?? null,
                        ctwa_clid: m.referral.ctwa_clid ?? null,
                      }
                    : null,
                },
                { signed, phoneNumberId },
              ).catch((e) => (console.error("Flow engine failed", e), false));
              if (flowHandled) return;
            }

            if (!autoReplyOff && hasActiveFlowSession) await tryHandleAddress();

            const skipLegacyAssistant = autoReplyOff || handledAsPayment || handledByOrderButton || m.type === "order" || m.type === "errors" || m.type === "unsupported" || m.type === "payment";
            if (customer && !skipLegacyAssistant) {
              // What they asked for: prices, the catalogue, or a hello. An unknown campaign button counts as asking.
              const trigger = catalogueTrigger(text, kind) ?? (kind === "button" ? "asked" : null);
              // Their first message today is treated like a hello for the order's status (an open order is what they mean),
              // and whether staff are chatting with them: both read at once.
              const [firstToday, staff] = await Promise.all([trigger ? false : firstMessageToday(customer.id), staffActive(customer.id).catch(() => false)]);
              // The order assistant answers first (problems, a person, hours, delivery, payment, order status, reorder,
              // wrong number, closed hours, typed lists...); anything it doesn't know gets "our team will reply".
              const answered = await handleAssistantText(customer, m, text, kind, { greeting: trigger === "greeting" || firstToday, staff, trigger }).catch(
                (e) => (console.error("Assistant reply failed", e), false),
              );
              // A hello while staff are chatting gets no catalogue; asking for it always does.
              if (trigger && !answered && !(staff && trigger === "greeting"))
                await autoSendCatalogue(customer.id, trigger).catch((e) => console.error("Automatic catalogue reply failed", e));
            }
            if (customer && m.type === "order") {
              const order = await recordOrder(customer, m.id, m).catch((e) => (console.error("Could not save order", e), null));
              // A new cart: expire all previous unpaid carts & payment links, then send fresh "Review and pay"
              if (order) {
                // Earlier unconfirmed carts replaced, points, "add to your order?", then address and payment (lib/order-intake.ts).
                await afterNewOrder(order).catch((e) => console.error("New order steps failed", e));
                pushOrderToSheet(order.id, "NEW_ORDER");
              }
            }
          });
          } catch (e) {
            if (inboundId) await releaseInbound(inboundId, e);
            throw e;
          }
          // Handled: noted after the answer to Meta (only a retry, which a 200 never gets, would need it sooner).
          if (inboundId) safeAfter(() => markProcessed(inboundId).catch(() => {}));
        }
      } else if (change.field === "calls") {
        for (const c of v.calls ?? []) await applyCall(c, v);
        for (const st of v.statuses ?? []) await applyCallStatus(st);
      } else if (change.field === "phone_number_quality_update") {
        // Meta changed a number's quality or limit; scope to this WABA and match on digits.
        const digits = String(v.display_phone_number ?? "").replace(/\D/g, "");
        const wabaId = String(entry.id ?? "").trim();
        const numbers = digits
          ? await db.whatsAppNumber.findMany({
              where: wabaId ? { businessAccountId: wabaId } : undefined,
              include: { client: { select: { waToken: true } } },
            })
          : [];
        for (const n of numbers.filter((x) => x.displayPhone?.replace(/\D/g, "") === digits)) {
          if (v.current_limit) await db.whatsAppNumber.update({ where: { id: n.id }, data: { messagingTier: v.current_limit } });
          await refreshNumberStatus(n, n.client.waToken);
        }
      } else if (change.field === "message_template_status_update") {
        await db.template.updateMany({
          where: { metaId: String(v.message_template_id) },
          data: { status: mapMetaStatus(v.event), statusReason: v.reason && v.reason !== "NONE" ? v.reason : null, lastSyncedAt: new Date() },
        });
      } else if (change.field === "template_category_update") {
        // Meta re-categorised a template (often utility → marketing), which changes pricing and quiet-hours rules.
        const category = String(v.new_category ?? "").toUpperCase();
        if (["MARKETING", "UTILITY", "AUTHENTICATION"].includes(category))
          await db.template.updateMany({ where: { metaId: String(v.message_template_id) }, data: { category: category as never, lastSyncedAt: new Date() } });
      } else if (change.field === "message_template_quality_update") {
        await db.template.updateMany({
          where: { metaId: String(v.message_template_id) },
          data: { qualityScore: String(v.new_quality_score ?? "UNKNOWN").toUpperCase(), lastSyncedAt: new Date() },
        });
      } else if (change.field === "account_update" || change.field === "account_alerts") {
        // Restrictions, policy notices and verification results: persist for notifications and refresh numbers.
        console.warn(`WhatsApp ${change.field}`, JSON.stringify(v));
        const wabaId = String(entry.id ?? "");
        await recordMetaAccountAlert({ wabaId, field: change.field, value: v });
        // A business finished Meta's hosted sign-up: keep it for Thabaal to attach on the Requests page. Never throws.
        if (change.field === "account_update") await recordMetaSignup(entry.id, v);
        if (wabaId) {
          const numbers = await db.whatsAppNumber.findMany({
            where: { businessAccountId: wabaId },
            include: { client: { select: { waToken: true } } },
          });
          for (const n of numbers) {
            await refreshNumberStatus(n, n.client.waToken).catch(() => {});
          }
        }
      }
    }
  }
  // Campaigns due now (a start, the next batch, a limit that freed up) go out without waiting for the scheduler.
  safeAfter(() => kickCampaigns());
  return NextResponse.json({ ok: true });
}
