import type { Metadata } from "next";
import Link from "next/link";
import { LEGAL_INFO, LegalMailLink, LegalPageShell, LegalSection } from "@/components/marketing/legal-shell";

export const metadata: Metadata = {
  title: "Cancellation & Refund Policy",
  description:
    "Cancellation and refund terms for Thabaal (CUPNSAUCER LLP) WhatsApp Business SaaS subscriptions and prepaid messaging wallet balances.",
  alternates: { canonical: "https://www.thabaal.in/refund" },
  robots: { index: true, follow: true },
};

export default function RefundPolicyPage() {
  return (
    <LegalPageShell
      title="Cancellation & Refund Policy"
      lastUpdated="14 December 2026"
      subtitle="This policy sets out how businesses using Thabaal can cancel recurring plans and when subscription fees or unused wallet balances are refunded."
    >
      <LegalSection id="cancellation" title="1. Subscription cancellation">
        <ul>
          <li>
            <strong>Cancel any time:</strong> Businesses subscribed to monthly, quarterly, or annual Thabaal plans (Starter, Growth, or Business) can cancel auto-renewal
            any time from <strong>Dashboard → My account</strong> or by emailing <LegalMailLink /> from their registered admin email.
          </li>
          <li>
            <strong>Access after cancellation:</strong> When you cancel, future automatic charges stop immediately and your workspace continues working through the end of
            your already-paid billing period.
          </li>
          <li>
            <strong>Before renewal date:</strong> Cancel at least 24 hours before the next billing cycle date so the recurring charge is not initiated for the upcoming
            period.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="subscription-refunds" title="2. Plan fee & setup fee refunds">
        <ul>
          <li>
            Thabaal is a B2B software-as-a-service (SaaS) portal with immediate digital workspace provisioning. Active subscription periods already provisioned and used
            (and one-time Meta WhatsApp Business API setup fees once onboarding has begun) are generally non-refundable.
          </li>
          <li>
            <strong>Eligible refund cases:</strong> Full refunds are approved for verified duplicate payments, accidental debits made after a timely recorded cancellation,
            or verified failure by {LEGAL_INFO.legalName} to activate your workspace within 2 business days of payment confirmation.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="wallet-refunds" title="3. Unused WhatsApp wallet balance">
        <p>
          In accordance with Section 5 of our{" "}
          <Link href="/terms#fees" className="font-medium text-brand-deep underline underline-offset-2">
            Terms of Service
          </Link>
          , prepaid funds deposited into a managed Thabaal WhatsApp messaging wallet are used solely for Meta messaging charges. When you permanently close your Thabaal
          account, any verified unused wallet balance is refunded after deducting Meta messaging charges already incurred.
        </p>
      </LegalSection>

      <LegalSection id="timeline" title="4. How to request a refund & processing timeline">
        <ul>
          <li>
            Write to <LegalMailLink /> or call <strong>{LEGAL_INFO.phoneDisplay}</strong> within <strong>7 days</strong> of the transaction with your registered business
            name, payment date, and Razorpay Payment ID / bank reference number.
          </li>
          <li>
            Approved refunds are initiated within 2 business days of verification and credited back to the <strong>original payment source</strong> (UPI, Netbanking, Card,
            or Corporate Bank Account) within <strong>5–7 business days</strong>, subject to your issuing bank&apos;s settlement schedule.
          </li>
        </ul>
      </LegalSection>

      <LegalSection id="contact" title="5. Billing & refund contact">
        <p>
          {LEGAL_INFO.legalName} · {LEGAL_INFO.address}
        </p>
        <p>
          Email: <LegalMailLink /> · Phone:{" "}
          <a href={LEGAL_INFO.phoneHref} className="font-medium text-brand-deep underline underline-offset-2">
            {LEGAL_INFO.phoneDisplay}
          </a>
        </p>
      </LegalSection>
    </LegalPageShell>
  );
}
