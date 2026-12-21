"use client";

import { useState, useTransition } from "react";
import { BookOpen, CheckCircle2, ChevronDown, ChevronUp, ShieldCheck, Smartphone } from "@/components/icons";
import { safeAction, toastResult } from "@/components/toast";
import { createDraftSandboxAttemptAction } from "../actions/automation";
import { T } from "../portal-ui";

export function HowItWorksBanner() {
  const [open, setOpen] = useState(false);

  return (
    <section className="card" style={{ padding: 14 }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BookOpen aria-hidden className="shrink-0" style={{ width: 17, height: 17 }} />
          <div>
            <strong className="text-sm">
              <T ta="சாட்பாட் பில்டர் எப்படி வேலை செய்கிறது?">How Chatbot Builder Works (4-Step Guide)</T>
            </strong>
            <p className="muted small">
              <T ta="வாடிக்கையாளர் மெசேஜ் → தானியங்கி படிகள் → CRM சேமிப்பு → Chats-ல் மனித ஊழியர் பதில்.">
                Customer messages on WhatsApp → Guided steps run safely → Saves fields/PDFs → Hands off cleanly to your team in Chats.
              </T>
            </p>
          </div>
        </div>
        <button type="button" className="btn sm ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronUp aria-hidden style={{ width: 14, height: 14 }} /> : <ChevronDown aria-hidden style={{ width: 14, height: 14 }} />}
          <span><T ta={open ? "சுருக்கு" : "விவரம் பார்"}>{open ? "Hide Guide" : "See How It Works"}</T></span>
        </button>
      </div>

      {open && (
        <div className="mt-3 pt-3 border-t border-line grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4 text-xs">
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <span className="pill info">1. Trigger</span>
            <p className="mt-1.5 font-semibold">Matches Hello, Keyword, Photo, or Ad</p>
            <p className="muted mt-1">Picks your active Published flow cleanly. Legacy stays untouched until you switch mode to Engine.</p>
          </div>
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <span className="pill info">2. Reply &amp; Menus</span>
            <p className="mt-1.5 font-semibold">Buttons, Lists &amp; Multi-Language</p>
            <p className="muted mt-1">Shows your translated menu automatically in Tamil, Tanglish, English, Spanish, Arabic, and more.</p>
          </div>
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <span className="pill info">3. Safe Capture</span>
            <p className="mt-1.5 font-semibold">Files, Postal/Email &amp; Sheets</p>
            <p className="muted mt-1">Collects up to 5 PDFs/photos or customer info without overwriting verified login WhatsApp numbers.</p>
          </div>
          <div className="rounded-control border border-line bg-sunken/35 p-2.5">
            <span className="pill ok">4. Staff Handoff</span>
            <p className="mt-1.5 font-semibold">Summary Banner in Chats</p>
            <p className="muted mt-1">Bot pauses gently for staff and displays collected customer info + Resume Bot button in Chats.</p>
          </div>
        </div>
      )}
    </section>
  );
}

export function DraftSandboxBox({
  flowId,
  flowName,
  canManage,
}: {
  flowId: string;
  flowName: string;
  canManage: boolean;
}) {
  const [phone, setPhone] = useState("");
  const [busy, start] = useTransition();
  const [issued, setIssued] = useState<{ code: string; testerPhone: string; expiresAt: string } | null>(null);

  return (
    <div className="mt-3 pt-3 border-t border-line flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex items-center gap-1.5">
        <Smartphone aria-hidden style={{ width: 15, height: 15 }} />
        <span>
          <strong><T ta="உங்கள் போனில் சோதனை செய்">Test Draft on Your WhatsApp</T></strong> (zero CRM/order side effects on &ldquo;{flowName}&rdquo;)
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="tel"
          aria-label="Sandbox tester WhatsApp number"
          placeholder="+91 98765 43210"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          style={{ width: 165 }}
          disabled={!canManage || busy}
        />
        <button
          type="button"
          className="btn sm"
          disabled={!canManage || busy || phone.trim().length < 8}
          onClick={() =>
            start(async () => {
              const res = await safeAction(() => createDraftSandboxAttemptAction({ flowId, testerPhone: phone }));
              toastResult(res);
              if (res.ok && res.code && res.testerPhone && res.expiresAt) {
                setIssued({ code: res.code, testerPhone: res.testerPhone, expiresAt: res.expiresAt });
              }
            })
          }
        >
          <ShieldCheck aria-hidden style={{ width: 13, height: 13 }} />
          Get TRY Code
        </button>
      </div>
      {issued && (
        <div className="w-full rounded-control border border-line bg-sunken/50 p-2 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 aria-hidden style={{ width: 14, height: 14 }} />
            Send exact code <code className="px-1.5 py-0.5 rounded bg-card border border-line font-bold">{issued.code}</code> to your business WhatsApp from +{issued.testerPhone}. Type <code>SANDBOX EXIT</code> anytime to end.
          </span>
          <span className="muted">Expires {new Date(issued.expiresAt).toLocaleTimeString()}</span>
        </div>
      )}
    </div>
  );
}
