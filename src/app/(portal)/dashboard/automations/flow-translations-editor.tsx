"use client";

import { useState } from "react";
import { Globe } from "@/components/icons";
import { FLOW_LIMITS, type BotGraphV1 } from "@/lib/engine/flow-schema";
import { SUPPORTED_GLOBAL_LOCALES, type FlowTranslationsMap, type LocalizedNodeOverlay } from "@/lib/engine/i18n-flow";
import { T } from "../portal-ui";

export function FlowTranslationsEditor({
  graph,
  enabledLocales,
  defaultLocale,
  canManage,
  onChangeTranslations,
}: {
  graph: BotGraphV1;
  enabledLocales: string[];
  defaultLocale: string;
  canManage: boolean;
  onChangeTranslations: (next: FlowTranslationsMap) => void;
}) {
  const translatableLocales = enabledLocales.filter((l) => l !== defaultLocale);
  const availableChoices =
    translatableLocales.length > 0
      ? translatableLocales
      : SUPPORTED_GLOBAL_LOCALES.filter((l) => l.languageTag !== defaultLocale).map((l) => l.languageTag);

  const [selectedLocale, setSelectedLocale] = useState<string>(availableChoices[0] || "ta-IN");
  const [open, setOpen] = useState(false);
  const currentTranslations: FlowTranslationsMap = graph.translations ?? {};
  const nodeMap = currentTranslations[selectedLocale] ?? {};

  function patchNodeOverlay(nodeId: string, patch: Partial<LocalizedNodeOverlay>) {
    const prevNode = nodeMap[nodeId] ?? {};
    onChangeTranslations({
      ...currentTranslations,
      [selectedLocale]: {
        ...nodeMap,
        [nodeId]: { ...prevNode, ...patch },
      },
    });
  }

  return (
    <section className="card" style={{ padding: 14 }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe aria-hidden style={{ width: 16, height: 16 }} />
          <div>
            <strong className="text-sm">
              <T ta="பன்மொழி மொழிபெயர்ப்பு">Flow Multi-Language Overlays</T>
            </strong>
            <p className="muted small">
              Translate node text &amp; button labels once — button routing IDs stay identical globally.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label="Translation target language"
            value={selectedLocale}
            onChange={(e) => {
              setSelectedLocale(e.target.value);
              setOpen(true);
            }}
            style={{ width: 210 }}
          >
            {availableChoices.map((tag) => {
              const meta = SUPPORTED_GLOBAL_LOCALES.find((l) => l.languageTag === tag);
              return (
                <option key={tag} value={tag}>
                  {meta ? `${meta.displayName} (${tag})` : tag}
                </option>
              );
            })}
          </select>
          <button type="button" className="btn sm ghost" onClick={() => setOpen((v) => !v)}>
            {open ? "Hide" : "Edit Translations"}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-3 pt-3 border-t border-line space-y-3">
          {graph.nodes.map((node) => {
            if (node.type === "condition" || node.type === "action" || node.type === "send_template" || node.type === "wait" || node.type === "http_request" || node.type === "ab_split" || node.type === "call_flow") return null;
            const ov = nodeMap[node.id] ?? {};
            const baseText =
              node.type === "send_message"
                ? node.text
                : node.type === "collect_input" || node.type === "request_location"
                  ? node.promptText
                  : node.type === "ai_agent"
                    ? node.welcomePrompt || node.systemGoal
                    : node.type === "handoff"
                      ? node.replyText
                      : node.body;
            return (
              <div key={node.id} className="rounded-control border border-line bg-sunken/35 p-2.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <strong>{node.label}</strong>
                  <span className="pill mute">{node.type}</span>
                </div>
                <p className="muted truncate">Default ({defaultLocale}): {baseText}</p>
                <textarea
                  rows={2}
                  disabled={!canManage}
                  placeholder={`Translated text in ${selectedLocale} (leave blank to fall back to ${defaultLocale})`}
                  value={
                    node.type === "send_message"
                      ? (ov.text ?? "")
                      : node.type === "collect_input" || node.type === "ai_agent" || node.type === "request_location"
                        ? (ov.promptText ?? "")
                        : node.type === "handoff"
                          ? (ov.replyText ?? "")
                          : (ov.body ?? "")
                  }
                  onChange={(e) => {
                    const val = e.target.value;
                    if (node.type === "send_message") patchNodeOverlay(node.id, { text: val });
                    else if (node.type === "collect_input" || node.type === "ai_agent" || node.type === "request_location") patchNodeOverlay(node.id, { promptText: val });
                    else if (node.type === "handoff") patchNodeOverlay(node.id, { replyText: val });
                    else patchNodeOverlay(node.id, { body: val });
                  }}
                />
                {node.type === "interactive_buttons" && (
                  <div className="grid gap-1.5 sm:grid-cols-3">
                    {node.buttons.map((b) => (
                      <div key={b.id} className="field">
                        <label>Button: &ldquo;{b.title}&rdquo; (max {FLOW_LIMITS.maxButtonTitleChars})</label>
                        <input
                          type="text"
                          disabled={!canManage}
                          maxLength={FLOW_LIMITS.maxButtonTitleChars}
                          placeholder={b.title}
                          value={ov.buttonLabels?.[b.id] ?? ""}
                          onChange={(e) =>
                            patchNodeOverlay(node.id, {
                              buttonLabels: { ...(ov.buttonLabels ?? {}), [b.id]: e.target.value },
                            })
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
