"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Copy, KeyRound, Link, ShieldCheck, Sparkles, Trash2 } from "@/components/icons";
import { confirmAction } from "@/components/confirm";
import { safeAction, toastResult } from "@/components/toast";
import {
  deleteHttpConnectionAction,
  generateFlowEndpointKeyAction,
  saveHttpConnectionAction,
  updateWorkspaceBotSettingsAction,
} from "../actions/automation";
import type { HttpConnectionOption } from "./node-editors";

export type WhatsAppNumberKeyView = {
  id: string;
  label: string;
  displayPhone: string | null;
  hasFlowKey: boolean;
  publicKeyFingerprint: string | null;
  publicKeyPem: string | null;
};

export function IntegrationsPanel({
  canManage,
  isAdmin,
  provider,
  httpConnections,
  whatsAppNumbers,
  voiceTranscriptionEnabled,
  voiceDailyMinutesLimit,
  voicePolicyVersion,
  aiDailyTokenLimit,
  aiRpmLimit,
}: {
  canManage: boolean;
  isAdmin: boolean;
  provider: "META" | "LOCAL";
  httpConnections: HttpConnectionOption[];
  whatsAppNumbers: WhatsAppNumberKeyView[];
  voiceTranscriptionEnabled: boolean;
  voiceDailyMinutesLimit: number;
  voicePolicyVersion: string;
  aiDailyTokenLimit: number;
  aiRpmLimit: number;
}) {
  const router = useRouter();
  const [busy, start] = useTransition();

  // HTTP Connector Form State
  const [connId, setConnId] = useState("");
  const [connName, setConnName] = useState("");
  const [connHosts, setConnHosts] = useState("");
  const [allowGet, setAllowGet] = useState(false);
  const [allowPost, setAllowPost] = useState(true);
  const [connSecret, setConnSecret] = useState("");
  const [connActive, setConnActive] = useState(true);

  // WhatsApp Flow freshly generated/existing public key viewer (public key only)
  const [revealedPubKeys, setRevealedPubKeys] = useState<Record<string, string>>({});

  // Admin AI / Voice Quotas
  const [voiceOn, setVoiceOn] = useState(voiceTranscriptionEnabled);
  const [voiceMins, setVoiceMins] = useState(voiceDailyMinutesLimit);
  const [voicePolicy, setVoicePolicy] = useState(voicePolicyVersion || "v1");
  const [aiTokens, setAiTokens] = useState(aiDailyTokenLimit);
  const [aiRpm, setAiRpm] = useState(aiRpmLimit);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      {/* Provider Capability & WAHA Compliance Status */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <ShieldCheck aria-hidden style={{ width: 17, height: 17 }} />
              Provider Capability Matrix ({provider === "META" ? "Meta Cloud API" : "WAHA / Local"})
            </h2>
            <p className="muted small">
              Flows automatically adapt interactive menus on fallback channels and enforce Meta 24-hour &amp; template policies at dispatch.
            </p>
          </div>
          <span className={`pill ${provider === "META" ? "ok" : "warn"}`}>
            {provider === "META" ? "META CLOUD API" : "WAHA (QA / AUTHORIZED ONLY)"}
          </span>
        </div>
        {provider === "LOCAL" && (
          <div className="rounded-control border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs mb-3 flex items-center gap-2">
            <AlertTriangle aria-hidden style={{ width: 15, height: 15 }} />
            <span>
              <strong>WAHA Compliance Notice:</strong> Unofficial WhatsApp Web sessions are restricted to QA / local testing unless explicitly authorized. Reply buttons &amp; lists convert to numbered prompts (`1, 2, 3`); WhatsApp Flows and Meta Templates require Meta Cloud API.
            </span>
          </div>
        )}
        <div className="grid gap-2 sm:grid-cols-3 text-xs">
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <strong>Meta Cloud API</strong>
            <p className="muted mt-1">Native Reply Buttons, List Menus, GPS Location Request, WhatsApp Flows, Approved Templates, Media, AI &amp; HTTP Connectors.</p>
          </div>
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <strong>WAHA Mode (Normalized)</strong>
            <p className="muted mt-1">Text, Media, Scoped Numbered Menu Fallback (`PendingPrompt`), Wait, AI &amp; HTTP. Native Flows &amp; Meta Templates are cleanly blocked.</p>
          </div>
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <strong>Policy Gates (Always Enforced)</strong>
            <p className="muted mt-1">Consent/Opt-out hard stop, 24h Service Window check on Wait resume, Human Handoff guarantee, &amp; zero silent cross-provider failover.</p>
          </div>
        </div>
      </section>

      {/* Tenant-Owned SSRF-Safe HTTP Connectors */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Link aria-hidden style={{ width: 17, height: 17 }} />
              HTTP Connectors (Allowlisted HTTPS APIs)
            </h2>
            <p className="muted small">
              Register approved public hostnames here before using HTTP Connector flow steps. DNS pinning blocks RFC1918/metadata IPs &amp; redirects; secrets are write-only and encrypted at rest.
            </p>
          </div>
          <span className="pill info">{httpConnections.length}</span>
        </div>

        <div className="formgrid">
          <div className="field">
            <label htmlFor="hc-name">Connector Name</label>
            <input
              id="hc-name"
              type="text"
              value={connName}
              disabled={!canManage}
              placeholder="Shopify Order Status API"
              onChange={(e) => setConnName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="hc-hosts">Allowed Public HTTPS Hosts (comma-separated)</label>
            <input
              id="hc-hosts"
              type="text"
              value={connHosts}
              disabled={!canManage}
              placeholder="api.yourstore.com"
              onChange={(e) => setConnHosts(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="hc-secret">HMAC Signing Secret (write-only)</label>
            <input
              id="hc-secret"
              type="password"
              value={connSecret}
              disabled={!canManage}
              placeholder={connId ? "Leave blank to keep existing secret" : "Optional webhook signing secret"}
              onChange={(e) => setConnSecret(e.target.value)}
            />
          </div>
          <div className="field">
            <label>Allowed Methods &amp; Status</label>
            <div className="flex flex-wrap items-center gap-3 text-xs pt-1.5">
              <label className="inline-flex items-center gap-1.5">
                <input type="checkbox" checked={allowPost} disabled={!canManage} onChange={(e) => setAllowPost(e.target.checked)} />
                POST
              </label>
              <label className="inline-flex items-center gap-1.5">
                <input type="checkbox" checked={allowGet} disabled={!canManage} onChange={(e) => setAllowGet(e.target.checked)} />
                GET
              </label>
              <label className="inline-flex items-center gap-1.5">
                <input type="checkbox" checked={connActive} disabled={!canManage} onChange={(e) => setConnActive(e.target.checked)} />
                Active
              </label>
            </div>
          </div>
        </div>

        <div className="tools mt-3">
          {connId && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                setConnId("");
                setConnName("");
                setConnHosts("");
                setAllowGet(false);
                setAllowPost(true);
                setConnSecret("");
                setConnActive(true);
              }}
            >
              Cancel Edit
            </button>
          )}
          <button
            type="button"
            className="btn sm primary"
            disabled={!canManage || busy}
            onClick={() =>
              start(async () => {
                const methods: ("GET" | "POST")[] = [];
                if (allowPost) methods.push("POST");
                if (allowGet) methods.push("GET");
                const hosts = connHosts.split(",").map((h) => h.trim()).filter(Boolean);
                const res = await safeAction(() =>
                  saveHttpConnectionAction({
                    id: connId || undefined,
                    name: connName,
                    allowedHosts: hosts,
                    allowedMethods: methods.length ? methods : ["POST"],
                    ...(connSecret.trim() ? { signingSecret: connSecret.trim() } : {}),
                    active: connActive,
                  }),
                );
                toastResult(res);
                if (res.ok) {
                  setConnId("");
                  setConnName("");
                  setConnHosts("");
                  setConnSecret("");
                  router.refresh();
                }
              })
            }
          >
            <CheckCircle2 aria-hidden style={{ width: 14, height: 14 }} />
            {connId ? "Update Connector" : "Save HTTP Connector"}
          </button>
        </div>

        {httpConnections.length > 0 && (
          <div className="mt-4 border-t border-line pt-2" style={{ display: "grid", gap: 0 }}>
            {httpConnections.map((c) => (
              <div key={c.id} className="row">
                <div className="grow">
                  <div className="t">
                    {c.name}{" "}
                    <span className={`pill ${c.active ? "ok" : "mute"}`}>{c.active ? "ACTIVE" : "DISABLED"}</span>
                    {c.hasSecret && <span className="pill info">Secret encrypted</span>}
                  </div>
                  <p className="muted small">
                    Hosts: {c.allowedHosts.join(", ")} · Methods: {c.allowedMethods.join(", ")}
                  </p>
                </div>
                <div className="tools">
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage}
                    onClick={() => {
                      setConnId(c.id);
                      setConnName(c.name);
                      setConnHosts(c.allowedHosts.join(", "));
                      setAllowGet(c.allowedMethods.includes("GET"));
                      setAllowPost(c.allowedMethods.includes("POST"));
                      setConnSecret("");
                      setConnActive(c.active);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage || busy}
                    aria-label={`Delete connector ${c.name}`}
                    onClick={async () => {
                      if (!(await confirmAction(`Remove HTTP connector "${c.name}"?`))) return;
                      start(async () => {
                        toastResult(await safeAction(() => deleteHttpConnectionAction(c.id)));
                        router.refresh();
                      });
                    }}
                  >
                    <Trash2 aria-hidden style={{ width: 14, height: 14 }} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Meta WhatsApp Flows Endpoint RSA-2048 Public Keys */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <KeyRound aria-hidden style={{ width: 17, height: 17 }} />
              Meta WhatsApp Flows Endpoint Encryption Keys
            </h2>
            <p className="muted small">
              Upload ONLY the 2048-bit RSA public key to Meta WhatsApp Manager for encrypted Data API v4.0 exchange. Private keys remain encrypted server-side and are never displayed.
            </p>
          </div>
        </div>
        {whatsAppNumbers.length === 0 ? (
          <p className="muted small">No WhatsApp business numbers linked yet in this workspace.</p>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {whatsAppNumbers.map((num) => {
              const pubPem = revealedPubKeys[num.id] ?? num.publicKeyPem;
              return (
                <div key={num.id} className="rounded-control border border-line bg-sunken/35 p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <strong className="text-sm">{num.label}</strong>{" "}
                      {num.displayPhone && <span className="muted">({num.displayPhone})</span>}
                      <div className="mt-1 flex flex-wrap gap-1.5">
                        <span className={`pill ${num.hasFlowKey || pubPem ? "ok" : "mute"}`}>
                          {num.hasFlowKey || pubPem ? "RSA-2048 Configured" : "No Flow Key Yet"}
                        </span>
                        {num.publicKeyFingerprint && <span className="pill info">SHA-256: {num.publicKeyFingerprint}</span>}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!canManage || busy}
                      onClick={async () => {
                        if (
                          num.hasFlowKey &&
                          !(await confirmAction(`Rotate RSA-2048 key for "${num.label}"? Re-upload the new public key to Meta immediately.`))
                        ) {
                          return;
                        }
                        start(async () => {
                          const res = await safeAction(() => generateFlowEndpointKeyAction(num.id));
                          toastResult(res);
                          if (res.ok && res.publicKeyPem) {
                            setRevealedPubKeys((prev) => ({ ...prev, [num.id]: res.publicKeyPem! }));
                            router.refresh();
                          }
                        });
                      }}
                    >
                      <KeyRound aria-hidden style={{ width: 13, height: 13 }} />
                      {num.hasFlowKey ? "Rotate Keypair" : "Generate RSA-2048 Key"}
                    </button>
                  </div>
                  {pubPem && (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="muted">Public Key (SPKI PEM — safe to copy to Meta):</span>
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={async () => {
                            await navigator.clipboard.writeText(pubPem).catch(() => {});
                            toastResult({ ok: true, message: "Copied public key PEM." });
                          }}
                        >
                          <Copy aria-hidden style={{ width: 12, height: 12 }} />
                          Copy PEM
                        </button>
                      </div>
                      <pre className="rounded border border-line bg-card p-2 text-[11px] overflow-x-auto max-h-28">{pubPem}</pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* AI & Voice Transcription Quotas (Admin Managed, Server Enforced) */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Sparkles aria-hidden style={{ width: 17, height: 17 }} />
              AI &amp; Voice Note Quotas
            </h2>
            <p className="muted small">
              Atomic reserve-first quotas enforced server-side across workers. Clinical, OTP, and financial audio is never sent to voice STT.
            </p>
          </div>
          <span className={`pill ${isAdmin ? "info" : "mute"}`}>{isAdmin ? "ADMIN CONTROLS" : "READ-ONLY"}</span>
        </div>

        <div className="formgrid">
          <div className="field">
            <label>Voice Note Transcription (STT)</label>
            <label className="inline-flex items-center gap-2 text-xs pt-2">
              <input
                type="checkbox"
                checked={voiceOn}
                disabled={!isAdmin}
                onChange={(e) => setVoiceOn(e.target.checked)}
              />
              Enable non-sensitive WhatsApp audio STT
            </label>
          </div>
          <div className="field">
            <label htmlFor="q-voice-mins">Daily Voice Limit (minutes)</label>
            <input
              id="q-voice-mins"
              type="number"
              min={1}
              max={240}
              value={voiceMins}
              disabled={!isAdmin}
              onChange={(e) => setVoiceMins(Number(e.target.value) || 30)}
            />
          </div>
          <div className="field">
            <label htmlFor="q-voice-ver">Voice Consent Policy Version</label>
            <input
              id="q-voice-ver"
              type="text"
              value={voicePolicy}
              disabled={!isAdmin}
              onChange={(e) => setVoicePolicy(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="q-ai-tok">Daily AI Token Cap</label>
            <input
              id="q-ai-tok"
              type="number"
              min={1000}
              max={500000}
              step={1000}
              value={aiTokens}
              disabled={!isAdmin}
              onChange={(e) => setAiTokens(Number(e.target.value) || 50000)}
            />
          </div>
          <div className="field">
            <label htmlFor="q-ai-rpm">AI Requests / Minute Cap</label>
            <input
              id="q-ai-rpm"
              type="number"
              min={1}
              max={120}
              value={aiRpm}
              disabled={!isAdmin}
              onChange={(e) => setAiRpm(Number(e.target.value) || 20)}
            />
          </div>
        </div>

        {isAdmin && (
          <div className="tools mt-3">
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              onClick={() =>
                start(async () => {
                  const res = await safeAction(() =>
                    updateWorkspaceBotSettingsAction({
                      voiceTranscriptionEnabled: voiceOn,
                      voiceDailyMinutesLimit: voiceMins,
                      voicePolicyVersion: voicePolicy,
                      aiDailyTokenLimit: aiTokens,
                      aiRpmLimit: aiRpm,
                    }),
                  );
                  toastResult(res);
                  router.refresh();
                })
              }
            >
              <CheckCircle2 aria-hidden style={{ width: 14, height: 14 }} />
              Save AI &amp; Voice Quotas
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
