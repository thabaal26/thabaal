import type { Metadata } from "next";
import Link from "next/link";
import { LEGAL_INFO, LegalMailLink, LegalPageShell, LegalSection } from "@/components/marketing/legal-shell";

export const metadata: Metadata = {
  title: "Contact Us",
  description:
    "Official business contact details, registered office address, billing support, and grievance contact for Thabaal (CUPNSAUCER LLP).",
  alternates: { canonical: "https://www.thabaal.in/contact" },
  robots: { index: true, follow: true },
};

export default function ContactPage() {
  return (
    <LegalPageShell
      kicker="Support & Business Details"
      title="Contact Us"
      lastUpdated="14 December 2026"
      subtitle="Reach our Madurai team for onboarding help, Razorpay/billing support, plan enquiries, or customer grievances."
    >
      <LegalSection id="company" title="1. Registered business details">
        <div className="rounded-card border border-line bg-panel p-5 text-sm leading-relaxed">
          <p className="font-semibold text-ink">{LEGAL_INFO.legalName}</p>
          <p className="text-muted">Brand: {LEGAL_INFO.brand} (B2B WhatsApp Business &amp; Commerce Portal)</p>
          <p className="mt-3 text-ink-2">
            <strong className="text-ink">Registered &amp; Operating Office:</strong>
            <br />
            {LEGAL_INFO.address}
          </p>
        </div>
      </LegalSection>

      <LegalSection id="channels" title="2. Customer & billing support channels">
        <ul>
          <li>
            <strong>Support &amp; Billing Email:</strong> <LegalMailLink />
          </li>
          <li>
            <strong>Customer Support Phone / WhatsApp:</strong>{" "}
            <a href={LEGAL_INFO.phoneHref} className="font-medium text-brand-deep underline underline-offset-2">
              {LEGAL_INFO.phoneDisplay}
            </a>{" "}
            (or message via{" "}
            <a href={`https://wa.me/${LEGAL_INFO.whatsappDigits}`} className="font-medium text-brand-deep underline underline-offset-2">
              WhatsApp Support
            </a>
            )
          </li>
          <li>
            <strong>Support Hours:</strong> Monday to Saturday, 10:00 AM – 7:00 PM IST (excluding public holidays). Inquiries are acknowledged within 1–2 business days.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="grievance" title="3. Grievance & compliance officer">
        <div className="rounded-card border border-line bg-panel p-5 text-sm leading-relaxed">
          <p className="font-semibold text-ink">{LEGAL_INFO.grievanceOfficer}</p>
          <p className="mt-1">{LEGAL_INFO.address}</p>
          <p className="mt-2">
            Email: <LegalMailLink /> · Privacy inquiries: <LegalMailLink email={LEGAL_INFO.privacyEmail} />
          </p>
          <p className="mt-2 text-muted">We acknowledge complaints within 2 working days and resolve grievances within 30 days.</p>
        </div>
      </LegalSection>

      <LegalSection id="policies" title="4. Related policies">
        <p>
          Review our{" "}
          <Link href="/terms" className="font-medium text-brand-deep underline underline-offset-2">
            Terms &amp; Conditions
          </Link>
          ,{" "}
          <Link href="/privacy" className="font-medium text-brand-deep underline underline-offset-2">
            Privacy Policy
          </Link>
          ,{" "}
          <Link href="/refund" className="font-medium text-brand-deep underline underline-offset-2">
            Cancellation &amp; Refund Policy
          </Link>
          , and{" "}
          <Link href="/shipping" className="font-medium text-brand-deep underline underline-offset-2">
            Shipping &amp; Service Delivery Policy
          </Link>
          .
        </p>
      </LegalSection>
    </LegalPageShell>
  );
}
