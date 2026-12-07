import type { HistoricalTemplateResult, TemplateRenderSnapshotV1 } from "./template-snapshot";

export type InteractiveKind =
  | "BUTTON"
  | "LIST"
  | "CTA_URL"
  | "CATALOG"
  | "ORDER_DETAILS"
  | "ORDER_STATUS"
  | "ADDRESS"
  | "LOCATION"
  | "CALL_PERMISSION";

export type InteractivePresentationSource = "LIVE_SNAPSHOT" | "LEGACY_STATIC_CONTRACT" | "NONE";

export type InteractivePresentationResult =
  | {
      presentationSource: "LIVE_SNAPSHOT";
      isSkippedNotice: false;
      snapshot: TemplateRenderSnapshotV1;
    }
  | {
      presentationSource: "LEGACY_STATIC_CONTRACT";
      isSkippedNotice: false;
      snapshot: TemplateRenderSnapshotV1;
    }
  | {
      presentationSource: "NONE";
      isSkippedNotice: boolean;
      snapshot: null;
    };

export const ORDINARY_FREEFORM_MESSAGE_NAMES = new Set<string>([
  "Typed reply",
  "Media reply",
  "AI auto-reply",
  "Freeform reply",
  "Auto reply",
  "Welcome",
  "Offers stopped",
]);

const LEGACY_STATIC_CONTRACT_MAP = new Map<
  string,
  { type: "CATALOG" | "ORDER_DETAILS" | "ADDRESS" | "LOCATION"; label: string }
>([
  ["Catalogue", { type: "CATALOG", label: "View catalog" }],
  ["Price list", { type: "CATALOG", label: "View catalog" }],
  ["Payment request", { type: "ORDER_DETAILS", label: "Review and pay" }],
  ["Payment reminder", { type: "ORDER_DETAILS", label: "Review and pay" }],
  ["Last payment reminder", { type: "ORDER_DETAILS", label: "Review and pay" }],
  ["Address form", { type: "ADDRESS", label: "Provide address" }],
  ["Address request", { type: "LOCATION", label: "Send location" }],
]);

/**
 * Resolves interactive card presentation without fabricating URLs, phones, amounts,
 * dynamic quick-reply buttons, or stale edited templates.
 */
export function resolveInteractivePresentation(opts: {
  templateId?: string | null;
  templateName: string;
  body: string | null;
  status: string;
  isTemplate: boolean;
  historicalTemplate?: HistoricalTemplateResult;
}): InteractivePresentationResult {
  if (opts.status === "SKIPPED" && opts.body === null) {
    return { presentationSource: "NONE", isSkippedNotice: true, snapshot: null };
  }

  if (opts.historicalTemplate?.source === "SNAPSHOT") {
    return {
      presentationSource: "LIVE_SNAPSHOT",
      isSkippedNotice: false,
      snapshot: opts.historicalTemplate.snapshot,
    };
  }

  // Never synthesize interactive contracts for un-snapshotted Meta templates or edited templates.
  if (opts.isTemplate || opts.templateId) {
    return { presentationSource: "NONE", isSkippedNotice: false, snapshot: null };
  }

  if (opts.body === null) {
    return { presentationSource: "NONE", isSkippedNotice: false, snapshot: null };
  }

  const name = (opts.templateName ?? "").trim();
  const staticContract = LEGACY_STATIC_CONTRACT_MAP.get(name);
  if (!staticContract) {
    return { presentationSource: "NONE", isSkippedNotice: false, snapshot: null };
  }

  // Guard against mis-labeling phone-only price lists ("Call ... to order") as WhatsApp Catalogue cards.
  if (name === "Price list" && !/view\s+catalo(?:g|gue)/i.test(opts.body)) {
    return { presentationSource: "NONE", isSkippedNotice: false, snapshot: null };
  }

  return {
    presentationSource: "LEGACY_STATIC_CONTRACT",
    isSkippedNotice: false,
    snapshot: {
      schemaVersion: 1,
      template: {
        name,
        language: "und",
        category: "INTERACTIVE",
      },
      body: {
        text: opts.body,
        parameters: [],
      },
      buttons: [
        {
          index: 0,
          type: staticContract.type,
          label: staticContract.label,
        },
      ],
    },
  };
}
