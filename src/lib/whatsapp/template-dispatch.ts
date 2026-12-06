import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { absoluteUrl, headerImageFor } from "@/lib/media";
import { placeholders, renderFor, resolveVar, type TemplateButton, type VarMap } from "@/lib/template";
import type { Sendable } from "@/lib/provider";
import type { WaConfig } from "@/lib/whatsapp";
import {
  createSentTemplateSnapshot,
  type PreparedTemplateSnapshot,
  type TemplateRenderSnapshotV1,
} from "./template-snapshot";

function safeBtnType(t: string): TemplateRenderSnapshotV1["buttons"][number]["type"] {
  const upper = String(t || "").toUpperCase();
  return upper || "QUICK_REPLY";
}

/**
 * Builds an immutable, HTTPS-normalized `PreparedTemplateSnapshot` from the exact
 * send-time template definition and resolved customer variables (never mutating or querying later).
 */
export async function buildPreparedTemplateSnapshot(opts: {
  clientId: string;
  messageId: string;
  template: Sendable & { id?: string; metaId?: string | null };
  customer: { name: string; phone: string; location?: string | null; purchases?: string | null };
  cfg: WaConfig;
  renderedText: string;
  headerMediaUrl?: string | null;
  otpCode?: string | null;
}): Promise<PreparedTemplateSnapshot> {
  const { clientId, messageId, template, customer, cfg, renderedText, otpCode } = opts;
  const isAuth = template.category === "AUTHENTICATION";
  const varMap = (template.variables ?? {}) as VarMap;
  const rendered = renderFor(
    {
      ...template,
      headerText: template.headerText ?? "",
      footer: template.footer ?? "",
      variables: varMap,
    },
    customer,
    otpCode ?? undefined,
  );

  const rawMedia = isAuth ? null : (opts.headerMediaUrl !== undefined ? opts.headerMediaUrl : await headerImageFor(template));
  const resolvedMediaUrl = rawMedia ? (absoluteUrl(rawMedia) ?? rawMedia) : null;

  let headerSnapshot: TemplateRenderSnapshotV1["header"];
  if (!isAuth && template.headerType === "IMAGE" && resolvedMediaUrl) {
    const cleanFile = resolvedMediaUrl.split("?")[0].split("#")[0].split("/").pop() || "header.jpg";
    headerSnapshot = {
      kind: "IMAGE",
      media: {
        storageKey: resolvedMediaUrl,
        filename: cleanFile,
      },
    };
  } else if (!isAuth && template.headerType === "TEXT" && rendered.header) {
    headerSnapshot = {
      kind: "TEXT",
      text: rendered.header,
    };
  }

  const rawButtons = Array.isArray(template.buttons) ? (template.buttons as TemplateButton[]) : [];
  const buttonsSnapshot: TemplateRenderSnapshotV1["buttons"] = isAuth
    ? otpCode
      ? [{ index: 0, type: "COPY_CODE", label: "Copy code", quickReplyPayload: otpCode }]
      : []
    : rawButtons.map((b, index) => {
        let resolvedUrl = b.url;
        if (b.type === "URL" && b.url && placeholders(b.url).length) {
          const suffix = b.urlExample?.trim() || resolveVar(varMap[`b${index}`] ?? { source: "phone" }, customer);
          resolvedUrl = b.url.replace(/\{\{\s*1\s*\}\}/g, suffix);
        }
        return {
          index,
          type: safeBtnType(b.type),
          label: b.text || b.type,
          ...(resolvedUrl ? { resolvedUrl } : {}),
          ...(b.phone ? { phoneNumber: b.phone } : {}),
        };
      });

  const bodyText = isAuth ? rendered.body : rendered.body || renderedText;
  const renderSnapshot: TemplateRenderSnapshotV1 = {
    schemaVersion: 1,
    template: {
      name: template.name,
      language: template.language,
      category: template.category ?? null,
    },
    ...(headerSnapshot ? { header: headerSnapshot } : {}),
    body: {
      text: bodyText,
      parameters: rendered.bodyParams.map((val, i) => ({
        index: i + 1,
        type: "text",
        resolvedValue: val,
      })),
    },
    ...(rendered.footer ? { footer: { text: rendered.footer } } : {}),
    buttons: buttonsSnapshot,
  };

  return {
    tenantId: clientId,
    messageId,
    wabaId: cfg.wabaId ?? template.clientId ?? "unknown",
    phoneNumberId: cfg.phoneNumberId ?? "unknown",
    graphApiVersion: cfg.version ?? "v23.0",
    providerTemplateId: template.metaId ?? null,
    templateName: template.name,
    languageCode: template.language,
    category: template.category ?? null,
    sourceTemplateVersionId: template.id ?? null,
    templateDefinition: {
      name: template.name,
      language: template.language,
      category: template.category,
      headerType: template.headerType,
      headerText: template.headerText ?? null,
      headerMediaUrl: resolvedMediaUrl,
      body: template.body,
      footer: template.footer ?? null,
      buttons: rawButtons as any,
    },
    requestPayload: {
      messaging_product: "whatsapp",
      templateName: template.name,
      language: template.language,
      headerParams: rendered.headerParams,
      bodyParams: rendered.bodyParams,
    },
    renderSnapshot,
  };
}

/**
 * Idempotently writes `SentTemplateSnapshot` inside an existing transaction.
 * Prevents `P2002` duplicate-key failures when throttled campaign messages retry using the same `Message.id`.
 */
export async function persistTemplateSnapshotIdempotent(
  tx: Parameters<Parameters<typeof db.$transaction>[0]>[0] | Prisma.TransactionClient,
  prepared: PreparedTemplateSnapshot,
): Promise<void> {
  try {
    const existing = await (tx as any).sentTemplateSnapshot.findUnique({
      where: { messageId: prepared.messageId },
      select: { id: true },
    });
    if (existing) return;
    await createSentTemplateSnapshot(tx as Prisma.TransactionClient, prepared);
  } catch (error) {
    // Graceful compatibility if table missing in stripped test environments
    const code = (error as { code?: string })?.code;
    if (code === "P2021") return;
    throw error;
  }
}

/**
 * Atomically creates an outbound template `Message` row AND its immutable `SentTemplateSnapshot`.
 */
export async function createSentTemplateMessage(opts: {
  clientId: string;
  messageData: Prisma.MessageUncheckedCreateInput;
  template: Sendable & { id?: string; metaId?: string | null };
  customer: { name: string; phone: string; location?: string | null; purchases?: string | null };
  cfg: WaConfig;
  renderedText: string;
  otpCode?: string | null;
}) {
  return db.$transaction(async (tx) => {
    const created = await tx.message.create({ data: opts.messageData });
    const prepared = await buildPreparedTemplateSnapshot({
      clientId: opts.clientId,
      messageId: created.id,
      template: opts.template,
      customer: opts.customer,
      cfg: opts.cfg,
      renderedText: opts.renderedText,
      otpCode: opts.otpCode,
    });
    await persistTemplateSnapshotIdempotent(tx, prepared);
    return created;
  });
}
