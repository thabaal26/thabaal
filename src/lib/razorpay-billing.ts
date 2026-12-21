import "server-only";
import { formatInTimeZone } from "date-fns-tz";
import { db } from "./db";
import { APP_TZ } from "./format";
import { CYCLE_NAMES, type BillingCycle, type PlanKey } from "./account-plans";
import { capturedPayment, orderSignatureOk, razorpayKeys, RazorpayError, rzp, subscriptionSignatureOk, type RzpPayment } from "./razorpay";
import { isCycle, isPlanKey, paidThrough, planDef, pricePaise, purchaseBlock } from "./subscription-core";
import { grantGatewayPeriod } from "./subscription";
import { loadPlanPrices } from "./plan-prices-server";
import { sendEmail } from "./email";
import { APP_ORIGIN } from "./app-host";
import type { AutoRenewView } from "@/app/dashboard/account/billing-types";

// Thabaal's own fees through Razorpay.
//
//  - Plan: a Razorpay Subscription per business (auto-renew). Every successful charge, from checkout or from the
//    subscription.charged webhook, records one verified plan period (lib/subscription.ts grantGatewayPeriod),
//    keyed by the Razorpay payment id so the same charge never grants twice.
//  - Wallet: a one-time Razorpay Order. A captured payment for exactly the order's amount adds a DONE recharge.
//  - Test (Thabaal admins only): the same flows for ₹1 that grant nothing, to check live keys and the webhook.
//
// Nothing here trusts the browser: amounts come from the server's prices, the business comes from the
// RazorpayRecord row made when the subscription or order was created, and every payment is re-read from
// Razorpay (and captured if needed) before anything is granted.

export type Result = { ok: boolean; message: string };
type Who = { clientId: string | null; name: string; canManage: boolean; isAdmin: boolean };

// 12 billing cycles (1 year for monthly, 3 years for quarterly, 5 years for yearly) ensures
// NPCI & issuing bank UPI AutoPay acceptance without triggering 10-year validity ceiling rejections.
const TOTAL_COUNT: Record<BillingCycle, number> = { m: 12, q: 12, y: 5 };
const INTERVAL: Record<BillingCycle, number> = { m: 1, q: 3, y: 12 };
const LIVE_SUB = ["authenticated", "active", "pending", "halted"];
export const TEST_PAISE = 100;
const MIN_RECHARGE = 100;
const MAX_RECHARGE = 500_000;

const keysOr = () => {
  const k = razorpayKeys();
  if (!k) throw new RazorpayError("Online payment isn't available right now. WhatsApp thabaal on 6379140626 and we will help you subscribe.", 500, "not_configured");
  return k;
};
const say = (e: unknown) => (e instanceof RazorpayError ? e.message : "Couldn't reach Razorpay. Try again in a minute.");
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const nowSec = () => Math.floor(Date.now() / 1000);

/** Tells Thabaal's inbox about something that needs a person (a failing auto-renew, a dispute). Never throws. */
async function alertThabaal(subject: string, clientId: string | null, rows: [string, string][]) {
  try {
    const client = clientId ? await db.client.findUnique({ where: { id: clientId }, select: { name: true } }) : null;
    await sendEmail({ subject, rows: [["Business", client?.name ?? (clientId ? clientId : "Thabaal (test)")], ...rows] });
  } catch (e) {
    console.error("razorpay alert email", e);
  }
}

/** Tells the business owner by email (best effort) that an auto-pay charge failed and how to keep things open. */
async function emailOwner(clientId: string | null, subject: string, intro: string) {
  if (!clientId) return;
  try {
    const owner = await db.user.findFirst({ where: { clientId, role: "CLIENT", access: "MANAGER" }, orderBy: { createdAt: "asc" }, select: { email: true } });
    if (!owner) return;
    await sendEmail({ to: owner.email, subject, intro, button: { label: "Open My account", url: `${APP_ORIGIN}/dashboard/account` }, rows: [] });
  } catch (e) {
    console.error("razorpay owner email", e);
  }
}

export type TenantPaymentSuccessInput = {
  clientId: string;
  amountPaise: number;
  paymentId: string;
  reference?: string | null;
  purpose: string;
  plan?: string | null;
  cycle?: string | null;
};

export async function getTenantNotificationEmail(clientId: string): Promise<{ email: string; clientName: string } | null> {
  if (!clientId) return null;
  const client = await db.client.findUnique({
    where: { id: clientId },
    select: { id: true, name: true, paySettings: true },
  });
  if (!client) return null;

  // 1. Explicit paymentNotificationEmail or officialEmail in paySettings
  const ps = client.paySettings && typeof client.paySettings === "object" && !Array.isArray(client.paySettings)
    ? (client.paySettings as Record<string, unknown>)
    : null;
  const configEmail = typeof ps?.paymentNotificationEmail === "string"
    ? ps.paymentNotificationEmail.trim().toLowerCase()
    : typeof ps?.officialEmail === "string"
    ? ps.officialEmail.trim().toLowerCase()
    : null;
  if (configEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configEmail)) {
    return { email: configEmail, clientName: client.name };
  }

  // 2. Client Manager user in User table
  const owner = await db.user.findFirst({
    where: { clientId, role: "CLIENT", access: "MANAGER" },
    orderBy: { createdAt: "asc" },
    select: { email: true },
  });
  if (owner?.email) {
    return { email: owner.email.trim().toLowerCase(), clientName: client.name };
  }

  // 3. Canonical fallback for Finforte tenant
  if (clientId === "c_finforte_001" || /finforte/i.test(client.name)) {
    return { email: "rathandeep@candbindia.com", clientName: client.name };
  }

  return null;
}

const notifiedPayments = new Set<string>();

export async function notifyTenantPaymentSuccess(input: TenantPaymentSuccessInput): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  try {
    if (!input.clientId || !input.paymentId) return { ok: false, error: "Missing clientId or paymentId" };

    const notifKey = `${input.clientId}:${input.paymentId}`;
    if (notifiedPayments.has(notifKey)) {
      return { ok: true, skipped: true };
    }

    const existingNotified = await db.razorpayRecord.findFirst({
      where: {
        paymentId: input.paymentId,
        note: { contains: `[paid_notified:${input.paymentId}]` },
      },
      select: { id: true },
    });
    if (existingNotified) {
      notifiedPayments.add(notifKey);
      return { ok: true, skipped: true };
    }

    const tenantInfo = await getTenantNotificationEmail(input.clientId);
    if (!tenantInfo?.email) {
      return { ok: false, error: "Recipient email not found for tenant" };
    }

    const now = new Date();
    const formattedAmount = `₹${(input.amountPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const formattedDate = formatInTimeZone(now, APP_TZ, "d MMM yyyy, h:mm a");

    let serviceName = input.purpose;
    if (input.plan) {
      const def = planDef(input.plan);
      serviceName = `${def?.n || input.plan} Plan${input.cycle ? ` (${input.cycle})` : ""}`;
    }

    const subject = `Payment Received: ${formattedAmount} for ${tenantInfo.clientName}`;
    const intro = `A payment of ${formattedAmount} has been successfully received and verified for ${tenantInfo.clientName}.`;

    const rows: [string, string][] = [
      ["Tenant", tenantInfo.clientName],
      ["Amount", formattedAmount],
      ["Payment ID / UTR", input.paymentId],
      ["Reference", input.reference || "-"],
      ["Service / Purpose", serviceName],
      ["Date & Time", formattedDate],
      ["Status", "Confirmed / Paid"],
    ];

    const emailRes = await sendEmail({
      to: tenantInfo.email,
      subject,
      intro,
      rows,
      button: { label: "Open My account", url: `${APP_ORIGIN}/dashboard/account` },
    });

    notifiedPayments.add(notifKey);
    await db.razorpayRecord.updateMany({
      where: { paymentId: input.paymentId },
      data: { note: `[paid_notified:${input.paymentId}]` },
    }).catch(() => {});

    return emailRes;
  } catch (e) {
    console.error("notifyTenantPaymentSuccess error:", e);
    return { ok: false, error: e instanceof Error ? e.message : "unknown error" };
  }
}

type RzpSubscription = {
  id: string;
  status: string;
  current_end?: number | null;
  charge_at?: number | null;
  start_at?: number | null;
  ended_at?: number | null;
  has_scheduled_changes?: boolean;
  change_scheduled_at?: number | null;
  plan_id?: string;
  total_count?: number;
  auth_attempts?: number;
  customer_id?: string | null;
  customer_contact?: string | null;
  customer_email?: string | null;
  short_url?: string;
  notes?: Record<string, string>;
};
type RzpOrder = { id: string; amount: number; status: string; attempts?: number };

/* ------------------------------------------------------------- test package */

/**
 * The ₹1 Razorpay test package is offered to one business at a time, for checking live payments from a real
 * client login. Set per business by a Thabaal admin (appearance.razorpayTest); until it is set, Thenan Oils has it.
 * Test payments never change the business's plan; the ₹1 wallet test adds a real ₹1 to its wallet.
 */
export function razorpayTestOn(c: { name: string; appearance: unknown }) {
  const a = c.appearance && typeof c.appearance === "object" && !Array.isArray(c.appearance) ? (c.appearance as Record<string, unknown>) : {};
  if (typeof a.razorpayTest === "boolean") return a.razorpayTest;
  return /thenan/i.test(c.name);
}

export async function testPackageFor(clientId: string | null) {
  if (!clientId) return false;
  const c = await db.client.findUnique({ where: { id: clientId }, select: { name: true, appearance: true } });
  return !!c && razorpayTestOn(c);
}

/** May this login run the ₹1 tests (Thabaal admins, or a manager of the business that has the test package)? */
async function canTest(who: Who) {
  if (who.isAdmin) return true;
  return who.canManage && (await testPackageFor(who.clientId));
}

/** The business's ₹1 test payments, newest first, for its account page. */
export async function testRecords(clientId: string) {
  return db.razorpayRecord.findMany({
    where: { clientId, OR: [{ purpose: "test" }, { purpose: "wallet", amountPaise: TEST_PAISE }] },
    orderBy: { createdAt: "desc" },
    take: 8,
    select: { id: true, kind: true, purpose: true, rzpId: true, status: true, amountPaise: true, paymentId: true, note: true, updatedAt: true },
  });
}

/* ----------------------------------------------------------------- plans */

type RzpPlan = { id: string; period: string; interval: number; item?: { amount?: number; currency?: string; active?: boolean; name?: string } };

/** A plan in the Razorpay account with this amount and billing frequency (Thabaal-named ones first), or null. */
async function findDashboardPlan(cycle: BillingCycle, amountPaise: number): Promise<string | null> {
  const months = INTERVAL[cycle];
  const matches: RzpPlan[] = [];
  for (let skip = 0; skip < 500; skip += 100) {
    const page = await rzp<{ items: RzpPlan[] }>("GET", `/plans?count=100&skip=${skip}`);
    for (const p of page.items ?? []) {
      const everyMonths = p.period === "monthly" ? p.interval : p.period === "yearly" ? p.interval * 12 : -1;
      if (everyMonths === months && p.item?.amount === amountPaise && (p.item?.currency ?? "INR") === "INR" && p.item?.active !== false) matches.push(p);
    }
    if ((page.items ?? []).length < 100) break;
  }
  const named = matches.find((p) => /thabaal/i.test(p.item?.name ?? ""));
  return (named ?? matches[0])?.id ?? null;
}

/** The Razorpay plan for a Thabaal plan, cycle and price, made once per key mode and reused. */
async function razorpayPlanId(plan: PlanKey | "test", cycle: BillingCycle, amountPaise: number) {
  const mode = keysOr().mode;
  const lookupKey = `${plan}-${cycle}-${amountPaise}-${mode}`;
  const found = await db.razorpayRecord.findFirst({ where: { kind: "plan_def", lookupKey }, select: { rzpId: true } });
  if (found) return found.rzpId;
  // Use a plan already made in the Razorpay Dashboard when one matches (same amount and billing frequency),
  // so subscriptions sit under Thabaal's own named plans instead of duplicates.
  const existing = await findDashboardPlan(cycle, amountPaise).catch((e) => {
    console.error("razorpay plan lookup", e);
    return null;
  });
  if (existing) {
    await db.razorpayRecord.create({
      data: { kind: "plan_def", rzpId: existing, purpose: plan === "test" ? "test" : "plan", plan, cycle, amountPaise, status: "ready", lookupKey, note: "From Razorpay Dashboard" },
    });
    return existing;
  }
  const name = plan === "test" ? "Thabaal live test" : `Thabaal ${planDef(plan)!.n}`;
  const created = await rzp<{ id: string }>("POST", "/plans", {
    period: "monthly",
    interval: INTERVAL[cycle],
    item: { name: `${name} · ${CYCLE_NAMES[cycle].en}`, amount: amountPaise, currency: "INR" },
    notes: { thabaal_plan: plan, cycle },
  });
  await db.razorpayRecord.create({
    data: { kind: "plan_def", rzpId: created.id, purpose: plan === "test" ? "test" : "plan", plan, cycle, amountPaise, status: "ready", lookupKey },
  });
  return created.id;
}

/* --------------------------------------------------------- subscriptions */

export type CheckoutStart =
  | { ok: false; message: string }
  | { ok: true; kind: "subscription" | "order"; id: string; keyId: string; amountPaise: number; label: string; startsLabel: string | null };

export type CheckoutContact = { name?: string; mobile?: string; email?: string };

async function ensureRazorpayCustomer(contact?: CheckoutContact): Promise<string | null> {
  if (!contact) return null;
  const digits = contact.mobile ? contact.mobile.replace(/[^\d]/g, "") : "";
  const cleanMobile = /^[6-9]\d{9}$/.test(digits) ? digits : (/^91[6-9]\d{9}$/.test(digits) ? digits.slice(2) : "");
  const cleanEmail = contact.email ? contact.email.trim().toLowerCase() : "";
  const cleanName = contact.name ? contact.name.trim().slice(0, 50) : "Thabaal Customer";

  if (!cleanMobile && !cleanEmail) return null;

  try {
    const payload: Record<string, unknown> = {
      name: cleanName || "Thabaal Customer",
      fail_existing: 0,
    };
    if (cleanMobile && cleanMobile.length === 10) {
      payload.contact = cleanMobile;
    }
    if (cleanEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      payload.email = cleanEmail;
    }
    const cust = await rzp<{ id: string }>("POST", "/customers", payload);
    return cust?.id || null;
  } catch (err) {
    console.warn("Could not create/fetch Razorpay customer for checkout:", err);
    return null;
  }
}

/**
 * Starts auto-renew for a plan: a Razorpay subscription the client authorises in checkout. If a paid period is
 * still running, the first charge waits until it ends, so paying early never overlaps a paid term.
 */
export async function startPlanSubscription(who: Who, plan: string, cycle: string, contact?: CheckoutContact, now = new Date()): Promise<CheckoutStart> {
  try {
    if (!who.clientId) return { ok: false, message: who.isAdmin ? "Pick a client in the sidebar first." : "Your login isn't linked to a business." };
    if (!who.canManage) return { ok: false, message: "Only the business owner or a manager can pay for the plan." };
    if (!isPlanKey(plan) || !isCycle(cycle)) return { ok: false, message: "Pick one of the plans and how long to pay for." };
    const k = keysOr();
    const clientId = who.clientId;
    const rows = await db.planPurchase.findMany({ where: { clientId }, orderBy: { createdAt: "asc" } });
    const block = purchaseBlock(rows, now);
    if (block) return { ok: false, message: block.message };

    // Today's price (Settings › Plans and prices). A running subscription keeps the amount it was made with.
    const amountPaise = pricePaise(plan, cycle, await loadPlanPrices());
    const label = `${planDef(plan)!.n} · ${CYCLE_NAMES[cycle].en}`;
    // At any amount: a business on an older price stays on it, it isn't moved to the new one by subscribing again.
    const same = await db.razorpayRecord.findFirst({
      where: { kind: "subscription", purpose: "plan", clientId, plan, cycle, status: { in: ["authenticated", "active"] } },
      select: { id: true },
    });
    if (same) return { ok: false, message: `You are already subscribed to ${label}. Auto-pay renews it by itself.` };

    const through = paidThrough(rows);
    const startAt = through && through.getTime() > now.getTime() + 10 * 60_000 ? Math.floor(through.getTime() / 1000) : null;
    const startsLabel = startAt ? formatInTimeZone(new Date(startAt * 1000), APP_TZ, "d MMM yyyy, h:mm a") : null;

    const planId = await razorpayPlanId(plan, cycle, amountPaise);

    // Reuse a checkout opened in the last 5 minutes ONLY IF pristine and strictly valid for authorization:
    // 1. Same clientId, plan, cycle, amountPaise
    // 2. Status is "created"
    // 3. No failure note recorded (note must be null)
    // 4. No paymentId recorded
    // 5. Provider state check: verify subscription in Razorpay has 0 auth attempts and matching plan & total_count
    const REUSE_WINDOW_MS = 5 * 60_000;
    const recent = await db.razorpayRecord.findFirst({
      where: {
        kind: "subscription",
        purpose: "plan",
        clientId,
        plan,
        cycle,
        amountPaise,
        status: "created",
        paymentId: null,
        note: null,
        createdAt: { gte: new Date(now.getTime() - REUSE_WINDOW_MS) },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, rzpId: true },
    });

    if (recent) {
      try {
        const providerSub = await rzp<RzpSubscription>("GET", `/subscriptions/${recent.rzpId}`);
        const hasContact = Boolean(contact?.mobile || contact?.email);
        const contactMatches = !hasContact || Boolean(providerSub.customer_id);

        const isPristine =
          providerSub.status === "created" &&
          (providerSub.auth_attempts ?? 0) === 0 &&
          (providerSub.total_count ?? 0) === TOTAL_COUNT[cycle] &&
          providerSub.plan_id === planId &&
          contactMatches;

        if (isPristine) {
          return { ok: true, kind: "subscription", id: recent.rzpId, keyId: k.keyId, amountPaise, label, startsLabel };
        } else {
          await db.razorpayRecord.update({
            where: { id: recent.id },
            data: { note: `Ineligible for reuse (provider status: ${providerSub.status}, auth_attempts: ${providerSub.auth_attempts ?? 0})` },
          });
        }
      } catch (checkErr) {
        console.warn("Could not verify candidate subscription for reuse:", recent.rzpId, checkErr);
      }
    }

    const customerId = await ensureRazorpayCustomer(contact);

    const sub = await rzp<RzpSubscription>("POST", "/subscriptions", {
      plan_id: planId,
      total_count: TOTAL_COUNT[cycle],
      quantity: 1,
      customer_notify: 1,
      ...(customerId ? { customer_id: customerId } : {}),
      ...(startAt ? { start_at: startAt } : {}),
      expire_by: nowSec() + 3 * 86_400,
      notes: { clientId, plan, cycle, purpose: "plan", ...(contact?.mobile ? { gpay_mobile: contact.mobile } : {}) },
    });
    await db.razorpayRecord.create({
      data: { kind: "subscription", rzpId: sub.id, purpose: "plan", clientId, plan, cycle, amountPaise, status: sub.status || "created", createdBy: who.name },
    });
    return { ok: true, kind: "subscription", id: sub.id, keyId: k.keyId, amountPaise, label, startsLabel };
  } catch (e) {
    console.error("razorpay startPlanSubscription", e);
    return { ok: false, message: say(e) };
  }
}

/**
 * Starts a one-time order for a plan (UPI / GPay / PhonePe / QR / Cards / Netbanking).
 * This creates a standard Razorpay Order without requiring recurring mandate setup,
 * ensuring 100% payment success even when customer banks reject UPI AutoPay.
 */
export async function startPlanOrder(who: Who, plan: string, cycle: string, contact?: CheckoutContact, now = new Date()): Promise<CheckoutStart> {
  try {
    if (!who.clientId) return { ok: false, message: who.isAdmin ? "Pick a client in the sidebar first." : "Your login isn't linked to a business." };
    if (!who.canManage) return { ok: false, message: "Only the business owner or a manager can pay for the plan." };
    if (!isPlanKey(plan) || !isCycle(cycle)) return { ok: false, message: "Pick one of the plans and how long to pay for." };
    const k = keysOr();
    const clientId = who.clientId;
    const rows = await db.planPurchase.findMany({ where: { clientId }, orderBy: { createdAt: "asc" } });
    const block = purchaseBlock(rows, now);
    if (block) return { ok: false, message: block.message };

    const amountPaise = pricePaise(plan, cycle, await loadPlanPrices());
    const label = `${planDef(plan)!.n} · ${CYCLE_NAMES[cycle].en} (One-time)`;

    // Check for a clean, unattempted order created in the last 2 minutes to prevent double-click duplication
    const ORDER_REUSE_MS = 2 * 60_000;
    const recentOrder = await db.razorpayRecord.findFirst({
      where: {
        kind: "order",
        purpose: "plan",
        clientId,
        plan,
        cycle,
        amountPaise,
        status: "created",
        paymentId: null,
        note: null,
        createdAt: { gte: new Date(now.getTime() - ORDER_REUSE_MS) },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true, rzpId: true },
    });

    if (recentOrder) {
      try {
        const providerOrder = await rzp<RzpOrder>("GET", `/orders/${recentOrder.rzpId}`);
        if (providerOrder.status === "created" && (providerOrder.attempts ?? 0) === 0) {
          return { ok: true, kind: "order", id: recentOrder.rzpId, keyId: k.keyId, amountPaise, label, startsLabel: null };
        } else {
          await db.razorpayRecord.update({
            where: { id: recentOrder.id },
            data: { note: `Ineligible for reuse (status: ${providerOrder.status}, attempts: ${providerOrder.attempts ?? 0})` },
          });
        }
      } catch (err) {
        console.warn("Could not verify candidate order for reuse:", recentOrder.rzpId, err);
      }
    }

    const customerId = await ensureRazorpayCustomer(contact);

    const order = await rzp<RzpOrder>("POST", "/orders", {
      amount: amountPaise,
      currency: "INR",
      receipt: `po-${Date.now().toString(36)}`,
      ...(customerId ? { customer_id: customerId } : {}),
      notes: { clientId, plan, cycle, purpose: "plan", ...(contact?.mobile ? { gpay_mobile: contact.mobile } : {}) },
    });

    await db.razorpayRecord.create({
      data: {
        kind: "order",
        rzpId: order.id,
        purpose: "plan",
        clientId,
        plan,
        cycle,
        amountPaise,
        status: "created",
        createdBy: who.name,
      },
    });

    return {
      ok: true,
      kind: "order",
      id: order.id,
      keyId: k.keyId,
      amountPaise,
      label,
      startsLabel: null,
    };
  } catch (e) {
    console.error("razorpay startPlanOrder", e);
    return { ok: false, message: say(e) };
  }
}

/**
 * Durable async cancellation queue for superseded subscriptions (Batch 3).
 * Written atomically inside DB flows without calling Razorpay synchronously during payment fulfillment.
 * State policy:
 * - active -> cycle_end (preserve already-paid period)
 * - created / authenticated / pending / halted -> immediate (stop upcoming/retry charges!)
 */
export async function queueSupersededSubscriptionsCancel(
  clientId: string | null,
  purpose: string,
  keepRef: string,
  reason = "Superseded by a newer payment",
  now = new Date(),
): Promise<number> {
  if (!clientId) return 0;
  const others = await db.razorpayRecord.findMany({
    where: {
      kind: "subscription",
      purpose,
      clientId,
      rzpId: { not: keepRef },
      status: { in: [...LIVE_SUB, "created"] },
      OR: [{ cancelStatus: null }, { cancelStatus: { notIn: ["CANCELLED"] } }],
    },
    select: { id: true, status: true },
  });
  let queued = 0;
  for (const o of others) {
    const cancelMode = o.status === "active" ? "cycle_end" : "immediate";
    const res = await db.razorpayRecord.updateMany({
      where: {
        id: o.id,
        OR: [{ cancelStatus: null }, { cancelStatus: { notIn: ["CANCEL_REQUESTED", "CANCELLED"] } }],
      },
      data: {
        cancelStatus: "CANCEL_REQUESTED",
        cancelMode,
        cancelReason: reason.slice(0, 200),
        cancelRequestedAt: now,
        cancelNextRetryAt: now,
        supersededByRef: keepRef.slice(0, 100),
      },
    });
    queued += res.count;
  }
  return queued;
}

/**
 * Processes durable Razorpay subscription cancellation intents outside payment transactions.
 * Reconciles CANCEL_UNKNOWN via GET before retrying cancel so timeouts never produce false states.
 */
export async function processPendingRazorpayCancellations(
  now = new Date(),
  limit = 10,
): Promise<{ checked: number; cancelled: number; retried: number; unknown: number }> {
  const due = await db.razorpayRecord.findMany({
    where: {
      kind: "subscription",
      cancelStatus: { in: ["CANCEL_REQUESTED", "RETRY_PENDING", "CANCEL_UNKNOWN"] },
      cancelAttempts: { lt: 8 },
      OR: [{ cancelNextRetryAt: null }, { cancelNextRetryAt: { lte: now } }],
    },
    orderBy: { cancelRequestedAt: "asc" },
    take: Math.max(1, Math.min(25, limit)),
  });

  let cancelled = 0;
  let retried = 0;
  let unknown = 0;

  for (const rec of due) {
    const attempt = rec.cancelAttempts + 1;
    const backoffMs = Math.min(6 * 3_600_000, 5 * 60_000 * Math.pow(2, Math.max(0, attempt - 1)));
    const nextRetryAt = new Date(now.getTime() + backoffMs);

    try {
      // Always fetch authoritative Razorpay status on retries, uncertain states, or paused subscriptions
      // so state transitions (e.g. created -> active, or cancelled externally) are honored before POST /cancel.
      let liveStatus = rec.status;
      if (rec.cancelStatus === "CANCEL_UNKNOWN" || rec.cancelStatus === "RETRY_PENDING" || rec.status === "paused") {
        const fetched = await rzp<RzpSubscription>("GET", `/subscriptions/${rec.rzpId}`);
        liveStatus = fetched.status;
        if (["cancelled", "completed", "expired"].includes(liveStatus)) {
          await db.razorpayRecord.update({
            where: { id: rec.id },
            data: { status: liveStatus, cancelStatus: "CANCELLED", cancelAttempts: attempt, cancelLastError: null, cancelNextRetryAt: null },
          });
          cancelled++;
          continue;
        }
      }

      if (["cancelled", "completed", "expired"].includes(liveStatus)) {
        await db.razorpayRecord.update({
          where: { id: rec.id },
          data: { status: liveStatus, cancelStatus: "CANCELLED", cancelAttempts: attempt, cancelLastError: null, cancelNextRetryAt: null },
        });
        cancelled++;
        continue;
      }

      const atEnd = liveStatus === "active" && rec.cancelMode !== "immediate";
      const res = await rzp<RzpSubscription>("POST", `/subscriptions/${rec.rzpId}/cancel`, {
        cancel_at_cycle_end: atEnd ? 1 : 0,
      });
      await db.razorpayRecord.update({
        where: { id: rec.id },
        data: {
          status: atEnd ? "cancelling" : res.status,
          cancelStatus: "CANCELLED",
          cancelAttempts: attempt,
          cancelLastError: null,
          cancelNextRetryAt: null,
          note: rec.cancelReason ?? "Replaced by another payment",
        },
      });
      cancelled++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // If provider confirms already cancelled, reconcile via GET before marking terminal
      if (/already cancelled|not cancellable/i.test(msg)) {
        try {
          const check = await rzp<RzpSubscription>("GET", `/subscriptions/${rec.rzpId}`);
          if (["cancelled", "completed", "expired"].includes(check.status)) {
            await db.razorpayRecord.update({
              where: { id: rec.id },
              data: { status: check.status, cancelStatus: "CANCELLED", cancelAttempts: attempt, cancelLastError: null, cancelNextRetryAt: null },
            });
            cancelled++;
            continue;
          }
        } catch {}
      }
      const isAmbiguous = /timeout|abort|ETIMEDOUT|ECONNRESET|fetch failed/i.test(msg);
      await db.razorpayRecord.update({
        where: { id: rec.id },
        data: {
          cancelStatus: isAmbiguous ? "CANCEL_UNKNOWN" : "RETRY_PENDING",
          cancelAttempts: attempt,
          cancelNextRetryAt: nextRetryAt,
          cancelLastError: msg.slice(0, 240),
        },
      });
      if (isAmbiguous) unknown++;
      else retried++;
    }
  }

  return { checked: due.length, cancelled, retried, unknown };
}

/** Ends the business's other auto-renewals once a new one is authorised: a running one stops at its cycle end. */
async function cancelOtherSubscriptions(clientId: string | null, purpose: string, keepRzpId: string) {
  await queueSupersededSubscriptionsCancel(clientId, purpose, keepRzpId, "Replaced by a new auto-renew");
  await processPendingRazorpayCancellations(new Date(), 10).catch((e) =>
    console.error("razorpay cancel replaced subscriptions worker", e),
  );
}

/** A captured charge of a subscription: one verified plan period (or, for the admin test, just a note). */
async function applySubscriptionCharge(rzpSubId: string, payment: RzpPayment, source: string): Promise<Result> {
  const rec = await db.razorpayRecord.findUnique({ where: { rzpId: rzpSubId } });
  if (!rec || rec.kind !== "subscription") return { ok: false, message: "Unknown subscription." };
  await db.razorpayRecord.update({ where: { id: rec.id }, data: { paymentId: payment.id } });
  if (payment.status !== "captured") return { ok: false, message: "The payment isn't complete yet." };
  if (payment.amount !== rec.amountPaise) {
    // An authorisation charge (first charge later) or a price mismatch: never grants a period.
    await db.razorpayRecord.update({ where: { id: rec.id }, data: { note: `Payment ${payment.id} of ${rupees(payment.amount)} didn't match ${rupees(rec.amountPaise)}` } });
    return { ok: true, message: "Auto-renew is set." };
  }
  if (rec.purpose === "test") {
    await db.razorpayRecord.update({ where: { id: rec.id }, data: { note: `Test charge ${payment.id} received (${source})` } });
    return { ok: true, message: `Test charge of ${rupees(payment.amount)} received.` };
  }
  if (!rec.clientId || !rec.plan || !rec.cycle) return { ok: false, message: "Subscription is missing its business." };
  const r = await grantGatewayPeriod({
    clientId: rec.clientId,
    plan: rec.plan,
    cycle: rec.cycle,
    amountPaise: payment.amount,
    paymentRef: `RZP:${payment.id}`,
    paymentId: payment.id,
    payApp: payment.method ? `Razorpay ${payment.method}` : "Razorpay",
    by: rec.createdBy ?? "Razorpay",
    note: `Auto-renew ${rzpSubId}`,
  });
  if (r.id) await db.razorpayRecord.update({ where: { id: rec.id }, data: { refId: r.id } });
  if (r.ok && r.code !== "already") {
    await notifyTenantPaymentSuccess({
      clientId: rec.clientId,
      amountPaise: payment.amount,
      paymentId: payment.id,
      reference: rzpSubId,
      purpose: "Subscription Plan Renewal",
      plan: rec.plan,
      cycle: rec.cycle,
    }).catch(() => {});
  }
  return { ok: r.ok, message: r.message };
}

/** Checkout said the subscription was authorised: check the signature, then read the truth from Razorpay. */
export async function confirmSubscriptionCheckout(who: Who, input: { subscriptionId: string; paymentId: string; signature: string }): Promise<Result> {
  try {
    if (!subscriptionSignatureOk(input.subscriptionId, input.paymentId, input.signature)) return { ok: false, message: "This payment couldn't be confirmed. If money left your account, contact Thabaal." };
    const rec = await db.razorpayRecord.findUnique({ where: { rzpId: input.subscriptionId } });
    if (!rec || rec.kind !== "subscription") return { ok: false, message: "Payment not found." };
    if (rec.clientId ? rec.clientId !== who.clientId : !who.isAdmin) return { ok: false, message: "Payment not found." };
    const [payment, sub] = await Promise.all([capturedPayment(input.paymentId), rzp<RzpSubscription>("GET", `/subscriptions/${input.subscriptionId}`)]);
    await db.razorpayRecord.update({ where: { id: rec.id }, data: { status: sub.status } });
    if (["authenticated", "active"].includes(sub.status)) await cancelOtherSubscriptions(rec.clientId, rec.purpose, rec.rzpId);
    const charged = await applySubscriptionCharge(rec.rzpId, payment, "checkout");
    if (payment.amount !== rec.amountPaise && sub.charge_at) {
      return { ok: true, message: `Subscribed. Auto-pay makes the first charge of ${rupees(rec.amountPaise)} on ${formatInTimeZone(new Date(sub.charge_at * 1000), APP_TZ, "d MMM yyyy")}.` };
    }
    return charged.ok ? { ok: true, message: `Subscribed and paid. ${charged.message} Auto-pay renews it by itself; cancel any time.` } : charged;
  } catch (e) {
    console.error("razorpay confirmSubscriptionCheckout", e);
    return { ok: false, message: `${say(e)} If money left your account, it is added automatically within a few minutes.` };
  }
}

/** Cancels the subscription (turns off auto-pay). A running paid period stays; the next charge doesn't happen. */
export async function cancelAutoRenew(
  who: Who,
  purpose: "plan" | "test" = "plan",
  reason = "",
  options?: { immediate?: boolean },
): Promise<Result> {
  try {
    if (purpose === "plan" && (!who.clientId || !who.canManage)) return { ok: false, message: "Only the business owner or a manager can change this." };
    if (purpose === "test" && !(await canTest(who))) return { ok: false, message: "The test package isn't on for this business." };

    // If cancellation is already scheduled, reconcile with provider before reporting state
    const cancellingSub = await db.razorpayRecord.findFirst({
      where: { kind: "subscription", purpose, clientId: who.clientId ?? null, status: "cancelling" },
    });
    if (cancellingSub && !options?.immediate) {
      // Reconcile with provider to confirm it is still acknowledged as scheduled cancellation
      try {
        const getCheck = await rzp<RzpSubscription>("GET", `/subscriptions/${cancellingSub.rzpId}`);
        if (getCheck.status === "cancelled") {
          await db.razorpayRecord.update({ where: { id: cancellingSub.id }, data: { status: "cancelled" } });
        }
      } catch (checkErr) {
        console.error("Provider reconciliation check failed for cancelling sub:", checkErr);
      }
      return {
        ok: true,
        message: "Auto-Pay cancellation is already scheduled with Razorpay. Your access remains active until the end of your billing cycle.",
      };
    }

    const subs = await db.razorpayRecord.findMany({
      where: { kind: "subscription", purpose, clientId: who.clientId ?? null, status: { in: [...LIVE_SUB, "cancelling"] } },
    });
    if (!subs.length) return { ok: false, message: "There is no running subscription to cancel." };

    for (const s of subs) {
      const atEnd = options?.immediate ? false : s.status === "active";
      let postResult: RzpSubscription | null = null;
      let postError: unknown = null;

      try {
        postResult = await rzp<RzpSubscription>("POST", `/subscriptions/${s.rzpId}/cancel`, {
          cancel_at_cycle_end: atEnd ? 1 : 0,
        });
      } catch (err) {
        postError = err;
      }

      // Reconcile independently with a GET request to verify authoritative provider state
      let reconciledSub: RzpSubscription | null = null;
      try {
        reconciledSub = await rzp<RzpSubscription>("GET", `/subscriptions/${s.rzpId}`);
      } catch (getErr) {
        console.error(`Razorpay GET reconciliation error for ${s.rzpId}:`, getErr);
      }

      const responseToValidate = postResult ?? reconciledSub;
      if (!responseToValidate) {
        throw postError ?? new RazorpayError(`Could not reach Razorpay to cancel subscription ${s.rzpId}.`, 502, "gateway_error");
      }

      // 1. Confirm response belongs to the requested subscription ID
      if (responseToValidate.id !== s.rzpId) {
        throw new RazorpayError(
          `Provider response subscription ID mismatch (expected ${s.rzpId}, got ${responseToValidate.id}).`,
          500,
          "id_mismatch"
        );
      }

      let targetStatus: string;
      let effectiveEndDate: Date | null = null;

      if (atEnd) {
        // Scheduled cancellation at cycle end:
        // Provider acknowledges via HTTP 200 on cancel (postResult), or has_scheduled_changes = true, or status = "cancelled"
        const isScheduledAcknowledged =
          !!postResult ||
          responseToValidate.has_scheduled_changes === true ||
          reconciledSub?.has_scheduled_changes === true ||
          responseToValidate.status === "cancelled" ||
          reconciledSub?.status === "cancelled";

        if (!isScheduledAcknowledged) {
          throw new RazorpayError(
            `Razorpay did not acknowledge scheduled cancellation for ${s.rzpId}. Provider status: ${responseToValidate.status}`,
            400,
            "provider_not_acknowledged"
          );
        }

        targetStatus =
          responseToValidate.status === "cancelled" || reconciledSub?.status === "cancelled"
            ? "cancelled"
            : "cancelling";

        const changeEpoch =
          responseToValidate.change_scheduled_at ??
          reconciledSub?.change_scheduled_at ??
          responseToValidate.current_end ??
          reconciledSub?.current_end;
        if (changeEpoch && typeof changeEpoch === "number") {
          effectiveEndDate = new Date(changeEpoch * 1000);
        }
      } else {
        // Immediate cancellation:
        // Provider status MUST be "cancelled"
        const isCancelled =
          responseToValidate.status === "cancelled" ||
          reconciledSub?.status === "cancelled";

        if (!isCancelled) {
          throw new RazorpayError(
            `Razorpay did not confirm immediate cancellation for ${s.rzpId}. Provider status: ${responseToValidate.status}`,
            400,
            "provider_not_cancelled"
          );
        }
        targetStatus = "cancelled";
        const endEpoch =
          responseToValidate.ended_at ??
          reconciledSub?.ended_at ??
          responseToValidate.current_end ??
          reconciledSub?.current_end;
        if (endEpoch && typeof endEpoch === "number") {
          effectiveEndDate = new Date(endEpoch * 1000);
        }
      }

      // Format audit note with provider confirmation details and effective date
      const effectiveNote = effectiveEndDate
        ? ` (Effective: ${formatInTimeZone(effectiveEndDate, APP_TZ, "d MMM yyyy")})`
        : "";
      const noteText = `Cancelled by ${who.name}${reason ? `: ${reason}` : ""}${options?.immediate ? " [Immediate]" : " [Cycle End]"}${effectiveNote} [Provider Confirmed]`.slice(0, 200);

      // ONLY AFTER PROVIDER CONFIRMATION DO WE UPDATE THE LOCAL DATABASE
      await db.razorpayRecord.update({ where: { id: s.id }, data: { status: targetStatus, note: noteText } });
    }

    return purpose === "plan"
      ? {
          ok: true,
          message: options?.immediate
            ? "Subscription cancelled immediately. Auto-pay has been stopped."
            : "Subscription cancelled. Nothing more will be charged, and you keep access until your paid period ends. Resubscribe any time.",
        }
      : { ok: true, message: "Auto-renew is off. Your current period stays until it ends; pay again any time." };
  } catch (e) {
    console.error("razorpay cancelAutoRenew", e);
    return { ok: false, message: say(e) };
  }
}

/** The business's auto-renew, for the account and billing pages. */
export async function autoRenewView(clientId: string): Promise<AutoRenewView | null> {
  const rec = await db.razorpayRecord.findFirst({
    where: { kind: "subscription", purpose: "plan", clientId, status: { in: [...LIVE_SUB, "cancelling", "cancelled"] } },
    orderBy: { createdAt: "desc" },
  });
  if (!rec || !rec.plan || !isPlanKey(rec.plan) || !rec.cycle || !isCycle(rec.cycle)) return null;

  const now = new Date();

  // Robust subscription-to-purchase mapping:
  // 1. Direct link via refId
  let purchase = rec.refId
    ? await db.planPurchase.findFirst({ where: { id: rec.refId, clientId, status: "VERIFIED" } })
    : null;

  // 2. Link via subscription ID in note or paymentRef
  if (!purchase) {
    purchase = await db.planPurchase.findFirst({
      where: {
        clientId,
        status: "VERIFIED",
        OR: [
          { note: { contains: rec.rzpId } },
          ...(rec.paymentId ? [{ paymentRef: `RZP:${rec.paymentId}` }] : []),
        ],
      },
      orderBy: { endsAt: "desc" },
    });
  }

  // 3. Fallback: match by the subscription's own plan and cycle
  if (!purchase) {
    purchase = await db.planPurchase.findFirst({
      where: { clientId, status: "VERIFIED", plan: rec.plan, cycle: rec.cycle },
      orderBy: { endsAt: "desc" },
    });
  }

  const paidThroughDate = purchase?.endsAt ?? null;
  const paidThroughLabel = paidThroughDate ? formatInTimeZone(paidThroughDate, APP_TZ, "d MMM yyyy, h:mm a") : null;

  const autoPayEnabled = rec.status === "active" || rec.status === "authenticated";
  const isCancelling = rec.status === "cancelling";
  const isCancelled = rec.status === "cancelled";
  const isFailing = rec.status === "pending" || rec.status === "halted";

  let nextChargeLabel: string | null = null;
  // NEVER show next charge date if cancellation is scheduled or cancelled!
  if (autoPayEnabled && paidThroughDate && paidThroughDate > now) {
    nextChargeLabel = formatInTimeZone(paidThroughDate, APP_TZ, "d MMM yyyy");
  }

  const cancelledAtLabel = isCancelling || isCancelled ? formatInTimeZone(rec.updatedAt, APP_TZ, "d MMM yyyy, h:mm a") : null;

  return {
    id: rec.id,
    rzpId: rec.rzpId,
    plan: rec.plan,
    cycle: rec.cycle,
    status: rec.status as AutoRenewView["status"],
    amount: rec.amountPaise / 100,
    autoPayEnabled,
    isCancelling,
    isCancelled,
    isFailing,
    nextChargeLabel,
    paidThroughLabel,
    cancelledAtLabel,
    note: rec.note,
  };
}

/* ---------------------------------------------------------------- orders */

/** A one-time payment: a wallet recharge, or the admin's ₹1 test. */
export async function startOrder(who: Who, purpose: "wallet" | "test", rupeesAmount: number): Promise<CheckoutStart> {
  try {
    const k = keysOr();
    let clientId: string | null = null;
    let amountPaise = TEST_PAISE;
    if (purpose === "test") {
      if (!(await canTest(who))) return { ok: false, message: "The test package isn't on for this business." };
      clientId = who.clientId ?? null;
    } else if (rupeesAmount === 1 && (await testPackageFor(who.clientId)) && who.canManage) {
      // ₹1 wallet test for the business with the test package: credited to its wallet like any recharge.
      clientId = who.clientId;
      amountPaise = TEST_PAISE;
    } else {
      if (!who.clientId || !who.canManage) return { ok: false, message: "Only the business owner or a manager can recharge." };
      const client = await db.client.findUnique({ where: { id: who.clientId }, select: { billingMode: true } });
      if (client?.billingMode !== "wallet") return { ok: false, message: "This account pays Meta directly, so it has no Thabaal wallet." };
      const value = Math.round(Number(rupeesAmount) * 100) / 100;
      if (!(value >= MIN_RECHARGE) || value > MAX_RECHARGE) return { ok: false, message: `Enter an amount from ₹${MIN_RECHARGE} to ₹${MAX_RECHARGE.toLocaleString("en-IN")}.` };
      clientId = who.clientId;
      amountPaise = Math.round(value * 100);
    }
    const order = await rzp<RzpOrder>("POST", "/orders", {
      amount: amountPaise,
      currency: "INR",
      receipt: `${purpose === "test" ? "t" : "w"}-${Date.now().toString(36)}`,
      notes: { clientId: clientId ?? "", purpose },
    });
    await db.razorpayRecord.create({ data: { kind: "order", rzpId: order.id, purpose, clientId, amountPaise, status: "created", createdBy: who.name } });
    return {
      ok: true,
      kind: "order",
      id: order.id,
      keyId: k.keyId,
      amountPaise,
      label: purpose === "test" ? "Thabaal ₹1 test package" : "Wallet recharge",
      startsLabel: null,
    };
  } catch (e) {
    console.error("razorpay startOrder", e);
    return { ok: false, message: say(e) };
  }
}

async function applyOrderPayment(orderId: string, paymentId: string): Promise<Result> {
  const rec = await db.razorpayRecord.findUnique({ where: { rzpId: orderId } });
  if (!rec || rec.kind !== "order") return { ok: false, message: "Unknown order." };
  if (rec.status === "paid")
    return { ok: true, message: rec.purpose === "test" ? "Test payment received." : rec.purpose === "plan" ? "Already paid. Your plan is updated." : `${rupees(rec.amountPaise)} added to the wallet.` };
  const p = await capturedPayment(paymentId);
  if (p.order_id !== orderId || p.status !== "captured" || p.amount !== rec.amountPaise || p.currency !== "INR") {
    await db.razorpayRecord.update({ where: { id: rec.id }, data: { paymentId, note: `Payment ${paymentId} is ${p.status}, ${rupees(p.amount)}` } });
    return { ok: false, message: p.status === "failed" ? "The payment failed. No money was taken." : "The payment isn't complete yet." };
  }
  if (rec.purpose === "plan") {
    // grantGatewayPeriod is keyed by the payment id, so running this twice (checkout and webhook) adds one period.
    const r = await grantGatewayPeriod({
      clientId: rec.clientId!,
      plan: rec.plan ?? "",
      cycle: rec.cycle ?? "",
      amountPaise: p.amount,
      paymentRef: `RZP:${p.id}`,
      paymentId: p.id,
      payApp: p.method ? `Razorpay ${p.method}` : "Razorpay",
      by: rec.createdBy ?? "Razorpay",
      note: `One-time ${orderId}`,
    });
    await db.razorpayRecord.update({ where: { id: rec.id }, data: { paymentId: p.id, ...(r.ok ? { status: "paid", refId: r.id ?? rec.refId } : { note: r.message }) } });
    // Queue cancellation of any pending/active auto-pay mandate OUTSIDE payment fulfillment (durable outbox!).
    // Never fails the merchant's paid one-time entitlement if Razorpay's cancel API flakes.
    if (r.ok) {
      await queueSupersededSubscriptionsCancel(rec.clientId, "plan", orderId, `Replaced by one-time order ${orderId}`).catch((e) =>
        console.error("queueSupersededSubscriptionsCancel", orderId, e),
      );
    }
    if (!r.ok) await alertThabaal("Razorpay plan payment needs a look", rec.clientId, [["Payment", p.id], ["Problem", r.message]]);
    if (r.ok && r.code !== "already") {
      await notifyTenantPaymentSuccess({
        clientId: rec.clientId!,
        amountPaise: p.amount,
        paymentId: p.id,
        reference: orderId,
        purpose: "Plan Purchase",
        plan: rec.plan,
        cycle: rec.cycle,
      }).catch(() => {});
    }
    return r.ok ? { ok: true, message: `Paid. ${r.message}` } : r;
  }
  const txRes = await db.$transaction(async (tx) => {
    const claim = await tx.razorpayRecord.updateMany({ where: { id: rec.id, status: { not: "paid" } }, data: { status: "paid", paymentId: p.id } });
    if (!claim.count) return { ok: true, message: "Already added.", isNew: false };
    if (rec.purpose === "test") {
      await tx.razorpayRecord.update({ where: { id: rec.id }, data: { note: `Test payment via ${p.method ?? "Razorpay"}` } });
      return { ok: true, message: `Test payment of ${rupees(p.amount)} received.`, isNew: false };
    }
    const entry = await tx.walletEntry.create({
      data: {
        clientId: rec.clientId!,
        kind: "RECHARGE",
        amount: p.amount / 100,
        status: "DONE",
        utr: p.id,
        note: `Razorpay${p.method ? ` · ${p.method}` : ""}`,
        createdBy: rec.createdBy,
        decidedBy: "Razorpay",
        decidedAt: new Date(),
      },
    });
    await tx.razorpayRecord.update({ where: { id: rec.id }, data: { refId: entry.id } });
    // Campaigns that stopped for want of Thabaal wallet funds try again straight away (never wake Meta billing pauses).
    await tx.campaignRun.updateMany({ where: { status: "WAITING_FUNDS", pauseReason: null, campaign: { clientId: rec.clientId! } }, data: { nextBatchAt: new Date() } });
    return { ok: true, message: `${rupees(p.amount)} added to the wallet.`, isNew: true };
  });
  if (txRes.isNew) {
    await notifyTenantPaymentSuccess({
      clientId: rec.clientId!,
      amountPaise: p.amount,
      paymentId: p.id,
      reference: orderId,
      purpose: "Wallet Recharge",
    }).catch(() => {});
  }
  return { ok: txRes.ok, message: txRes.message };
}

/** Records checkout outcome (closed/failed) scoped strictly to the authenticated tenant/admin. */
export async function recordCheckoutOutcome(
  who: Who,
  rzpId: string,
  outcome: "closed" | "failed",
  message?: string,
): Promise<void> {
  if (!who.canManage && !who.isAdmin) return;
  if (outcome !== "closed" && outcome !== "failed") return;
  const cleanId = String(rzpId ?? "").trim().slice(0, 100);
  if (!cleanId) return;
  const safeMessage = String(message ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, 200);
  const where = who.isAdmin
    ? { rzpId: cleanId, status: "created", note: null }
    : { rzpId: cleanId, clientId: who.clientId ?? "__missing__", status: "created", note: null };
  try {
    await db.razorpayRecord.updateMany({
      where,
      data: { note: `Checkout ${outcome}: ${safeMessage || (outcome === "closed" ? "Modal closed by user" : "Failed in checkout")}` },
    });
  } catch (e) {
    console.error("recordCheckoutOutcome error:", e);
  }
}

export async function confirmOrderCheckout(who: Who, input: { orderId: string; paymentId: string; signature: string }): Promise<Result> {
  try {
    if (!orderSignatureOk(input.orderId, input.paymentId, input.signature)) return { ok: false, message: "This payment couldn't be confirmed. If money left your account, contact Thabaal." };
    const rec = await db.razorpayRecord.findUnique({ where: { rzpId: input.orderId }, select: { purpose: true, clientId: true } });
    if (!rec || (rec.clientId ? rec.clientId !== who.clientId : !who.isAdmin)) return { ok: false, message: "Payment not found." };
    return await applyOrderPayment(input.orderId, input.paymentId);
  } catch (e) {
    console.error("razorpay confirmOrderCheckout", e);
    return { ok: false, message: `${say(e)} If money left your account, it is added automatically within a few minutes.` };
  }
}

/* --------------------------------------------------------------- webhook */

type WebhookBody = {
  event: string;
  payload?: {
    payment?: { entity?: RzpPayment };
    subscription?: { entity?: RzpSubscription };
    order?: { entity?: RzpOrder };
    refund?: { entity?: { id: string; payment_id: string; amount: number; status?: string } };
    dispute?: { entity?: { id: string; payment_id: string; amount: number; reason_code?: string; status?: string; respond_by?: number } };
  };
};

/** Applies one verified webhook event. Safe to run twice for the same event. */
export async function handleRazorpayEvent(body: WebhookBody): Promise<string> {
  const pay = body.payload?.payment?.entity;
  const sub = body.payload?.subscription?.entity;
  switch (body.event) {
    case "payment.authorized":
    case "payment.captured":
    case "order.paid": {
      const orderId = body.payload?.order?.entity?.id ?? pay?.order_id;
      if (!orderId || !pay) return "no order";
      const rec = await db.razorpayRecord.findUnique({ where: { rzpId: orderId }, select: { kind: true } });
      if (!rec) return "not ours"; // subscription charges carry their own order; subscription.charged handles them
      return (await applyOrderPayment(orderId, pay.id)).message;
    }
    case "payment.failed": {
      if (!pay) return "no payment";
      const where = pay.order_id ? { rzpId: pay.order_id } : null;
      if (where) await db.razorpayRecord.updateMany({ where: { ...where, status: "created" }, data: { paymentId: pay.id, note: `Failed: ${pay.error_description ?? "payment failed"}` } });
      return "noted";
    }
    case "subscription.charged": {
      if (!sub || !pay) return "no subscription";
      const rec = await db.razorpayRecord.findUnique({ where: { rzpId: sub.id } });
      const status = rec?.status === "cancelling" && ["active", "pending"].includes(sub.status) ? "cancelling" : sub.status;
      await db.razorpayRecord.updateMany({ where: { rzpId: sub.id }, data: { status } });
      return (await applySubscriptionCharge(sub.id, pay, "webhook")).message;
    }
    case "subscription.authenticated":
    case "subscription.activated":
    case "subscription.pending":
    case "subscription.halted":
    case "subscription.cancelled":
    case "subscription.completed":
    case "subscription.paused":
    case "subscription.resumed":
    case "subscription.updated": {
      if (!sub) return "no subscription";
      const rec = await db.razorpayRecord.findUnique({ where: { rzpId: sub.id } });
      if (!rec) return "not ours";
      // "cancelling" (turned off, running to its end) stays until Razorpay says it is cancelled or completed.
      const status = rec.status === "cancelling" && ["active", "pending"].includes(sub.status) ? "cancelling" : sub.status;
      await db.razorpayRecord.update({ where: { id: rec.id }, data: { status } });
      if (["subscription.authenticated", "subscription.activated"].includes(body.event)) await cancelOtherSubscriptions(rec.clientId, rec.purpose, rec.rzpId);
      // An immediate start carries its first charge on "activated"; granting is keyed by payment id, so a later
      // subscription.charged for the same payment adds nothing.
      if (body.event === "subscription.activated" && pay) await applySubscriptionCharge(sub.id, pay, "webhook");
      // A failed charge: tell the owner once when retries start, and again when Razorpay gives up.
      if (rec.purpose === "plan" && body.event === "subscription.pending" && rec.status !== "pending")
        await emailOwner(
          rec.clientId,
          "Your Thabaal auto-pay didn't go through",
          "Razorpay couldn't collect this period's plan payment (often not enough balance, or the UPI/card mandate was paused). It will try again over the next few days. Please keep money in the account, or set up auto-pay again from My account with another card or UPI app so nothing stops.",
        );
      if (rec.purpose === "plan" && body.event === "subscription.halted")
        await emailOwner(
          rec.clientId,
          "Thabaal auto-pay stopped: please pay to keep using Thabaal",
          "Razorpay tried several times and couldn't collect your plan payment, so auto-pay has stopped. Your plan ends at the end of the paid period, then 2 grace days, then Thabaal locks until you pay. Subscribe again from My account to continue.",
        );
      if (body.event === "subscription.halted" && rec.purpose === "plan")
        await alertThabaal("Auto-renew stopped: payments failed", rec.clientId, [
          ["Subscription", sub.id],
          ["What happens", "Razorpay stopped retrying. The plan ends at the end of the paid period unless the business pays again."],
        ]);
      return status;
    }
    case "refund.processed": {
      const rf = body.payload?.refund?.entity;
      if (!rf) return "no refund";
      const amount = rf.amount / 100;
      const order = await db.razorpayRecord.findFirst({ where: { kind: "order", paymentId: rf.payment_id, purpose: "wallet" } });
      if (order?.clientId) {
        const seen = await db.walletEntry.findFirst({ where: { utr: rf.id }, select: { id: true } });
        if (!seen)
          await db.walletEntry.create({
            data: { clientId: order.clientId, kind: "REFUND", amount: -amount, status: "DONE", utr: rf.id, note: `Razorpay refund of ${rf.payment_id}`, createdBy: "Razorpay", decidedBy: "Razorpay", decidedAt: new Date() },
          });
        return "wallet refund recorded";
      }
      const purchase = await db.planPurchase.findFirst({ where: { utr: rf.payment_id, method: "RAZORPAY" } });
      if (purchase && !(purchase.note ?? "").includes(rf.id)) {
        await db.planPurchase.update({
          where: { id: purchase.id },
          data: { note: `${purchase.note ? `${purchase.note} · ` : ""}Refunded ₹${amount.toLocaleString("en-IN")} (${rf.id}); period not changed`.slice(0, 200) },
        });
        return "plan refund noted";
      }
      await db.razorpayRecord.updateMany({ where: { paymentId: rf.payment_id }, data: { note: `Refunded ${rupees(rf.amount)} (${rf.id})` } });
      return "refund noted";
    }
    case "refund.created":
    case "refund.failed": {
      const rf = body.payload?.refund?.entity;
      if (!rf) return "no refund";
      const note = `Refund ${rf.id} ${body.event === "refund.failed" ? "FAILED" : "started"} (${rupees(rf.amount)})`;
      await db.razorpayRecord.updateMany({ where: { paymentId: rf.payment_id }, data: { note } });
      if (body.event === "refund.failed") {
        const rec = await db.razorpayRecord.findFirst({ where: { paymentId: rf.payment_id }, select: { clientId: true } });
        await alertThabaal("Razorpay refund failed", rec?.clientId ?? null, [["Payment", rf.payment_id], ["Refund", rf.id], ["Amount", rupees(rf.amount)]]);
      }
      return note;
    }
    case "payment.dispute.created":
    case "payment.dispute.action_required":
    case "payment.dispute.under_review":
    case "payment.dispute.won":
    case "payment.dispute.lost":
    case "payment.dispute.closed": {
      const d = body.payload?.dispute?.entity;
      const paymentId = d?.payment_id ?? pay?.id;
      if (!paymentId) return "no dispute";
      const what = body.event.replace("payment.dispute.", "");
      await db.razorpayRecord.updateMany({ where: { paymentId }, data: { note: `Dispute ${what}${d ? ` (${rupees(d.amount)})` : ""}` } });
      const rec = await db.razorpayRecord.findFirst({ where: { paymentId }, select: { clientId: true } });
      const plan = await db.planPurchase.findFirst({ where: { utr: paymentId, method: "RAZORPAY" }, select: { clientId: true } });
      await alertThabaal(`Razorpay dispute ${what}`, rec?.clientId ?? plan?.clientId ?? null, [
        ["Payment", paymentId],
        ["Reason", d?.reason_code ?? "-"],
        ["Respond by", d?.respond_by ? formatInTimeZone(new Date(d.respond_by * 1000), APP_TZ, "d MMM yyyy") : "-"],
        ["Where", "Razorpay Dashboard → Disputes"],
      ]);
      return `dispute ${what}`;
    }
    default:
      // Payment links, QR codes, settlements, downtime, tokens, invoices and the rest: nothing to change here.
      // (Subscription invoices are covered by subscription.charged.)
      return "ignored";
  }
}

/* ------------------------------------------------------------- admin test */

/** ₹1 monthly auto-renew on Thabaal's live keys. Grants nothing; cancel it after the first charge. */
export async function startTestSubscription(who: Who): Promise<CheckoutStart> {
  try {
    if (!(await canTest(who))) return { ok: false, message: "The test package isn't on for this business." };
    const k = keysOr();
    const planId = await razorpayPlanId("test", "m", TEST_PAISE);
    const sub = await rzp<RzpSubscription>("POST", "/subscriptions", {
      plan_id: planId,
      total_count: 12,
      quantity: 1,
      customer_notify: 1,
      expire_by: nowSec() + 86_400,
      notes: { purpose: "test", clientId: who.clientId ?? "" },
    });
    await db.razorpayRecord.create({ data: { kind: "subscription", rzpId: sub.id, purpose: "test", clientId: who.clientId ?? null, plan: "test", cycle: "m", amountPaise: TEST_PAISE, status: sub.status || "created", createdBy: who.name } });
    return { ok: true, kind: "subscription", id: sub.id, keyId: k.keyId, amountPaise: TEST_PAISE, label: "Thabaal ₹1 test package · auto-renew", startsLabel: null };
  } catch (e) {
    console.error("razorpay startTestSubscription", e);
    return { ok: false, message: say(e) };
  }
}

/** For the admin settings page: key mode and recent Razorpay activity. Never returns secrets. */
export async function razorpayStatus() {
  const k = razorpayKeys();
  const [recent, events] = await Promise.all([
    db.razorpayRecord.findMany({ where: { kind: { not: "plan_def" } }, orderBy: { updatedAt: "desc" }, take: 12 }),
    db.razorpayEvent.findMany({ orderBy: { createdAt: "desc" }, take: 8 }),
  ]);
  return {
    configured: !!k,
    mode: k?.mode ?? null,
    keyIdHint: k ? `${k.keyId.slice(0, 13)}…` : null,
    webhookSecret: !!process.env.RAZORPAY_WEBHOOK_SECRET?.trim(),
    recent,
    events,
  };
}
