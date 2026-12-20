/**
 * Isolated Real-Phone Draft Sandbox (V3-A):
 * Lets an authorized manager test an unpublished DRAFT flow directly from their registered E.164 phone
 * while strictly disabling all CRM, order, payment, Google Sheet, HTTP, and broadcast side effects.
 */

import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { normalizePhone } from "../phone";
import { isShopClosed } from "../pay-settings";
import { paySettingsFor } from "../pay-settings-server";
import { shopInfoFor } from "../catalog";
import { logMessage, replyContext } from "../payments";
import { getSettings } from "../provider";
import { getStoredPublicImage } from "../uploaded-image";
import { sendInteractiveButtons, sendInteractiveList, sendLocationRequest, sendMediaMessage, sendTextMessage, sendCtaUrl } from "../whatsapp";
import { validateAutomationCtaUrl, extractClientAllowedDomains } from "./field-registry";
import { CALLING_CODE_BY_COUNTRY, resolveConversationLocale } from "./i18n-flow";
import { stepFlowGraph, type FlowContextVars, type FlowInboundEvent, type OutboundAction } from "./flow-engine-core";
import type { BotGraphV1, FlowSessionState } from "./flow-schema";

export const DRAFT_SANDBOX_CAPABILITIES = {
  allowWhatsAppReplyToTester: true,
  allowCustomerProfileWrite: false,
  allowOrderMutation: false,
  allowPaymentMutation: false,
  allowPushSheet: false,
  allowHttpRequest: false,
  allowRealCustomerMessaging: false,
  allowLlm: false,
} as const;

const SANDBOX_TTL_MS = 30 * 60_000;
const TRY_CODE_RE = /^TRY-[A-Z0-9]{8}$/;

function hashSandboxCode(rawCode: string): string {
  const secret = process.env.AUTH_SECRET || "thabaal-sandbox-secret";
  return createHash("sha256").update(`${secret}:${rawCode.trim().toUpperCase()}`).digest("hex");
}

/** Mints a single-use nonced TRY-XXXXXXXX Draft Sandbox code bound to one tester phone & draft flow version. */
export async function createDraftSandboxAttempt(opts: {
  clientId: string;
  flowId: string;
  managerUserId: string;
  allowedTesterPhone: string;
  now?: Date;
}): Promise<{ ok: true; code: string; testerPhone: string; expiresAt: string } | { ok: false; error: string }> {
  const now = opts.now ?? new Date();
  const [client, flow] = await Promise.all([
    db.client.findUnique({ where: { id: opts.clientId }, select: { countryCode: true } }),
    db.botFlow.findFirst({ where: { id: opts.flowId, clientId: opts.clientId }, select: { id: true, version: true } }),
  ]);
  if (!client || !flow) return { ok: false, error: "Flow or workspace not found." };

  const callingCode = CALLING_CODE_BY_COUNTRY[client.countryCode] ?? "91";
  const normalizedPhone = normalizePhone(opts.allowedTesterPhone, callingCode);
  if (!normalizedPhone) return { ok: false, error: "Enter a valid WhatsApp phone number with country code." };

  const rawCode = `TRY-${randomBytes(4).toString("hex").toUpperCase()}`;
  const tokenHash = hashSandboxCode(rawCode);
  const expiresAt = new Date(now.getTime() + SANDBOX_TTL_MS);

  // Expire older unconsumed tokens for this tester phone cleanly
  await db.botSandboxToken.deleteMany({
    where: {
      clientId: opts.clientId,
      allowedTesterPhone: normalizedPhone,
      consumedAt: null,
    },
  });

  await db.botSandboxToken.create({
    data: {
      clientId: opts.clientId,
      flowId: flow.id,
      draftVersion: flow.version,
      managerUserId: opts.managerUserId,
      allowedTesterPhone: normalizedPhone,
      tokenHash,
      expiresAt,
    },
  });

  return { ok: true, code: rawCode, testerPhone: normalizedPhone, expiresAt: expiresAt.toISOString() };
}

/**
 * Executes an inbound tester message inside Isolated Draft Sandbox mode if either:
 * 1) They just texted an active single-use TRY-XXXXXXXX token from their registered phone, OR
 * 2) They are continuing an unexpired active multi-turn sandbox session on that token.
 * Guaranteed zero mutations on Customer.extra, Order, Payment, SheetLog, or live Conversation.flowState.
 */
export async function handleSandboxInbound(opts: {
  customer: { id: string; clientId: string; phone: string; name: string; optedOut: boolean; tags?: string[] | null };
  inbound: FlowInboundEvent;
  now?: Date;
}): Promise<{ handled: boolean; outbound: OutboundAction[] }> {
  const now = opts.now ?? new Date();
  const textUpper = opts.inbound.text.trim().toUpperCase();
  const isTryCommand = TRY_CODE_RE.test(textUpper);
  const isExitCommand = /^SANDBOX\s+EXIT$/i.test(opts.inbound.text.trim());

  let tokenRow = null as Awaited<ReturnType<typeof db.botSandboxToken.findFirst>> | null;
  let activeSession: FlowSessionState | null = null;

  if (isExitCommand) {
    await db.botSandboxToken.updateMany({
      where: { clientId: opts.customer.clientId, allowedTesterPhone: opts.customer.phone, expiresAt: { gt: now } },
      data: { expiresAt: now, sessionState: Prisma.DbNull },
    });
    return { handled: true, outbound: [{ kind: "text", text: "[SANDBOX ENDED] Live chat mode restored.", label: "Sandbox" }] };
  }

  if (isTryCommand) {
    const tokenHash = hashSandboxCode(textUpper);
    const candidate = await db.botSandboxToken.findFirst({
      where: {
        tokenHash,
        clientId: opts.customer.clientId,
        allowedTesterPhone: opts.customer.phone,
        consumedAt: null,
        expiresAt: { gt: now },
      },
    });
    if (!candidate) return { handled: false, outbound: [] };

    // Single-use atomic nonce consumption preventing replay
    const claimed = await db.botSandboxToken.updateMany({
      where: { id: candidate.id, consumedAt: null },
      data: { consumedAt: now },
    });
    if (claimed.count === 0) return { handled: false, outbound: [] };
    tokenRow = candidate;
  } else {
    const continuing = await db.botSandboxToken.findFirst({
      where: {
        clientId: opts.customer.clientId,
        allowedTesterPhone: opts.customer.phone,
        consumedAt: { not: null },
        expiresAt: { gt: now },
        sessionState: { not: Prisma.DbNull },
      },
      orderBy: { consumedAt: "desc" },
    });
    if (!continuing?.sessionState) return { handled: false, outbound: [] };
    tokenRow = continuing;
    activeSession = continuing.sessionState as unknown as FlowSessionState;
  }

  const [flow, client, shop, pay] = await Promise.all([
    db.botFlow.findFirst({ where: { id: tokenRow.flowId, clientId: opts.customer.clientId } }),
    db.client.findUnique({
      where: { id: opts.customer.clientId },
      select: { website: true, enabledBlueprints: true, countryCode: true, defaultLocale: true, defaultCurrency: true, timezone: true, enabledLocales: true },
    }),
    shopInfoFor(opts.customer.clientId),
    paySettingsFor(opts.customer.clientId).catch(() => null),
  ]);

  if (!flow || !client) return { handled: false, outbound: [] };

  const draftGraph = flow.draftGraph as unknown as BotGraphV1;
  const locale = resolveConversationLocale({
    explicitSessionLocale: activeSession?.sessionLocale,
    inboundText: isTryCommand ? null : opts.inbound.text,
    tenantDefaultLocale: client.defaultLocale,
    tenantEnabledLocales: client.enabledLocales,
    fallbackCountry: client.countryCode,
  });

  const vars: FlowContextVars = {
    name: opts.customer.name,
    shop: shop.name,
    shopOpen: pay?.settings.hoursOn ? !isShopClosed(pay.settings, now) : true,
    hasOpenOrder: false,
    customerTags: [],
    locale,
    defaultLocale: client.defaultLocale,
    countryCode: client.countryCode,
    currencyCode: client.defaultCurrency,
    timezone: client.timezone,
  };

  const stepRes = stepFlowGraph({
    flow: { id: flow.id, version: flow.version, name: flow.name, graph: draftGraph },
    activeSession,
    inbound: isTryCommand ? { ...opts.inbound, text: "hi" } : opts.inbound,
    vars,
    now,
  });

  if (stepRes.status === "not_matched") {
    return { handled: false, outbound: [] };
  }

  await db.botSandboxToken.update({
    where: { id: tokenRow.id },
    data: {
      sessionState: stepRes.nextSession ? (stepRes.nextSession as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
    },
  });

  // Deliver strictly sandbox replies to the registered tester only (zero side effects via DRAFT_SANDBOX_CAPABILITIES)
  const [settings, ctx] = await Promise.all([getSettings(), replyContext(opts.customer)]);
  if (DRAFT_SANDBOX_CAPABILITIES.allowWhatsAppReplyToTester && settings.provider === "META" && ctx.open && !opts.customer.optedOut) {
    const allowedDomains = extractClientAllowedDomains(client);
    for (const act of stepRes.outbound) {
      if (act.kind === "text") {
        const res = await sendTextMessage(ctx.cfg, opts.customer.phone, `[SANDBOX TEST · v${flow.version}]\n${act.text}`);
        await logMessage(opts.customer.id, "Sandbox", act.text, res, ctx.number?.id ?? null);
      } else if (act.kind === "interactive_buttons") {
        const res = await sendInteractiveButtons(ctx.cfg, opts.customer.phone, `[SANDBOX TEST]\n${act.body}`, act.buttons, {
          ...(act.header ? { header: act.header } : {}),
          ...(act.footer ? { footer: act.footer } : {}),
        });
        await logMessage(opts.customer.id, "Sandbox Buttons", act.body, res, ctx.number?.id ?? null);
      } else if (act.kind === "interactive_list") {
        const cleanRows = act.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        }));
        const res = await sendInteractiveList(ctx.cfg, opts.customer.phone, `[SANDBOX TEST]\n${act.body}`, act.buttonLabel, cleanRows, {
          ...(act.header ? { header: act.header } : {}),
          ...(act.footer ? { footer: act.footer } : {}),
        });
        await logMessage(opts.customer.id, "Sandbox List", act.body, res, ctx.number?.id ?? null);
      } else if (act.kind === "cta_url") {
        const check = validateAutomationCtaUrl(act.url, allowedDomains);
        if (check.ok) {
          const res = await sendCtaUrl(
            ctx.cfg,
            opts.customer.phone,
            `[SANDBOX TEST]\n${act.body}`,
            { text: act.buttonText, url: check.normalized },
            { ...(act.footer ? { footer: act.footer } : {}) },
          );
          await logMessage(opts.customer.id, "Sandbox CTA", act.buttonText, res, ctx.number?.id ?? null);
        }
      } else if (act.kind === "media") {
        const stored = await getStoredPublicImage(act.mediaAssetId);
        if (stored && stored.clientId === opts.customer.clientId) {
          const mediaUrl = `/api/upload/${encodeURIComponent(act.mediaAssetId)}`;
          const isPdf = stored.mimeType === "application/pdf" || act.mediaKind === "document";
          const res = await sendMediaMessage(ctx.cfg, opts.customer.phone, mediaUrl, act.caption ? `[SANDBOX TEST]\n${act.caption}` : "[SANDBOX TEST]", {
            mediaType: isPdf ? "document" : "image",
            filename: act.filename || (isPdf ? "brochure.pdf" : "attachment.jpg"),
            mimeType: stored.mimeType,
          });
          await logMessage(opts.customer.id, "Sandbox Media", act.caption || mediaUrl, res, ctx.number?.id ?? null);
        }
      } else if (act.kind === "request_location") {
        const res = await sendLocationRequest(ctx.cfg, opts.customer.phone, `[SANDBOX TEST]\n${act.body}`);
        await logMessage(opts.customer.id, "Sandbox Location Request", act.body, res, ctx.number?.id ?? null);
      }
      // push_sheet, tag, order mutations, and Customer.extra writes are deliberately suppressed by DRAFT_SANDBOX_CAPABILITIES
    }
  }

  return { handled: true, outbound: stepRes.outbound };
}
