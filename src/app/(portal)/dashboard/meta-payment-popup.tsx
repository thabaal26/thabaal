"use client";

import Link from "@/components/intent-link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ActiveMetaPaymentPause } from "@/lib/meta-payment-shared";
import { useLanguage } from "@/lib/i18n/context";

export const META_PAYMENT_SYNC_EVENT = "thabaal-meta-payment-sync";

export function dispatchMetaPaymentSync(pauses: ActiveMetaPaymentPause[]) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ActiveMetaPaymentPause[]>(META_PAYMENT_SYNC_EVENT, { detail: pauses }));
}

function dismissStorageKey(pauses: ActiveMetaPaymentPause[]): string {
  return `thabaal-meta-pay-seen:${pauses.map((p) => `${p.runId}:${p.pausedAt}`).join("|")}`;
}

export function MetaPaymentWatcher({ initialPauses }: { initialPauses: ActiveMetaPaymentPause[] }) {
  const [syncedPauses, setSyncedPauses] = useState<ActiveMetaPaymentPause[] | null>(null);
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const path = usePathname() ?? "";
  const { isTamil } = useLanguage();

  useEffect(() => {
    setSyncedPauses(null);
  }, [initialPauses]);

  useEffect(() => {
    const onSync = (e: Event) => {
      const next = (e as CustomEvent<ActiveMetaPaymentPause[]>).detail;
      if (Array.isArray(next)) setSyncedPauses(next);
    };
    window.addEventListener(META_PAYMENT_SYNC_EVENT, onSync);
    return () => window.removeEventListener(META_PAYMENT_SYNC_EVENT, onSync);
  }, []);

  const pauses = syncedPauses ?? initialPauses;
  const primary = pauses[0] ?? null;
  const seenKey = useMemo(() => (pauses.length > 0 ? dismissStorageKey(pauses) : null), [pauses]);
  const totalFailed = useMemo(() => pauses.reduce((sum, p) => sum + p.failedCount, 0), [pauses]);
  const totalQueued = useMemo(() => pauses.reduce((sum, p) => sum + p.queuedCount, 0), [pauses]);

  useEffect(() => {
    if (!primary || !seenKey) {
      setOpen(false);
      return;
    }
    if (path.startsWith("/dashboard/account")) {
      setOpen(false);
      return;
    }
    try {
      // Only check dismissal flag here; persist it solely when the user explicitly dismisses or navigates away from the modal
      if (!sessionStorage.getItem(seenKey)) {
        setOpen(true);
      }
    } catch {
      setOpen(true);
    }
  }, [primary, seenKey, path]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && primary) {
      try {
        if (!el.open) el.showModal();
      } catch {
        // Ignore dialog state race if already open
      }
    } else if (el.open) {
      el.close();
    }
  }, [open, primary]);

  if (!primary) return null;

  const dismiss = () => {
    if (seenKey) {
      try {
        sessionStorage.setItem(seenKey, "1");
      } catch {
        // Ignore storage error
      }
    }
    setOpen(false);
  };

  const campaignHref = `/dashboard/campaigns/${primary.campaignId}`;

  return (
    <>
      <div className="duebar bad" role="alert" data-testid="meta-payment-bar">
        <div className="grow">
          {isTamil ? (
            <>
              <b>Meta வாட்ஸ்அப் பில்லிங் / பேமெண்ட் பிரச்சனையால் &ldquo;{primary.campaignName}&rdquo; கேம்பெயின் நிறுத்தப்பட்டது.</b>{" "}
              Meta Billing Hub-ல் ரீசார்ஜ் / பேமெண்ட் சரி செய்த பிறகு, கேம்பெயின் பக்கத்தில் <b>Resume</b> பட்டனை அழுத்தவும்.
              {totalFailed > 0 ? ` (${totalFailed} ஃபெயில் ஆனவையும், ${totalQueued} மீதமுள்ளவையும் சேர்த்து அனுப்பப்படும்)` : ""}
            </>
          ) : (
            <>
              <b>Meta WhatsApp billing or eligibility issue paused &ldquo;{primary.campaignName}&rdquo;</b>{" "}
              (Code {primary.pausedErrorCode}). Resolve in Meta Billing Hub, then click <b>Resume</b> on Campaigns.
              {totalFailed > 0 || totalQueued > 0
                ? ` ${totalFailed} payment-failed & ${totalQueued} queued ${totalFailed + totalQueued === 1 ? "message" : "messages"} will retry safely.`
                : ""}
            </>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn sm"
            onClick={() => setOpen(true)}
            data-testid="meta-payment-bar-details"
          >
            {isTamil ? "விவரம்" : "Details"}
          </button>
          <a
            className="btn sm"
            href={primary.billingUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="meta-payment-billing-link"
          >
            {isTamil ? "Meta Billing திறக்க" : "Open Meta Billing"}
          </a>
          <Link className="btn sm primary" href={campaignHref} data-testid="meta-payment-go-campaign">
            {isTamil ? "கேம்பெயின் Resume செய்" : "Go to Campaign"}
          </Link>
        </div>
      </div>

      <dialog
        ref={dialogRef}
        aria-labelledby="meta-payment-popup-title"
        onClick={(e) => {
          if (e.target === dialogRef.current) dismiss();
        }}
        data-testid="meta-payment-popup"
      >
        <div className="dlg">
          <h2 id="meta-payment-popup-title">
            {isTamil
              ? "Meta வாட்ஸ்அப் பேமெண்ட் தீர்ந்துவிட்டது / பில்லிங் பிரச்சனை"
              : "WhatsApp Campaign Paused — Meta Billing Issue"}
          </h2>
          <p className="muted" style={{ marginTop: -4 }}>
            {isTamil
              ? `"${primary.campaignName}" கேம்பெயின் இயங்கிக் கொண்டிருந்தபோது Meta-வில் பேமெண்ட் / பில்லிங் பிரச்சனை (Code ${primary.pausedErrorCode}) வந்ததால் உடனடியாக நிறுத்தப்பட்டது.`
              : `"${primary.campaignName}" was paused immediately because Meta blocked delivery due to a WhatsApp Business billing or eligibility issue (Code ${primary.pausedErrorCode}).`}
          </p>
          <p className="small">
            {isTamil
              ? `ஃபெயில் ஆன ${totalFailed} மெசேஜ்களும் மீதமுள்ள ${totalQueued} வாடிக்கையாளர்களும் பாதுகாக்கப்பட்டுள்ளனர். தயவுசெய்து Meta Business Billing-ல் ரீசார்ஜ் செய்துவிட்டு, கீழே உள்ள கேம்பெயின் பக்கத்தில் "Resume" பட்டனை அழுத்தவும்.`
              : `${totalFailed} failed and ${totalQueued} queued ${totalFailed + totalQueued === 1 ? "recipient is" : "recipients are"} held safely. Note: Meta WhatsApp billing is separate from your Thabaal subscription. Once Meta Billing Hub shows an active payment method, open the campaign and click Resume — we will ask once to confirm and automatically retry failed recipients cleanly.`}
          </p>
          {pauses.length > 1 && (
            <p className="small muted">
              {isTamil
                ? `${pauses.length} கேம்பெயின்கள் இந்த WABA-வில் நிறுத்தப்பட்டுள்ளன.`
                : `${pauses.length} campaigns on this WhatsApp Business Account were paused cleanly.`}
            </p>
          )}
          <div className="acts">
            <button type="button" className="btn" onClick={dismiss} data-testid="meta-payment-popup-later">
              {isTamil ? "பிறகு பார்க்கிறேன்" : "Not now"}
            </button>
            <a
              className="btn"
              href={primary.billingUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {isTamil ? "Meta Billing திறக்கவும்" : "Open Meta Billing"}
            </a>
            <Link className="btn primary" href={campaignHref} onClick={dismiss} data-testid="meta-payment-popup-campaign">
              {isTamil ? "கேம்பெயின் சென்று Resume செய்" : "Go to Campaign & Resume"}
            </Link>
          </div>
        </div>
      </dialog>
    </>
  );
}
