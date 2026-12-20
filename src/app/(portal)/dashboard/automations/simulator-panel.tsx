"use client";

import { useState, useTransition } from "react";
import { AlertCircle, AlertTriangle, CheckCheck, CheckCircle2, FileText, ImageIcon, MapPin, RotateCcw, Send, Sparkles, Upload } from "@/components/icons";
import { toastResult } from "@/components/toast";
import type { OutboundAction, SimulateSequenceInput } from "@/lib/engine/flow-engine-core";
import type { BotGraphV1, LocaleCode } from "@/lib/engine/flow-schema";
import { formatActionForWahaText } from "@/lib/engine/waha-adapter";
import { simulateBotFlowAction } from "../actions/automation";
import { T, useLang } from "../portal-ui";

type SimTurnView = {
  turn: number;
  input: SimulateSequenceInput;
  status: string;
  outbound: OutboundAction[];
  waitingAtNodeId: string | null;
  lastNodeId?: string | null;
  summary?: string;
  trace?: { nodeId: string; event: string }[];
};

export function SimulatorPanel({
  shopName,
  flowId,
  flowName,
  draftGraph,
  locale,
  enabledLocales = ["en-IN", "ta-IN"],
  defaultLocale = "en-IN",
  provider = "META",
  validationErrors,
  validationWarnings,
}: {
  shopName: string;
  flowId: string;
  flowName: string;
  draftGraph: BotGraphV1;
  locale: LocaleCode;
  enabledLocales?: string[];
  defaultLocale?: string;
  provider?: "META" | "LOCAL";
  validationErrors: string[];
  validationWarnings: string[];
}) {
  const isTa = useLang() === "ta";
  const [simLocaleTag, setSimLocaleTag] = useState<string>(defaultLocale);
  const [inputs, setInputs] = useState<SimulateSequenceInput[]>([]);
  const [turns, setTurns] = useState<SimTurnView[]>([]);
  const [faqHit, setFaqHit] = useState<{ question: string; answer: string } | null>(null);
  const [draftMsg, setDraftMsg] = useState("");
  const [pending, start] = useTransition();

  const [showFixtures, setShowFixtures] = useState(false);
  const [shopOpenFix, setShopOpenFix] = useState(true);
  const [hasOrderFix, setHasOrderFix] = useState(false);
  const [tagsFix, setTagsFix] = useState("");
  const [simProviderFix, setSimProviderFix] = useState<"META" | "LOCAL">(provider);
  const [simHttpFix, setSimHttpFix] = useState<"ok" | "fail">("ok");

  function runSequence(
    nextInputs: SimulateSequenceInput[],
    overrideLocale?: string,
    overrideFixtures?: { shopOpen?: boolean; hasOpenOrder?: boolean; customerTags?: string; simProvider?: "META" | "LOCAL"; simHttpOutcome?: "ok" | "fail" },
  ) {
    setInputs(nextInputs);
    setFaqHit(null);
    const fxShopOpen = overrideFixtures?.shopOpen ?? shopOpenFix;
    const fxHasOrder = overrideFixtures?.hasOpenOrder ?? hasOrderFix;
    const fxTagsRaw = overrideFixtures?.customerTags ?? tagsFix;
    const fxProv = overrideFixtures?.simProvider ?? simProviderFix;
    const fxHttp = overrideFixtures?.simHttpOutcome ?? simHttpFix;
    const tagsArr = fxTagsRaw.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);

    start(async () => {
      const res = await simulateBotFlowAction({
        flowId,
        flowName,
        draftGraph,
        inputs: nextInputs,
        locale,
        localeTag: overrideLocale ?? simLocaleTag,
        fixtures: {
          shopOpen: fxShopOpen,
          hasOpenOrder: fxHasOrder,
          customerTags: tagsArr,
          simProvider: fxProv,
          simHttpOutcome: fxHttp,
        },
      });
      if (!res.ok) {
        toastResult({ ok: false, message: res.message || "Simulation failed." });
        return;
      }
      const mapped: SimTurnView[] = (res.turns ?? []).map((t, idx) => ({
        turn: t.turn,
        input: nextInputs[idx],
        status: t.status,
        outbound: t.outbound,
        waitingAtNodeId: t.waitingAtNodeId,
        lastNodeId: t.lastNodeId,
        summary: t.summary,
        trace: t.trace,
      }));
      setTurns(mapped);
      setFaqHit(res.faqFallback ?? null);
    });
  }

  function sendText(text: string) {
    const clean = text.trim();
    if (!clean) return;
    setDraftMsg("");
    runSequence([...inputs, { kind: "text", text: clean }]);
  }

  function clickChoice(choiceId: string, label: string) {
    runSequence([...inputs, { kind: "button", text: label, buttonPayload: choiceId }]);
  }

  function sendSampleMedia(kind: "pdf" | "image") {
    const count = inputs.filter((i) => i.kind === "media").length + 1;
    const isPdf = kind === "pdf";
    runSequence([
      ...inputs,
      {
        kind: "media",
        text: isPdf ? `[Document: sample-prescription-${count}.pdf]` : `[Photo: prescription-page-${count}.jpg]`,
        media: {
          id: `sim-media-${count}`,
          type: isPdf ? "document" : "image",
          mimeType: isPdf ? "application/pdf" : "image/jpeg",
        },
      },
    ]);
  }

  function sendSampleLocation() {
    runSequence([
      ...inputs,
      {
        kind: "text",
        text: "[Location Pin: 9.92520, 78.11980]",
        location: { latitude: 9.9252, longitude: 78.1198, name: "Storefront Pin", address: "Anna Nagar" },
      },
    ]);
  }

  function sendSampleFlowSubmit() {
    runSequence([
      ...inputs,
      {
        kind: "button",
        text: "[Submitted WhatsApp Form]",
        flowReply: { responseJson: JSON.stringify({ full_name: "Karthik", quantity: "2" }) },
      },
    ]);
  }

  function sendWaitResume() {
    runSequence([
      ...inputs,
      {
        kind: "text",
        text: "[Simulated Wait Timer Elapsed]",
        timerResumed: true,
      },
    ]);
  }

  const lastWaiting = turns.length ? turns[turns.length - 1].waitingAtNodeId : null;
  const waitingNode = lastWaiting ? draftGraph.nodes.find((n) => n.id === lastWaiting) ?? null : null;
  const waitingNodeLabel = waitingNode?.label ?? lastWaiting;
  const hasMetaOnlyOnWaha =
    simProviderFix === "LOCAL" &&
    draftGraph.nodes.some((n) => n.type === "whatsapp_flow" || n.type === "send_template");

  return (
    <section className="card" style={{ padding: 16 }}>
      <div className="hd" style={{ marginBottom: 10 }}>
        <div>
          <h2 style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 16 }}>
            <Sparkles aria-hidden style={{ width: 16, height: 16 }} />
            <T ta="உரையாடல் சோதனை">Live Chat Simulator</T>
          </h2>
          <p className="muted small">
            <T ta="வாடிக்கையாளர் போல பேசி, பொத்தான்களை அழுத்தி, கோப்புகளை அனுப்பி சோதிக்கவும்.">
              Test greetings, buttons, Tamil/English text, and multi-page uploads without sending real messages.
            </T>
          </p>
        </div>
        {inputs.length > 0 && (
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              setInputs([]);
              setTurns([]);
              setFaqHit(null);
            }}
          >
            <RotateCcw aria-hidden style={{ width: 14, height: 14 }} />
            <T ta="மீட்டமை">Reset</T>
          </button>
        )}
      </div>

      {/* Structural validation & preview language status */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6, marginBottom: 12 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {validationErrors.length === 0 ? (
            <span className="pill ok" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <CheckCircle2 aria-hidden style={{ width: 13, height: 13 }} />
              <T ta="வெளியிடத் தயார்">Ready to Publish</T>
            </span>
          ) : (
            <span
              className="pill bad"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                maxWidth: "100%",
                whiteSpace: "normal",
                textAlign: "left",
                lineHeight: 1.35,
                overflowWrap: "anywhere",
              }}
            >
              <AlertCircle aria-hidden style={{ width: 13, height: 13, flexShrink: 0 }} />
              {validationErrors[0]}
            </span>
          )}
          {validationWarnings.length > 0 && (
            <span className="pill warn">{validationWarnings[0]}</span>
          )}
          <button
            type="button"
            className="btn sm ghost"
            aria-expanded={showFixtures}
            onClick={() => setShowFixtures((v) => !v)}
          >
            {showFixtures ? "Hide Fixtures" : "Fixtures"}
          </button>
        </div>
        {enabledLocales.length > 1 && (
          <select
            aria-label="Simulator preview language"
            value={simLocaleTag}
            onChange={(e) => {
              const nextTag = e.target.value;
              setSimLocaleTag(nextTag);
              if (inputs.length > 0) runSequence(inputs, nextTag);
            }}
            style={{ width: 128, fontSize: 12 }}
          >
            {enabledLocales.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
        )}
      </div>

      {showFixtures && (
        <div className="mb-3 rounded-control border border-line bg-sunken/40 p-2.5 space-y-2 text-xs">
          <div className="flex flex-wrap gap-3 items-center">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={shopOpenFix}
                onChange={(e) => {
                  setShopOpenFix(e.target.checked);
                  if (inputs.length > 0) runSequence(inputs, undefined, { shopOpen: e.target.checked });
                }}
              />
              Shop Open
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={hasOrderFix}
                onChange={(e) => {
                  setHasOrderFix(e.target.checked);
                  if (inputs.length > 0) runSequence(inputs, undefined, { hasOpenOrder: e.target.checked });
                }}
              />
              Open Order
            </label>
            <select
              aria-label="Simulate provider"
              value={simProviderFix}
              style={{ width: 112, fontSize: 11 }}
              onChange={(e) => {
                const p = e.target.value as "META" | "LOCAL";
                setSimProviderFix(p);
                if (inputs.length > 0) runSequence(inputs, undefined, { simProvider: p });
              }}
            >
              <option value="META">Meta API</option>
              <option value="LOCAL">WAHA (Text)</option>
            </select>
            <select
              aria-label="Simulate HTTP outcome"
              value={simHttpFix}
              style={{ width: 112, fontSize: 11 }}
              onChange={(e) => {
                const o = e.target.value as "ok" | "fail";
                setSimHttpFix(o);
                if (inputs.length > 0) runSequence(inputs, undefined, { simHttpOutcome: o });
              }}
            >
              <option value="ok">HTTP: Succeed</option>
              <option value="fail">HTTP: Fail</option>
            </select>
          </div>
          <input
            type="text"
            aria-label="Simulated customer tags"
            value={tagsFix}
            placeholder="Customer tags e.g. vip-buyer, wholesale"
            onChange={(e) => setTagsFix(e.target.value)}
            style={{ fontSize: 11 }}
          />
        </div>
      )}

      {hasMetaOnlyOnWaha && (
        <div className="mb-2.5 rounded-control border border-red-500/35 bg-red-500/10 p-2 text-xs flex items-center gap-1.5">
          <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
          <span>WAHA cannot run WhatsApp Flow or Meta Template steps. Switch provider to Meta Cloud API or replace those nodes.</span>
        </div>
      )}

      {/* WhatsApp phone preview */}
      <div className="w-full rounded-card border border-line overflow-hidden shadow-card">
        <div className="flex items-center justify-between bg-wa-bar px-3.5 py-2.5 text-white">
          <div className="flex items-center gap-2">
            <span aria-hidden className="grid size-7 place-items-center rounded-full bg-white/20 text-xs font-semibold">
              {shopName.slice(0, 1).toUpperCase()}
            </span>
            <div>
              <p className="text-sm font-medium leading-tight">{shopName}</p>
              <p className="text-2xs text-white/80">
                {pending ? (isTa ? "சோதிக்கிறது..." : "Simulating...") : isTa ? "பரிசோதனை அரட்டை" : "Draft Preview"}
              </p>
            </div>
          </div>
          {waitingNodeLabel && (
            <span className="rounded-full bg-white/15 px-2 py-0.5 text-2xs text-white">
              Waiting: {waitingNodeLabel}
            </span>
          )}
        </div>

        <div className="chat-wall p-3 space-y-2.5 min-h-[280px] max-h-[420px] overflow-y-auto">
          {turns.length === 0 && (
            <div className="mx-auto my-8 max-w-[260px] rounded-control bg-white/90 dark:bg-card p-3 text-center text-xs text-muted shadow-sm">
              <T ta="தொடங்க கீழே உள்ள மாதிரி செய்தியை அழுத்தவும் அல்லது தட்டச்சு செய்யவும்.">
                Tap a quick starter below or type a customer message to test this flow step by step.
              </T>
            </div>
          )}

          {turns.map((t) => (
            <div key={t.turn} className="space-y-2">
              {/* Simulated customer bubble (right-aligned) */}
              <div className="flex justify-end">
                <div className="max-w-[82%] rounded-control rounded-tr-sm bg-[#d9fdd3] dark:bg-[#005c4b] px-3 py-1.5 text-sm text-[#111b21] dark:text-[#e9edef] shadow-card">
                  <p className="whitespace-pre-wrap break-words">{t.input.text}</p>
                  <p className="mt-0.5 flex items-center justify-end gap-0.5 text-2xs opacity-65">
                    10:{String(10 + t.turn).padStart(2, "0")} <CheckCheck aria-hidden className="size-3.5" />
                  </p>
                </div>
              </div>

              {/* Bot replies (left-aligned) */}
              {t.outbound.length === 0 && (
                <div className="flex justify-start">
                  <div className="max-w-[85%] rounded-control bg-bubble px-3 py-2 text-xs text-muted shadow-card">
                    {t.status === "not_matched" ? (
                      faqHit && t.turn === turns.length ? (
                        <div className="text-ink space-y-1">
                          <span className="pill info">FAQ Match</span>
                          <p className="whitespace-pre-wrap text-sm">{faqHit.answer}</p>
                        </div>
                      ) : (
                        <span>No step matched here (built-in assistant / FAQ fallback applies).</span>
                      )
                    ) : (
                      <span>({t.status})</span>
                    )}
                  </div>
                </div>
              )}

              {t.outbound.map((act, idx) => (
                <div key={idx} className="flex justify-start">
                  {(act.kind === "send_template" || act.kind === "whatsapp_flow") && simProviderFix === "LOCAL" ? (
                    <div className="rounded-control border border-red-500/35 bg-red-500/10 px-2.5 py-1.5 text-xs">
                      Blocked on WAHA: {act.kind} requires Meta Cloud API.
                    </div>
                  ) : simProviderFix === "LOCAL" &&
                    (act.kind === "interactive_buttons" || act.kind === "interactive_list" || act.kind === "cta_url" || act.kind === "request_location") ? (
                    <div className="max-w-[85%] rounded-control rounded-tl-sm bg-bubble px-3 py-2 text-xs text-ink shadow-card whitespace-pre-wrap">
                      <span className="pill warn mr-1.5">WAHA Fallback</span>
                      {formatActionForWahaText(act)}
                    </div>
                  ) : act.kind === "text" || act.kind === "media" ? (
                    <div className="max-w-[85%] overflow-hidden rounded-control rounded-tl-sm bg-bubble text-sm text-ink shadow-card">
                      {act.kind === "media" && (
                        <div className="flex items-center gap-2 border-b border-line bg-sunken/70 px-3 py-2 text-xs text-muted">
                          {act.mediaKind === "document" ? (
                            <FileText aria-hidden className="size-4 shrink-0" />
                          ) : (
                            <ImageIcon aria-hidden className="size-4 shrink-0" />
                          )}
                          <span className="truncate">{act.filename || act.mediaAssetId}</span>
                        </div>
                      )}
                      <div className="px-3 py-2">
                        <p className="whitespace-pre-wrap break-words">{act.kind === "text" ? act.text : act.caption || "Sent attachment"}</p>
                      </div>
                    </div>
                  ) : act.kind === "interactive_buttons" ? (
                    <div className="max-w-[85%] overflow-hidden rounded-control rounded-tl-sm bg-bubble text-sm text-ink shadow-card">
                      <div className="px-3 py-2">
                        {act.header && <p className="mb-1 font-bold">{act.header}</p>}
                        <p className="whitespace-pre-wrap break-words">{act.body}</p>
                        {act.footer && <p className="mt-1 text-xs text-muted">{act.footer}</p>}
                      </div>
                      {act.buttons.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          disabled={pending}
                          onClick={() => clickChoice(b.id, b.title)}
                          className="flex w-full items-center justify-center gap-1.5 border-t border-line py-2 text-sm font-medium text-wa-link hover:bg-sunken/40 cursor-pointer"
                        >
                          {b.title}
                        </button>
                      ))}
                    </div>
                  ) : act.kind === "interactive_list" ? (
                    <div className="max-w-[85%] overflow-hidden rounded-control rounded-tl-sm bg-bubble text-sm text-ink shadow-card">
                      <div className="px-3 py-2">
                        {act.header && <p className="mb-1 font-bold">{act.header}</p>}
                        <p className="whitespace-pre-wrap break-words">{act.body}</p>
                        {act.footer && <p className="mt-1 text-xs text-muted">{act.footer}</p>}
                      </div>
                      {act.rows.map((r) => (
                        <button
                          key={r.id}
                          type="button"
                          disabled={pending}
                          onClick={() => clickChoice(r.id, r.title)}
                          className="flex w-full flex-col items-start border-t border-line px-3 py-1.5 text-left hover:bg-sunken/40 cursor-pointer"
                        >
                          <span className="text-sm font-medium text-wa-link">{r.title}</span>
                          {r.description && <span className="text-xs text-muted">{r.description}</span>}
                        </button>
                      ))}
                    </div>
                  ) : act.kind === "cta_url" ? (
                    <div className="max-w-[85%] overflow-hidden rounded-control rounded-tl-sm bg-bubble text-sm text-ink shadow-card">
                      <div className="px-3 py-2">
                        <p className="whitespace-pre-wrap break-words">{act.body}</p>
                        {act.footer && <p className="mt-1 text-xs text-muted">{act.footer}</p>}
                      </div>
                      <div className="flex items-center justify-center gap-1.5 border-t border-line py-2 text-sm font-medium text-wa-link">
                        <span>{act.buttonText}</span>
                        <span className="text-2xs text-muted truncate max-w-[140px]">({act.url})</span>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-control border border-line bg-sunken px-2.5 py-1.5 text-xs text-muted">
                      {act.kind === "handoff"
                        ? `Human handoff (${act.pauseMinutes ? `${Math.round(act.pauseMinutes / 60)}h pause` : "paused"})${act.applyTag ? ` + tag "${act.applyTag}"` : ""}`
                        : act.kind === "tag"
                          ? `Added tag: ${act.tag}`
                          : act.kind === "push_sheet"
                            ? `Queued Google Sheet row (${act.mappings.map((m) => m.column).join(", ")})`
                            : act.kind === "builtin_catalogue"
                              ? "Triggered built-in WhatsApp Catalogue"
                              : act.kind === "builtin_reorder"
                                ? "Triggered Quick Reorder"
                                : act.kind === "request_location"
                                  ? `Requested GPS Location Pin: "${act.body}"`
                                  : act.kind === "whatsapp_flow"
                                    ? `Sent WhatsApp Flow Form "${act.ctaText}" (ID ${act.metaFlowId})`
                                    : act.kind === "send_template"
                                      ? `Queued Template "${act.templateName}"`
                                      : act.kind === "schedule_wait"
                                        ? `Scheduled Wait Delay (${act.delayMinutes}m)`
                                        : `Opt-out scope: ${act.scope}`}
                    </div>
                  )}
                </div>
              ))}
              {t.trace && t.trace.length > 0 && (
                <div className="text-[10px] muted px-1">
                  Trace: {t.trace.map((tr) => `${tr.nodeId}:${tr.event.toLowerCase()}`).join(" -> ")}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Quick-test pills */}
        <div className="border-t border-line bg-sunken/40 p-2 flex flex-wrap gap-1.5">
          <button type="button" className="btn sm" disabled={pending} onClick={() => sendText("Hi")}>
            Hi
          </button>
          <button type="button" className="btn sm" disabled={pending} onClick={() => sendText("வணக்கம்")}>
            வணக்கம்
          </button>
          <button type="button" className="btn sm" disabled={pending} onClick={() => sendText("catalogue")}>
            Catalogue
          </button>
          <button type="button" className="btn sm" disabled={pending} onClick={() => sendSampleMedia("image")}>
            <Upload aria-hidden style={{ width: 13, height: 13 }} />
            <T ta="படம் அனுப்பு">Photo</T>
          </button>
          <button type="button" className="btn sm" disabled={pending} onClick={() => sendSampleMedia("pdf")}>
            <FileText aria-hidden style={{ width: 13, height: 13 }} />
            PDF
          </button>
          {waitingNode?.type === "request_location" && (
            <button type="button" className="btn sm primary" disabled={pending} onClick={sendSampleLocation}>
              <MapPin aria-hidden style={{ width: 13, height: 13 }} />
              Map Pin
            </button>
          )}
          {waitingNode?.type === "whatsapp_flow" && (
            <button type="button" className="btn sm primary" disabled={pending} onClick={sendSampleFlowSubmit}>
              Submit WA Form
            </button>
          )}
          {waitingNode?.type === "wait" && (
            <button type="button" className="btn sm primary" disabled={pending} onClick={sendWaitResume}>
              Wake Wait Timer
            </button>
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendText(draftMsg);
          }}
          className="flex items-center gap-2 border-t border-line bg-card p-2"
        >
          <input
            type="text"
            value={draftMsg}
            onChange={(e) => setDraftMsg(e.target.value)}
            placeholder={isTa ? "வாடிக்கையாளர் செய்தியைத் தட்டச்சு செய்யவும்..." : "Type customer reply..."}
            style={{ flex: 1, minWidth: 0 }}
          />
          <button type="submit" className="btn sm primary" disabled={pending || !draftMsg.trim()}>
            <Send aria-hidden style={{ width: 14, height: 14 }} />
            <T ta="அனுப்பு">Send</T>
          </button>
        </form>
      </div>
    </section>
  );
}
