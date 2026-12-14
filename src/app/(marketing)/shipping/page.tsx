import type { Metadata } from "next";
import Link from "next/link";
import { LEGAL_INFO, LegalMailLink, LegalPageShell, LegalSection } from "@/components/marketing/legal-shell";

export const metadata: Metadata = {
  title: "Shipping, Delivery & Exchange Policy",
  description:
    "Digital SaaS delivery, instant workspace activation, and plan upgrade/exchange policy for Thabaal (CUPNSAUCER LLP).",
  alternates: { canonical: "https://www.thabaal.in/shipping" },
  robots: { index: true, follow: true },
};

export default function ShippingPolicyPage() {
  return (
    <LegalPageShell
      title="Shipping, Service Delivery & Exchange Policy"
      lastUpdated="14 December 2026"
      subtitle="Thabaal is a purely digital cloud software service (B2B WhatsApp Business portal). No physical goods are shipped or couriered."
    >
      <LegalSection id="digital-delivery" title="1. Digital SaaS delivery (no physical shipping)">
        <p>
          {LEGAL_INFO.legalName} delivers all Thabaal subscriptions (Starter, Growth, Business), add-on seats, additional WhatsApp numbers, and messaging wallet top-ups
          electronically over the internet at{" "}
          <Link href="/" className="font-medium text-brand-deep underline underline-offset-2">
            https://www.thabaal.in
          </Link>
          . Physical shipping, packaging, or courier dispatch is not applicable.
        </p>
      </LegalSection>

      <LegalSection id="activation-timeline" title="2. Delivery & activation timeline">
        <ul>
          <li>
            <strong>Instant automated activation:</strong> Upon successful payment confirmation via Razorpay (UPI, Cards, Netbanking, Corporate Netbanking, or E-Mandate),
            your portal subscription and paid features unlock immediately — typically within seconds to a few minutes.
          </li>
          <li>
            <strong>Assisted WhatsApp Business API onboarding:</strong> Where Meta Embedded Signup verification or dedicated number setup is requested as an add-on,
            onboarding assistance begins within <strong>1 business day</strong> of payment confirmation, subject to Meta business verification approvals.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="exchange" title="3. Plan changes & upgrades (exchange equivalent)">
        <ul>
          <li>Because Thabaal provides software subscriptions rather than physical merchandise, physical product returns or exchanges do not apply.</li>
          <li>
            <strong>Plan upgrades or cycle switches:</strong> You can upgrade between Starter, Growth, and Business plans or adjust staff/number add-ons directly in{" "}
            <strong>Dashboard → My account</strong>. Plan cancellation rules are detailed in our{" "}
            <Link href="/refund" className="font-medium text-brand-deep underline underline-offset-2">
              Cancellation &amp; Refund Policy
            </Link>
            .
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="non-delivery" title="4. Pending activation or debited payment support">
        <p>
          If funds were debited from your bank account and your Thabaal plan did not unlock within 30 minutes, contact <LegalMailLink /> or{" "}
          <a href={LEGAL_INFO.phoneHref} className="font-medium text-brand-deep underline underline-offset-2">
            {LEGAL_INFO.phoneDisplay}
          </a>{" "}
          with your Razorpay Payment ID or UTR. Our billing team verifies bank settlements and activates your workspace (or refunds verified duplicate debits) within{" "}
          <strong>1–2 business days</strong>.
        </p>
      </LegalSection>
    </LegalPageShell>
  );
}
