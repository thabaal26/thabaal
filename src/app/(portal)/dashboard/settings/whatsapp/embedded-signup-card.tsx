"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, RefreshCw } from "@/components/icons";
import { toastResult } from "@/components/toast";

interface Props {
  enabled: boolean;
  appId?: string | null;
  configId?: string | null;
  graphVersion?: string;
  initialError?: string | null;
}

type SessionMeta = {
  businessId?: string;
  wabaId?: string;
  phoneNumberId?: string;
  eventType?: string;
};

type FbLoginResponse = {
  authResponse?: {
    code?: string;
    accessToken?: string;
    userID?: string;
  };
  status?: string;
};

declare global {
  interface Window {
    FB?: {
      init: (cfg: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }) => void;
      login: (
        cb: (res: FbLoginResponse) => void,
        opts: {
          config_id: string;
          response_type: "code";
          override_default_response_type: boolean;
          extras: { setup: Record<string, unknown> };
        },
      ) => void;
    };
    fbAsyncInit?: () => void;
  }
}

const ALLOWED_META_ORIGINS = new Set([
  "https://www.facebook.com",
  "https://web.facebook.com",
  "https://business.facebook.com",
]);

export function EmbeddedSignupCard({ enabled, appId, configId, graphVersion = "v23.0", initialError }: Props) {
  const router = useRouter();
  const [showContactModal, setShowContactModal] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(initialError ?? null);
  const [fallbackOAuthUrl, setFallbackOAuthUrl] = useState<string | null>(null);

  const sdkReadyRef = useRef(false);
  const sessionMetaRef = useRef<SessionMeta>({});
  const activeAttemptRef = useRef<{ state: string; configId: string } | null>(null);
  const exchangedCodeRef = useRef<string | null>(null);

  const supportEmail = "thabaal26@gmail.com";
  const supportPhone = "+91 63791 40626";
  const whatsappUrl =
    "https://wa.me/916379140626?text=Hi%20Thabaal%20Team%2C%20I%20would%20like%20to%20set%20up%20my%20WhatsApp%20Business%20Account.";

  const handleCopy = (text: string, field: string) => {
    navigator.clipboard.writeText(text);
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 2500);
  };

  // Load Facebook JS SDK strictly when Embedded Signup is enabled and appId is present
  useEffect(() => {
    if (!enabled || !appId || typeof window === "undefined") return;

    const initSdk = () => {
      if (!window.FB) return;
      window.FB.init({
        appId,
        autoLogAppEvents: false,
        xfbml: false,
        version: graphVersion,
      });
      sdkReadyRef.current = true;
    };

    if (window.FB) {
      initSdk();
      return;
    }

    window.fbAsyncInit = initSdk;

    if (!document.getElementById("facebook-jssdk")) {
      const script = document.createElement("script");
      script.id = "facebook-jssdk";
      script.src = "https://connect.facebook.net/en_US/sdk.js";
      script.async = true;
      script.defer = true;
      document.body.appendChild(script);
    }
  }, [enabled, appId, graphVersion]);

  // Listen for Embedded Signup v4 session events with strict exact Meta origin allowlist
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const onMessage = (event: MessageEvent) => {
      if (!ALLOWED_META_ORIGINS.has(event.origin)) return;
      try {
        const parsed = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
        if (!parsed || typeof parsed !== "object" || parsed.type !== "WA_EMBEDDED_SIGNUP") return;
        const data = (parsed.data ?? {}) as Record<string, unknown>;
        sessionMetaRef.current = {
          eventType: typeof parsed.event === "string" ? parsed.event : undefined,
          businessId: typeof data.business_id === "string" ? data.business_id : sessionMetaRef.current.businessId,
          wabaId: typeof data.waba_id === "string" ? data.waba_id : sessionMetaRef.current.wabaId,
          phoneNumberId:
            typeof data.phone_number_id === "string" ? data.phone_number_id : sessionMetaRef.current.phoneNumberId,
        };
      } catch {
        // Ignore non-JSON postMessage events from browser extensions
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [enabled]);

  const completeCodeExchange = useCallback(
    async (code: string, attemptState: string) => {
      if (exchangedCodeRef.current === code) return;
      exchangedCodeRef.current = code;
      setStatusMessage("Exchanging Meta authorization code and syncing Business Portfolio assets...");

      try {
        const res = await fetch("/api/meta/embedded-signup/exchange", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            state: attemptState,
            businessId: sessionMetaRef.current.businessId,
            wabaId: sessionMetaRef.current.wabaId,
            phoneNumberId: sessionMetaRef.current.phoneNumberId,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          message?: string;
          wabaId?: string;
          businessId?: string | null;
        };

        if (!res.ok || !data.ok) {
          const msg = data.message || "Could not complete Meta Embedded Signup connection.";
          setErrorMessage(msg);
          setStatusMessage(null);
          toastResult({ ok: false, message: msg });
          setBusy(false);
          return;
        }

        const msg = "Meta Business Portfolio and WhatsApp Business Account connected successfully.";
        setStatusMessage(msg);
        toastResult({ ok: true, message: msg });
        router.push("/dashboard/settings/whatsapp?connected=1");
        router.refresh();
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error completing signup exchange.";
        setErrorMessage(msg);
        setStatusMessage(null);
        setBusy(false);
      }
    },
    [router],
  );

  const handleLaunchFacebookSignup = async () => {
    setErrorMessage(null);
    setStatusMessage("Preparing secure Meta Business login session...");
    setBusy(true);
    sessionMetaRef.current = {};
    exchangedCodeRef.current = null;

    try {
      const attemptRes = await fetch("/api/meta/embedded-signup/attempt", { method: "POST" });
      const attemptData = (await attemptRes.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        state?: string;
        configId?: string;
        oauthFallbackUrl?: string;
      };

      if (!attemptRes.ok || !attemptData.ok || !attemptData.state || !attemptData.configId) {
        const msg = attemptData.message || "Failed to initialize Embedded Signup session.";
        setErrorMessage(msg);
        setStatusMessage(null);
        setBusy(false);
        return;
      }

      const attemptState = attemptData.state;
      const effectiveConfigId = attemptData.configId || configId || "";
      activeAttemptRef.current = { state: attemptState, configId: effectiveConfigId };
      if (attemptData.oauthFallbackUrl) {
        setFallbackOAuthUrl(attemptData.oauthFallbackUrl);
      }

      if (window.FB && appId && !sdkReadyRef.current) {
        window.FB.init({
          appId,
          autoLogAppEvents: false,
          xfbml: false,
          version: graphVersion,
        });
        sdkReadyRef.current = true;
      }

      if (!window.FB || !sdkReadyRef.current) {
        if (attemptData.oauthFallbackUrl) {
          setStatusMessage("Redirecting to Meta Business Login...");
          window.location.href = attemptData.oauthFallbackUrl;
          return;
        }
        setErrorMessage("Facebook Login SDK did not finish loading yet. Please allow connect.facebook.net and retry.");
        setStatusMessage(null);
        setBusy(false);
        return;
      }

      setStatusMessage("Waiting for Meta Business login and asset authorization in popup...");
      window.FB.login(
        (response) => {
          const code = response?.authResponse?.code;
          if (code) {
            void completeCodeExchange(code, attemptState);
          } else {
            setBusy(false);
            setStatusMessage(null);
            setErrorMessage(
              "Meta authorization did not return a code. Ensure popup blockers are off and click Finish inside the Meta window, or use the direct OAuth redirect link below.",
            );
          }
        },
        {
          config_id: effectiveConfigId,
          response_type: "code",
          override_default_response_type: true,
          extras: { setup: {} },
        },
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not launch Meta Embedded Signup.");
      setStatusMessage(null);
      setBusy(false);
    }
  };

  return (
    <>
      <div className="card space-y-4 border-dashed">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold">Meta Embedded Signup (Facebook Login for Business)</h3>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  enabled
                    ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                    : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                }`}
              >
                {enabled ? "Live (v4)" : "Coming Soon"}
              </span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              Connect your Meta Business Portfolio, grant <code>business_management</code> and WhatsApp permissions once, and automatically sync owned WABAs, catalogs, and phone numbers.
            </p>
          </div>
        </div>

        <div className="rounded-xl bg-muted/30 p-3.5 text-xs text-muted-foreground space-y-2">
          <p>
            <strong>How it works:</strong> Clicking <strong>Continue with Facebook</strong> opens Meta&apos;s official login and permission dialog (<code>business_management</code>, <code>whatsapp_business_management</code>, <code>whatsapp_business_messaging</code>, <code>catalog_management</code>).
          </p>
          <p>
            Once authorized, Thabaal retrieves your verified Business Portfolio details, owned WhatsApp Business Accounts (WABAs), and catalogs right inside{" "}
            <Link href="/dashboard/settings/whatsapp" className="font-medium underline">
              Settings → WhatsApp
            </Link>{" "}
            so you do not have to copy IDs manually.
          </p>
        </div>

        {errorMessage && (
          <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200">
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        {statusMessage && (
          <div className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200">
            <RefreshCw className="mt-0.5 size-4 shrink-0 animate-spin" />
            <span>{statusMessage}</span>
          </div>
        )}

        <div className="space-y-2 pt-1">
          <button
            type="button"
            disabled={busy}
            title="Opens Facebook Login for Business to authorize business_management and link your Meta Business Portfolio and WhatsApp Business Account."
            onClick={() => {
              if (enabled) {
                void handleLaunchFacebookSignup();
              } else {
                setShowContactModal(true);
              }
            }}
            className="btn btn-primary w-full shadow-sm"
          >
            {enabled ? (busy ? "Connecting with Meta..." : "Continue with Facebook (Connect Meta Business)") : "Connect your WhatsApp (Assisted Setup)"}
          </button>

          {enabled && fallbackOAuthUrl && (
            <div className="text-center">
              <a
                href={fallbackOAuthUrl}
                title="Use same-tab Meta OAuth redirect flow if browser popups are blocked."
                className="inline-flex items-center gap-1 text-xs font-medium text-brand-deep underline underline-offset-2 hover:opacity-80"
              >
                <CheckCircle2 className="size-3.5" />
                Popup blocked? Continue via in-tab Meta OAuth redirect →
              </a>
            </div>
          )}
        </div>
      </div>

      {showContactModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-line bg-panel p-6 shadow-2xl">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className="flex size-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
                  <AlertCircle className="size-5" />
                </div>
                <div>
                  <h3 className="text-base font-semibold text-ink">Meta Embedded Signup</h3>
                  <span className="inline-block rounded-full bg-amber-500/20 px-2 py-0.5 text-2xs font-medium uppercase tracking-wider text-amber-800 dark:text-amber-200">
                    Coming Soon · Assisted Setup Available
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowContactModal(false)}
                className="rounded-lg p-1 text-muted hover:bg-canvas hover:text-ink"
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <div className="mt-4 space-y-3 text-sm text-ink/80">
              <p>Automatic 1-click &ldquo;Connect with Facebook&rdquo; Embedded Signup is currently pending Meta review enablement on this workspace.</p>
              <div className="mt-4 space-y-2.5 rounded-xl border border-line bg-canvas/60 p-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted">Contact Platform Support</div>

                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-2xs text-muted">Official Email</div>
                    <a href={`mailto:${supportEmail}`} className="truncate font-mono text-xs font-medium text-ink hover:underline">
                      {supportEmail}
                    </a>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy(supportEmail, "email")}
                    className="shrink-0 rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-muted hover:bg-panel hover:text-ink"
                  >
                    {copiedField === "email" ? "Copied!" : "Copy"}
                  </button>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-line/60 pt-2">
                  <div className="min-w-0">
                    <div className="text-2xs text-muted">Phone &amp; Direct WhatsApp</div>
                    <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className="truncate font-mono text-xs font-medium text-ink hover:underline">
                      {supportPhone}
                    </a>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy(supportPhone, "phone")}
                    className="rounded-lg border border-line px-2.5 py-1 text-xs font-medium text-muted hover:bg-panel hover:text-ink"
                  >
                    {copiedField === "phone" ? "Copied!" : "Copy"}
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-6 flex justify-end">
              <button type="button" onClick={() => setShowContactModal(false)} className="btn btn-secondary text-xs">
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
