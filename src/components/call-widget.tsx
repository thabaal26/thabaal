"use client";

import { Mic, MicOff, Phone, PhoneCall, PhoneIncoming, PhoneOff, PhoneOutgoing, X } from "@/components/icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { answerCall, hangUp, rejectCall, startCall } from "@/app/dashboard/actions/calls";
import { cn } from "@/lib/cn";
import { useTr } from "@/lib/i18n/context";
import { formatPhone } from "@/lib/phone";

type Ringing = { id: string; fromPhone: string; callerName: string | null; offerSdp: string; customer: { name: string } | null };
/** since is null while an outgoing call is still ringing on the customer's phone. */
type Live = { id: string; who: string; since: number | null };

/** Fired by a "Call" button anywhere in the dashboard; the widget does the dialling. */
export const CALL_EVENT = "wa-call";
export type CallRequest = { customerId: string; name: string };
export function placeCall(r: CallRequest) {
  window.dispatchEvent(new CustomEvent<CallRequest>(CALL_EVENT, { detail: r }));
}
let listening = 0;
/** True while the call widget is on the page (WhatsApp calling is set up for this shop and user). */
export function callWidgetReady() {
  return listening > 0;
}

const ENDED_BEFORE_ANSWER: Record<string, string> = { MISSED: "No answer.", REJECTED: "The customer declined the call." };

const POLL_MS = 2000;

/** Waits until the browser has gathered its network candidates, so they go out inside the SDP answer. */
function iceGathered(pc: RTCPeerConnection, timeoutMs = 3000) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => pc.iceGatheringState === "complete" && resolve();
    pc.addEventListener("icegatheringstatechange", done);
    setTimeout(resolve, timeoutMs);
  });
}

/** A two-tone ring made with Web Audio, so no sound file is needed. */
function startRinging() {
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AC) return () => {};
  const ctx = new AC();
  const beep = () => {
    for (const [freq, at] of [[440, 0], [480, 0], [440, 0.5], [480, 0.5]] as const) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      g.gain.value = 0.08;
      o.frequency.value = freq;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.4);
    }
  };
  beep();
  const t = setInterval(beep, 2500);
  return () => {
    clearInterval(t);
    ctx.close();
  };
}

const who = (c: Ringing) => c.customer?.name || c.callerName || formatPhone(c.fromPhone);

/** Rings in any open dashboard tab when a customer calls on WhatsApp, and runs the call in the browser. */
export function CallWidget() {
  const { L } = useTr();
  const [ringing, setRinging] = useState<Ringing[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [busy, setBusy] = useState(false);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const pc = useRef<RTCPeerConnection | null>(null);
  const mic = useRef<MediaStream | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const answerApplied = useRef(false);

  const cleanup = useCallback(() => {
    pc.current?.close();
    pc.current = null;
    mic.current?.getTracks().forEach((t) => t.stop());
    mic.current = null;
    answerApplied.current = false;
    setLive(null);
    setMuted(false);
  }, []);

  // Poll for ringing calls; while on a call, poll that call instead to notice the caller hanging up.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        if (live) {
          const r = await fetch(`/api/calls?active=${live.id}`, { cache: "no-store" });
          if (!r.ok || stop) return;
          const { status, answerSdp } = (await r.json()) as { status: string; answerSdp: string | null };
          // Outgoing: the customer picked up, so finish the connection with their answer.
          if (answerSdp && !answerApplied.current && pc.current) {
            answerApplied.current = true;
            await pc.current.setRemoteDescription({ type: "answer", sdp: answerSdp });
            setLive((l) => (l ? { ...l, since: Date.now() } : l));
          }
          if (status !== "ANSWERED" && status !== "RINGING") {
            if (!answerApplied.current && live.since === null && ENDED_BEFORE_ANSWER[status]) setError(ENDED_BEFORE_ANSWER[status]);
            cleanup();
          }
        } else {
          const r = await fetch("/api/calls", { cache: "no-store" });
          if (r.ok && !stop) setRinging((await r.json()).calls);
        }
      } catch {
        // offline for a moment; try again next tick
      }
    };
    tick();
    const t = setInterval(tick, POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [live, cleanup]);

  const incoming = live ? null : ringing[0];
  useEffect(() => (incoming ? startRinging() : undefined), [incoming?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);

  const newConnection = useCallback(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    mic.current = stream;
    const conn = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
    pc.current = conn;
    stream.getTracks().forEach((t) => conn.addTrack(t, stream));
    conn.ontrack = (e) => {
      if (audio.current) audio.current.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    };
    conn.onconnectionstatechange = () => {
      if (conn.connectionState === "failed") setError("The audio connection dropped.");
    };
    return conn;
  }, []);

  const micError = (e: unknown, fallback: string) =>
    e instanceof DOMException && e.name === "NotAllowedError" ? "Allow microphone access in your browser to make and answer calls." : fallback;

  // Dial out when a "Call" button asks to.
  useEffect(() => {
    const onCall = async (e: Event) => {
      const { customerId, name } = (e as CustomEvent<CallRequest>).detail;
      if (pc.current) return setError("Finish the current call first.");
      setBusy(true);
      setError(null);
      try {
        const conn = await newConnection();
        await conn.setLocalDescription(await conn.createOffer());
        await iceGathered(conn);
        const res = await startCall(customerId, conn.localDescription!.sdp);
        if (!res.ok || !res.id) {
          cleanup();
          setError(res.message ?? "Could not place the call.");
        } else {
          setLive({ id: res.id, who: name, since: null });
        }
      } catch (err) {
        cleanup();
        setError(micError(err, "Could not place the call."));
      } finally {
        setBusy(false);
      }
    };
    window.addEventListener(CALL_EVENT, onCall);
    listening++;
    return () => {
      window.removeEventListener(CALL_EVENT, onCall);
      listening--;
    };
  }, [newConnection, cleanup]);

  async function answer(c: Ringing) {
    setBusy(true);
    setError(null);
    try {
      const conn = await newConnection();
      await conn.setRemoteDescription({ type: "offer", sdp: c.offerSdp });
      await conn.setLocalDescription(await conn.createAnswer());
      await iceGathered(conn);
      const res = await answerCall(c.id, conn.localDescription!.sdp);
      if (!res.ok) {
        cleanup();
        setError(res.message ?? "Could not answer.");
      } else {
        setLive({ id: c.id, who: who(c), since: Date.now() });
      }
    } catch (e) {
      cleanup();
      setError(micError(e, "Could not answer the call."));
    } finally {
      setRinging([]);
      setBusy(false);
    }
  }

  async function decline(c: Ringing) {
    setBusy(true);
    await rejectCall(c.id);
    setRinging((r) => r.filter((x) => x.id !== c.id));
    setBusy(false);
  }

  async function end() {
    if (!live) return;
    setBusy(true);
    await hangUp(live.id);
    cleanup();
    setBusy(false);
  }

  function toggleMute() {
    mic.current?.getAudioTracks().forEach((t) => (t.enabled = muted));
    setMuted(!muted);
  }

  const secs = live?.since ? Math.max(0, Math.floor((now - live.since) / 1000)) : 0;
  const incomingName = incoming ? who(incoming) : "";
  const incomingPhone = incoming ? formatPhone(incoming.fromPhone) : "";
  const incomingSub = incoming && (incoming.customer?.name || incoming.callerName) ? incomingPhone : L("WhatsApp voice call", "வாட்ஸ்அப் குரல் அழைப்பு");

  return (
    <>
      <audio ref={audio} autoPlay />
      {(incoming || live || error) && (
        <div
          role="dialog"
          aria-live="assertive"
          aria-label={live ? "WhatsApp call" : incoming ? "Incoming WhatsApp call" : "Call problem"}
          className="fixed inset-x-3 top-[calc(4.25rem+env(safe-area-inset-top))] z-[65] mx-auto w-[calc(100vw-1.5rem)] max-w-[23.5rem] sm:left-auto sm:right-4 sm:w-[23.5rem] lg:right-6 lg:top-6 print:hidden"
        >
          <div className="surface-dark animate-rise overflow-hidden rounded-2xl border border-white/15 bg-night/95 p-4 text-white shadow-[0_20px_50px_-12px_rgba(0,0,0,0.65),0_0_0_1px_rgba(255,255,255,0.06)] backdrop-blur-md">
            {live ? (
              <>
                <div className="flex items-center gap-3.5">
                  <div className="relative grid size-11 shrink-0 place-items-center">
                    {!live.since && (
                      <span aria-hidden className="absolute inset-1 animate-ping rounded-full bg-glow/35 motion-reduce:hidden" />
                    )}
                    <span
                      className={cn(
                        "relative grid size-11 place-items-center rounded-full ring-1",
                        live.since
                          ? "bg-call-answer/20 text-call-answer ring-call-answer/40"
                          : "bg-glow/20 text-glow ring-glow/40",
                      )}
                    >
                      {live.since ? <PhoneCall aria-hidden className="size-5" /> : <PhoneOutgoing aria-hidden className="size-5 animate-ring motion-reduce:animate-none" />}
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        "tabular flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider",
                        live.since ? "text-call-answer" : "text-glow",
                      )}
                    >
                      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", live.since ? "bg-call-answer" : "bg-glow")} />
                      <span className="truncate">
                        {live.since
                          ? `${L("On call", "அழைப்பில்")} · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`
                          : L("Ringing on WhatsApp…", "வாட்ஸ்அப்பில் அழைக்கிறது…")}
                      </span>
                    </p>
                    <p className="mt-0.5 truncate text-base font-semibold leading-snug text-white sm:text-[17px]">{live.who}</p>
                  </div>
                </div>
                <div className="mt-3.5 grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={toggleMute}
                    aria-pressed={muted}
                    className={cn(
                      "flex h-11 min-w-0 items-center justify-center gap-2 rounded-xl px-3 text-sm font-semibold transition active:scale-[0.98]",
                      muted ? "bg-warning-on-dark text-night" : "bg-white/12 text-white hover:bg-white/18",
                    )}
                  >
                    {muted ? <MicOff aria-hidden className="size-4 shrink-0" /> : <Mic aria-hidden className="size-4 shrink-0" />}
                    <span className="truncate">{muted ? L("Unmute", "ஒலி இயக்கு") : L("Mute", "ஒலி நிறுத்து")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={end}
                    className="flex h-11 min-w-0 items-center justify-center gap-2 rounded-xl bg-danger-solid px-3 text-sm font-semibold text-white shadow-xs transition hover:brightness-110 active:scale-[0.98] disabled:opacity-50"
                  >
                    <PhoneOff aria-hidden className="size-4 shrink-0" />
                    <span className="truncate">{live.since ? L("Hang up", "அழைப்பை முடி") : L("Cancel", "ரத்து")}</span>
                  </button>
                </div>
              </>
            ) : incoming ? (
              <>
                <div className="flex items-center gap-3.5">
                  <div className="relative grid size-11 shrink-0 place-items-center">
                    {!busy && (
                      <span aria-hidden className="absolute inset-1 animate-ping rounded-full bg-call-answer/40 motion-reduce:hidden" />
                    )}
                    <span className="relative grid size-11 place-items-center rounded-full bg-call-answer/20 text-call-answer ring-1 ring-call-answer/40">
                      <PhoneIncoming aria-hidden className="size-5 animate-ring motion-reduce:animate-none" />
                    </span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-call-answer">
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-call-answer" />
                      <span className="truncate">{L("Incoming WhatsApp call", "வரும் வாட்ஸ்அப் அழைப்பு")}</span>
                    </p>
                    <p className="mt-0.5 truncate text-base font-semibold leading-snug text-white sm:text-[17px]">{incomingName}</p>
                    <p className="tabular mt-0.5 truncate text-xs text-white/75">{incomingSub}</p>
                  </div>
                </div>
                <div className="mt-3.5 grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => decline(incoming)}
                    className="flex h-11 min-w-0 items-center justify-center gap-2 rounded-xl bg-danger-solid px-3 text-sm font-semibold text-white shadow-xs transition hover:brightness-110 active:scale-[0.98] disabled:opacity-50"
                  >
                    <PhoneOff aria-hidden className="size-4 shrink-0" />
                    <span className="truncate">{L("Decline", "நிராகரி")}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => answer(incoming)}
                    className="flex h-11 min-w-0 items-center justify-center gap-2 rounded-xl bg-call-answer px-3 text-sm font-semibold text-night shadow-xs transition hover:brightness-105 active:scale-[0.98] disabled:opacity-50"
                  >
                    <Phone aria-hidden className="size-4 shrink-0" />
                    <span className="truncate">{busy ? L("Connecting…", "இணைக்கிறது…") : L("Answer", "எடு")}</span>
                  </button>
                </div>
              </>
            ) : (
              <div className="flex items-center gap-3">
                <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-danger-solid/20 text-danger-on-dark ring-1 ring-danger-solid/35">
                  <PhoneOff className="size-4" />
                </span>
                <p className="min-w-0 flex-1 text-sm leading-snug text-white/95">{error}</p>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  aria-label="Dismiss"
                  className="grid size-10 shrink-0 place-items-center rounded-xl text-white/75 transition hover:bg-white/10 hover:text-white"
                >
                  <X className="size-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
