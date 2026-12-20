"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Globe, Sparkles, Zap } from "@/components/icons";
import { safeAction, toastResult } from "@/components/toast";
import { extractClientAllowedDomains } from "@/lib/engine/field-registry";
import { applyQuickSetupWizardAction, updateWorkspaceBotSettingsAction } from "../actions/automation";
import { T, useLang } from "../portal-ui";

export function QuickSetupWizard({
  shopName,
  businessType,
  countryCode = "IN",
  defaultLocale = "en-IN",
  website,
  enabledBlueprints,
  canManage,
  onFlowCreated,
}: {
  shopName: string;
  businessType: string;
  countryCode?: string;
  defaultLocale?: string;
  website: string | null;
  enabledBlueprints: string[];
  canManage: boolean;
  onFlowCreated: (flowId: string) => void;
}) {
  const router = useRouter();
  const isTa = useLang() === "ta";
  const [busy, start] = useTransition();
  const isIndiaOrTamil = countryCode === "IN" || defaultLocale.startsWith("ta");

  const [welcomeText, setWelcomeText] = useState(
    isIndiaOrTamil
      ? `Vanakkam {name}! 🙏 Welcome to *${shopName}*.\nChoose an option below so we can assist you faster:`
      : `Hello {name}! 👋 Welcome to *${shopName}*.\nChoose an option below so we can assist you faster:`,
  );
  const [includeCatalogue, setIncludeCatalogue] = useState(businessType !== "consulting");
  const [includeHoursInfo, setIncludeHoursInfo] = useState(true);
  const [askPincodeOrCity, setAskPincodeOrCity] = useState<"none" | "city" | "pincode" | "postal">(
    businessType === "retail" || businessType === "restaurant" ? (isIndiaOrTamil ? "pincode" : "postal") : "city",
  );
  const [collectMediaOrDoc, setCollectMediaOrDoc] = useState(
    businessType === "pharmacy" || businessType === "consulting",
  );
  const [handoffText, setHandoffText] = useState(
    `Thank you {name}! Someone from *${shopName}* will reply to you personally right here.`,
  );

  const initialExtraDomains = extractClientAllowedDomains({ website, enabledBlueprints })
    .filter((d) => d !== "thabaal.in" && (!website || !website.toLowerCase().includes(d)))
    .join(", ");
  const [ctaDomainsInput, setCtaDomainsInput] = useState(initialExtraDomains);

  return (
    <div style={{ display: "grid", gap: 16 }}>
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Sparkles aria-hidden style={{ width: 17, height: 17 }} />
              <T ta="1 நிமிட விரைவு அமைப்பு">1-Minute Quick Setup Wizard</T>
            </h2>
            <p className="muted small">
              <T ta="படிக்கட்டுகளாக வயர்களை இணைக்கத் தேவையில்லை — கீழே உள்ள விருப்பங்களைத் தேர்ந்தெடுத்தால் உங்கள் வணிகத்திற்கான முழு சாட்பாட் வரைவு தானாக உருவாகும்.">
                No flow wiring needed — toggle what your customers ask most and Thabaal builds a ready-to-test Draft flow automatically.
              </T>
            </p>
          </div>
          <span className="pill ok"><T ta="பாதுகாப்பான வரைவு">Safe Draft Output</T></span>
        </div>

        <div className="space-y-3">
          <div className="field">
            <label htmlFor="qs-welcome"><T ta="வரவேற்பு செய்தி (Hi / வணக்கம்)">Welcome Message</T></label>
            <textarea
              id="qs-welcome"
              rows={2}
              value={welcomeText}
              disabled={!canManage}
              onChange={(e) => setWelcomeText(e.target.value)}
            />
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="rounded-control border border-line bg-sunken/35 p-3 flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={includeCatalogue}
                disabled={!canManage}
                onChange={(e) => setIncludeCatalogue(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <div>
                <strong className="text-sm block"><T ta="பொருட்கள் பட்டியல் (Catalogue)">Show Live Catalogue Button</T></strong>
                <span className="muted small">Let shoppers open your WhatsApp product catalogue in 1 tap.</span>
              </div>
            </label>

            <label className="rounded-control border border-line bg-sunken/35 p-3 flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={collectMediaOrDoc}
                disabled={!canManage}
                onChange={(e) => setCollectMediaOrDoc(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <div>
                <strong className="text-sm block"><T ta="படம் / PDF ஆவணம் பெறுக">Collect Photos or PDF Documents</T></strong>
                <span className="muted small">Ideal for Pharmacy prescriptions, KYC docs, or repair photos (up to 5 pages).</span>
              </div>
            </label>

            <label className="rounded-control border border-line bg-sunken/35 p-3 flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={includeHoursInfo}
                disabled={!canManage}
                onChange={(e) => setIncludeHoursInfo(e.target.checked)}
                style={{ marginTop: 3 }}
              />
              <div>
                <strong className="text-sm block"><T ta="கடை நேரம் சரிபார்">Share Open / Closed Store Hours</T></strong>
                <span className="muted small">Automatically answer based on your live Settings business hours.</span>
              </div>
            </label>

            <div className="rounded-control border border-line bg-sunken/35 p-3">
              <label htmlFor="qs-capture" className="text-sm font-semibold block mb-1">
                <T ta="வாடிக்கையாளர் விவரம் சேமி">Auto-Save Customer Detail to CRM</T>
              </label>
              <select
                id="qs-capture"
                value={askPincodeOrCity}
                disabled={!canManage || collectMediaOrDoc}
                onChange={(e) => setAskPincodeOrCity(e.target.value as "none" | "city" | "pincode" | "postal")}
              >
                <option value="none">None</option>
                <option value={isIndiaOrTamil ? "pincode" : "postal"}>
                  {isIndiaOrTamil ? "Ask & verify 6-digit Delivery Pincode" : "Ask & verify Postal / ZIP Code"}
                </option>
                <option value="city">Ask &amp; save Customer City / Area</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="qs-handoff"><T ta="ஊழியரிடம் ஒப்படைக்கும் செய்தி">Human Staff Handoff Message</T></label>
            <input
              id="qs-handoff"
              type="text"
              value={handoffText}
              disabled={!canManage}
              onChange={(e) => setHandoffText(e.target.value)}
            />
          </div>

          <div className="tools">
            <button
              type="button"
              className="btn primary"
              disabled={!canManage || busy}
              onClick={() =>
                start(async () => {
                  const res = await safeAction(() =>
                    applyQuickSetupWizardAction({
                      welcomeText,
                      includeCatalogue,
                      includeHoursInfo,
                      askPincodeOrCity,
                      collectMediaOrDoc,
                      handoffText,
                    }),
                  );
                  toastResult(res);
                  if (res.ok && res.flowId) {
                    onFlowCreated(res.flowId);
                    router.refresh();
                  }
                })
              }
            >
              <Zap aria-hidden style={{ width: 15, height: 15 }} />
              <T ta="வரைவு உருவாக்கி Studio-வில் திற">Generate Draft Flow &amp; Test</T>
            </button>
          </div>
        </div>
      </section>

      {/* Approved Outbound Link Allowlist (Zero Phishing/SSRF Safety) */}
      <section className="card">
        <div className="hd">
          <div>
            <h2 style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 15 }}>
              <Globe aria-hidden style={{ width: 16, height: 16 }} />
              <T ta="CTA இணைப்பு அனுமதிப் பட்டியல்">Approved CTA Link Domains</T>
            </h2>
            <p className="muted small">
              <T ta="சாட்பாட் பொத்தான்கள் பாதுகாப்பான https:// தளங்களுக்கு மட்டுமே செல்லும்.">
                CTA URL buttons always permit <code>thabaal.in</code> and your saved website{website ? ` (${website})` : ""}. Add up to 5 extra trusted domains here.
              </T>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <input
            type="text"
            aria-label="Extra approved CTA domains"
            value={ctaDomainsInput}
            disabled={!canManage}
            placeholder="shop.example.com, booking.example.in"
            onChange={(e) => setCtaDomainsInput(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
          />
          <button
            type="button"
            className="btn sm"
            disabled={!canManage || busy}
            onClick={() =>
              start(async () => {
                const list = ctaDomainsInput
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean);
                const res = await safeAction(() => updateWorkspaceBotSettingsAction({ ctaDomains: list }));
                toastResult(res);
                router.refresh();
              })
            }
          >
            <CheckCircle2 aria-hidden style={{ width: 14, height: 14 }} />
            {isTa ? "டொமைன்களைச் சேமி" : "Save Domains"}
          </button>
        </div>
      </section>
    </div>
  );
}
