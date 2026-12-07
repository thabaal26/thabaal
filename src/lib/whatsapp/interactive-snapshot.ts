import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import type { WaConfig } from "@/lib/whatsapp";
import { ORDINARY_FREEFORM_MESSAGE_NAMES, type InteractiveKind } from "./interactive-presentation";
import { persistTemplateSnapshotIdempotent } from "./template-dispatch";
import type { JsonValue, PreparedTemplateSnapshot, TemplateRenderSnapshotV1 } from "./template-snapshot";

export interface InteractiveSnapshotButtonInput {
  type:
    | "QUICK_REPLY"
    | "URL"
    | "PHONE_NUMBER"
    | "COPY_CODE"
    | "ORDER_DETAILS"
    | "ORDER_STATUS"
    | "CATALOG"
    | "ADDRESS"
    | "LOCATION"
    | "LIST"
    | "CALL_PERMISSION"
    | string;
  label: string;
  resolvedUrl?: string;
  phoneNumber?: string;
  quickReplyPayload?: string;
}

export interface InteractiveSpec {
  templateName: string;
  interactiveKind: InteractiveKind;
  body: string;
  headerText?: string | null;
  footerText?: string | null;
  requestPayload: JsonValue;
  buttons: InteractiveSnapshotButtonInput[];
}

export function buildInteractiveButtonsSpec(opts: {
  templateName: string;
  body: string;
  buttons: Array<{ id: string; title: string }>;
  header?: string | null;
  footer?: string | null;
}): InteractiveSpec {
  const buttons = opts.buttons.map((b) => ({
    id: b.id.slice(0, 256),
    title: b.title.slice(0, 20),
  }));
  return {
    templateName: opts.templateName,
    interactiveKind: "BUTTON",
    body: opts.body,
    headerText: opts.header?.trim() || null,
    footerText: opts.footer?.trim() || null,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "button",
        ...(opts.header?.trim() ? { header: { type: "text", text: opts.header.trim().slice(0, 60) } } : {}),
        body: { text: opts.body.slice(0, 1024) },
        ...(opts.footer?.trim() ? { footer: { text: opts.footer.trim().slice(0, 60) } } : {}),
        action: {
          buttons: buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })),
        },
      },
    },
    buttons: buttons.map((b) => ({
      type: "QUICK_REPLY",
      label: b.title,
      quickReplyPayload: b.id,
    })),
  };
}

export function buildInteractiveListSpec(opts: {
  templateName: string;
  body: string;
  buttonLabel: string;
  rows: Array<{ id: string; title: string; description?: string }>;
  sectionTitle?: string;
  header?: string | null;
  footer?: string | null;
}): InteractiveSpec {
  const cleanButton = opts.buttonLabel.slice(0, 20);
  const cleanRows = opts.rows.slice(0, 10).map((r) => ({
    id: r.id.slice(0, 200),
    title: r.title.slice(0, 24),
    ...(r.description ? { description: r.description.slice(0, 72) } : {}),
  }));
  return {
    templateName: opts.templateName,
    interactiveKind: "LIST",
    body: opts.body,
    headerText: opts.header?.trim() || null,
    footerText: opts.footer?.trim() || null,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "list",
        ...(opts.header?.trim() ? { header: { type: "text", text: opts.header.trim().slice(0, 60) } } : {}),
        body: { text: opts.body.slice(0, 4096) },
        ...(opts.footer?.trim() ? { footer: { text: opts.footer.trim().slice(0, 60) } } : {}),
        action: {
          button: cleanButton,
          sections: [
            {
              title: (opts.sectionTitle ?? "Options").slice(0, 24),
              rows: cleanRows,
            },
          ],
        },
      },
    },
    buttons: [
      { type: "LIST", label: cleanButton },
      ...cleanRows.map((r) => ({
        type: "QUICK_REPLY",
        label: r.title,
        quickReplyPayload: r.id,
      })),
    ],
  };
}

export function buildCtaUrlSpec(opts: {
  templateName: string;
  body: string;
  buttonText: string;
  url: string;
  header?: string | null;
  footer?: string | null;
}): InteractiveSpec {
  const cleanLabel = opts.buttonText.slice(0, 20);
  return {
    templateName: opts.templateName,
    interactiveKind: "CTA_URL",
    body: opts.body,
    headerText: opts.header?.trim() || null,
    footerText: opts.footer?.trim() || null,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "cta_url",
        ...(opts.header?.trim() ? { header: { type: "text", text: opts.header.trim().slice(0, 60) } } : {}),
        body: { text: opts.body.slice(0, 1024) },
        ...(opts.footer?.trim() ? { footer: { text: opts.footer.trim().slice(0, 60) } } : {}),
        action: {
          name: "cta_url",
          parameters: { display_text: cleanLabel, url: opts.url },
        },
      },
    },
    buttons: [{ type: "URL", label: cleanLabel, resolvedUrl: opts.url }],
  };
}

export function buildCatalogSpec(opts: { templateName?: string; body: string }): InteractiveSpec {
  return {
    templateName: opts.templateName ?? "Catalogue",
    interactiveKind: "CATALOG",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "catalog_message",
        body: { text: opts.body.slice(0, 1024) },
        action: { name: "catalog_message" },
      },
    },
    buttons: [{ type: "CATALOG", label: "View catalog" }],
  };
}

export function buildPaymentOrderDetailsSpec(opts: {
  templateName: string;
  body: string;
  referenceId: string;
  amount: number;
  currency?: string;
}): InteractiveSpec {
  const cur = opts.currency ?? "INR";
  return {
    templateName: opts.templateName,
    interactiveKind: "ORDER_DETAILS",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "order_details",
        body: { text: opts.body.slice(0, 1024) },
        action: {
          name: "review_and_pay",
          parameters: {
            reference_id: opts.referenceId,
            currency: cur,
            total_amount: { value: Math.round(opts.amount * 100), offset: 100 },
          },
        },
      },
    },
    buttons: [{ type: "ORDER_DETAILS", label: "Review and pay" }],
  };
}

export function buildOrderStatusSpec(opts: {
  templateName: string;
  body: string;
  referenceId: string;
  status: string;
  description?: string;
}): InteractiveSpec {
  return {
    templateName: opts.templateName,
    interactiveKind: "ORDER_STATUS",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "order_status",
        body: { text: opts.body.slice(0, 1024) },
        action: {
          name: "review_order",
          parameters: {
            reference_id: opts.referenceId,
            order: {
              status: opts.status,
              ...(opts.description ? { description: opts.description } : {}),
            },
          },
        },
      },
    },
    buttons: [],
  };
}

export function buildAddressFormSpec(opts: { templateName: string; body: string }): InteractiveSpec {
  return {
    templateName: opts.templateName,
    interactiveKind: "ADDRESS",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "address_message",
        body: { text: opts.body.slice(0, 1024) },
        action: { name: "address_message", parameters: { country: "IN" } },
      },
    },
    buttons: [{ type: "ADDRESS", label: "Provide address" }],
  };
}

export function buildLocationRequestSpec(opts: { templateName: string; body: string }): InteractiveSpec {
  return {
    templateName: opts.templateName,
    interactiveKind: "LOCATION",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "location_request_message",
        body: { text: opts.body.slice(0, 1024) },
        action: { name: "send_location" },
      },
    },
    buttons: [{ type: "LOCATION", label: "Send location" }],
  };
}

export function buildCallPermissionSpec(opts: { templateName?: string; body: string }): InteractiveSpec {
  return {
    templateName: opts.templateName ?? "Call permission",
    interactiveKind: "CALL_PERMISSION",
    body: opts.body,
    requestPayload: {
      messaging_product: "whatsapp",
      type: "interactive",
      interactive: {
        type: "call_permission_request",
        body: { text: opts.body.slice(0, 1024) },
        action: { name: "call_permission_request" },
      },
    },
    buttons: [{ type: "CALL_PERMISSION", label: "Allow calls" }],
  };
}

export function buildPreparedInteractiveSnapshot(opts: {
  clientId: string;
  messageId: string;
  cfg?: Pick<Partial<WaConfig>, "wabaId" | "phoneNumberId" | "version"> | null;
  spec: InteractiveSpec;
}): PreparedTemplateSnapshot {
  const { clientId, messageId, cfg, spec } = opts;
  if (ORDINARY_FREEFORM_MESSAGE_NAMES.has(spec.templateName.trim())) {
    throw new Error(`Ordinary text message "${spec.templateName}" cannot be classified as INTERACTIVE`);
  }

  const renderSnapshot: TemplateRenderSnapshotV1 = {
    schemaVersion: 1,
    template: {
      name: spec.templateName,
      language: "und",
      category: "INTERACTIVE",
    },
    ...(spec.headerText ? { header: { kind: "TEXT", text: spec.headerText } } : {}),
    body: {
      text: spec.body,
      parameters: [],
    },
    ...(spec.footerText ? { footer: { text: spec.footerText } } : {}),
    buttons: spec.buttons.map((b, index) => ({
      index,
      type: String(b.type || "QUICK_REPLY").toUpperCase(),
      label: b.label,
      ...(b.resolvedUrl ? { resolvedUrl: b.resolvedUrl } : {}),
      ...(b.phoneNumber ? { phoneNumber: b.phoneNumber } : {}),
      ...(b.quickReplyPayload ? { quickReplyPayload: b.quickReplyPayload } : {}),
    })),
    provenance: {
      kind: "SEND_TIME",
    },
  };

  return {
    tenantId: clientId,
    messageId,
    wabaId: cfg?.wabaId ?? clientId,
    phoneNumberId: cfg?.phoneNumberId ?? "unknown",
    graphApiVersion: cfg?.version ?? "v23.0",
    providerTemplateId: null,
    templateName: spec.templateName,
    languageCode: "und",
    category: "INTERACTIVE",
    sourceTemplateVersionId: null,
    templateDefinition: {
      kind: "INTERACTIVE",
      interactiveType: spec.interactiveKind,
      label: spec.templateName,
    },
    requestPayload: spec.requestPayload,
    renderSnapshot,
  };
}

/**
 * Atomically creates an outbound interactive `Message` AND its immutable `SentTemplateSnapshot`
 * with `category = "INTERACTIVE"` and `sourceTemplateVersionId = null`.
 * Call AFTER Meta HTTP dispatch completes so no network I/O runs inside a DB transaction.
 */
export async function createSentInteractiveMessage(opts: {
  clientId: string;
  messageData: Prisma.MessageUncheckedCreateInput;
  cfg?: Pick<Partial<WaConfig>, "wabaId" | "phoneNumberId" | "version"> | null;
  spec: InteractiveSpec;
}) {
  return db.$transaction(async (tx) => {
    const created = await tx.message.create({ data: opts.messageData });
    const prepared = buildPreparedInteractiveSnapshot({
      clientId: opts.clientId,
      messageId: created.id,
      cfg: opts.cfg,
      spec: opts.spec,
    });
    await persistTemplateSnapshotIdempotent(tx, prepared);
    return created;
  });
}
