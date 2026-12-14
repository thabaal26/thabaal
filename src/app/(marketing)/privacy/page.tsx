import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { LEGAL_NAV_LINKS } from "@/lib/legal-links";
import { ScrollReveal } from "@/components/motion";
import { CookieSettingsButton } from "@/components/marketing/CookieSettingsButton";

/*
 * Thabaal's privacy policy (public: no login needed, so Meta's app review and anyone else can read
 * it). Written from what the portal actually stores and where it sends it; when a feature changes
 * what data the portal handles, update the matching section and LAST_UPDATED.
 *
 * Contact details come from environment variables so they can change without a code edit:
 *   NEXT_PUBLIC_PRIVACY_EMAIL (falls back to NEXT_PUBLIC_SALES_EMAIL, then privacy@thabaal.in)
 *   NEXT_PUBLIC_LEGAL_NAME, NEXT_PUBLIC_LEGAL_ADDRESS, NEXT_PUBLIC_GRIEVANCE_OFFICER
 *   NEXT_PUBLIC_SALES_WHATSAPP (shown as a second way to reach us when set)
 */

const LAST_UPDATED = "25 November 2026";
const EMAIL = process.env.NEXT_PUBLIC_PRIVACY_EMAIL || process.env.NEXT_PUBLIC_SALES_EMAIL || "privacy@thabaal.in";
const LEGAL_NAME = process.env.NEXT_PUBLIC_LEGAL_NAME || "Thabaal";
const ADDRESS = process.env.NEXT_PUBLIC_LEGAL_ADDRESS || "India";
const OFFICER = process.env.NEXT_PUBLIC_GRIEVANCE_OFFICER || "Grievance Officer, Thabaal";
const WHATSAPP = (process.env.NEXT_PUBLIC_SALES_WHATSAPP ?? "").replace(/\D/g, "");

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How Thabaal collects, uses, stores and protects personal data, and how to exercise your rights under India's Digital Personal Data Protection Act.",
  robots: { index: true, follow: true },
};

const SECTIONS = [
  ["who-we-are", "Who we are"],
  ["our-role", "Our role: whose data, whose decision"],
  ["what-we-collect", "What we collect"],
  ["how-we-use", "How we use it"],
  ["ai", "AI-assisted features"],
  ["consent", "Consent, opt-in and opt-out"],
  ["sharing", "Who we share it with"],
  ["transfers", "Where your data is stored"],
  ["retention", "How long we keep it"],
  ["security", "How we protect it"],
  ["cookies", "Cookies and tracking technologies"],
  ["your-rights", "Your rights"],
  ["delete-your-data", "Deleting your data"],
  ["children", "Children"],
  ["changes", "Changes to this policy"],
  ["contact", "Contact and grievances"],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <ScrollReveal as="section" id={id} direction="up" duration={450} className="scroll-mt-6 border-t border-line pt-7 sm:pt-9">
      <h2 className="text-lg font-semibold text-ink sm:text-xl">{title}</h2>
      <div className="mt-3 space-y-3 text-[0.9375rem] leading-relaxed text-ink-2 [&_li]:pl-1 [&_strong]:font-semibold [&_strong]:text-ink [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
        {children}
      </div>
    </ScrollReveal>
  );
}

function Mail() {
  return (
    <a href={`mailto:${EMAIL}`} className="font-medium text-brand-deep underline underline-offset-2">
      {EMAIL}
    </a>
  );
}

export default function PrivacyPage() {
  return (
    <div className="min-h-dvh bg-canvas">
      <header className="border-b border-line bg-panel">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <Link href="/login" className="flex items-center gap-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
            <img src="/brands/thabaal/thabaal-logo-en-sm.png" alt="Thabaal" width={108} height={36} className="h-9 w-auto" />
          </Link>
          <Link href="/login" className="inline-flex min-h-10 items-center sm:min-h-0 text-sm font-medium text-brand-deep hover:underline">
            Sign in
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pb-16 pt-8 sm:px-6 sm:pt-12">
        <ScrollReveal direction="up" duration={500}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">Legal</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight text-ink sm:text-4xl">Privacy Policy</h1>
          <p className="mt-2 text-sm text-muted">Last updated: {LAST_UPDATED}</p>
        </ScrollReveal>

        <ScrollReveal direction="up" delay={80} duration={500} className="mt-6">
          <div className="rounded-card border border-line bg-panel p-4 text-[0.9375rem] leading-relaxed text-ink-2 sm:p-5">
            <p>
              <strong className="text-ink">In short:</strong> Thabaal helps businesses talk to their customers on WhatsApp: campaigns, replies, orders, payments and calls. We
              process personal data needed to provide these services for the business that collected it. On our public website, we may also use Google Ads conversion measurement
              when a visitor grants marketing consent to measure successful demo enquiries. We don&apos;t sell personal data or use merchants&apos; customer lists to build
              advertising audiences, and customers can stop messages at any time by replying <strong className="text-ink">STOP</strong>.
            </p>
          </div>
        </ScrollReveal>

        <ScrollReveal direction="up" delay={140} duration={500} className="mt-6">
          <nav aria-label="On this page" className="rounded-card border border-line bg-panel p-4 sm:p-5">
            <p className="text-sm font-semibold text-ink">On this page</p>
            <ol className="mt-2 grid list-decimal gap-x-6 gap-y-1 pl-5 text-sm text-ink-2 sm:grid-cols-2">
              {SECTIONS.map(([id, label]) => (
                <li key={id}>
                  <a href={`#${id}`} className="inline-flex min-h-10 items-center sm:min-h-0 hover:text-brand-deep hover:underline">
                    {label}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </ScrollReveal>

        <div className="mt-8 space-y-8 sm:space-y-10">
          <Section id="who-we-are" title="1. Who we are">
            <p>
              Thabaal (தபால்) is a customer-messaging portal at <strong>thabaal.in</strong>, run by {LEGAL_NAME}, {ADDRESS} (&ldquo;Thabaal&rdquo;, &ldquo;we&rdquo;,
              &ldquo;us&rdquo;). Businesses (&ldquo;clients&rdquo;) use it to send WhatsApp messages and campaigns through Meta&apos;s official WhatsApp Business Platform, answer
              replies and calls, take orders and request payments.
            </p>
            <p>This policy covers two groups of people:</p>
            <ul>
              <li>
                <strong>Portal users:</strong> the business owners and staff who sign in to Thabaal.
              </li>
              <li>
                <strong>Customers:</strong> the people our clients message on WhatsApp, whose details our clients keep in Thabaal.
              </li>
            </ul>
            <p>
              We follow India&apos;s Digital Personal Data Protection Act, 2023 (&ldquo;DPDP Act&rdquo;) and its Rules, and the Information Technology Act, 2000. Words like
              &ldquo;Data Fiduciary&rdquo;, &ldquo;Data Processor&rdquo; and &ldquo;Data Principal&rdquo; have the meanings those laws give them.
            </p>
          </Section>

          <Section id="our-role" title="2. Our role: whose data, whose decision">
            <ul>
              <li>
                <strong>For portal users&apos; account data</strong>, Thabaal decides why and how it is used, so we are the <strong>Data Fiduciary</strong>.
              </li>
              <li>
                <strong>For customer data</strong>, the business you deal with decides whom to message and why. That business is the <strong>Data Fiduciary</strong>, and
                Thabaal is its <strong>Data Processor</strong>: we process the data only on its instructions and only to provide our service to it.
              </li>
            </ul>
            <p>
              If you are a customer and want to know what a business holds about you, or want it corrected or deleted, the quickest route is to ask that business. You can also
              write to us and we will pass your request on and help them act on it (see <a href="#your-rights" className="text-brand-deep underline underline-offset-2">Your rights</a>).
            </p>
          </Section>

          <Section id="what-we-collect" title="3. What we collect">
            <p>
              <strong>About portal users</strong>
            </p>
            <ul>
              <li>Name, email address, role (owner, manager or staff) and which business you belong to.</li>
              <li>
                Your password, stored only as a one-way bcrypt hash. We never see or store it in readable form. If you choose &ldquo;Continue with Google&rdquo;, Google shares your
                name, email address and profile picture with us, and we use the email to find your account.
              </li>
              <li>What you do in the portal where it matters for the business, for example who answered a call, recorded a payment or sent a campaign.</li>
            </ul>
            <p>
              <strong>About client businesses</strong>
            </p>
            <ul>
              <li>Business name, logo, colours and tagline; the business&apos;s WhatsApp Business Account, phone number IDs and display names.</li>
              <li>Meta access tokens needed to send messages (kept on our servers and never shown back in the portal).</li>
              <li>Sending rules, plan settings, wallet top-ups and WhatsApp message costs.</li>
            </ul>
            <p>
              <strong>About customers</strong> (processed for the business that holds them)
            </p>
            <ul>
              <li>Name and WhatsApp phone number.</li>
              <li>Area or location, and purchase notes, for example as written on the business&apos;s order sheets.</li>
              <li>Tags and groups the business assigns, loyalty points, and simple measures such as how recently and how often you buy.</li>
              <li>When and how you agreed to receive messages, and whether you have opted out.</li>
              <li>Messages the business sends you and their delivery and read status; messages, photos, files and button taps you send to the business.</li>
              <li>Orders placed through WhatsApp (items, amounts and, if you give it, a delivery address).</li>
              <li>
                Payment status for an order: amount, method and the UPI transaction reference. Card numbers, bank account details and UPI PINs never reach Thabaal.
              </li>
              <li>
                WhatsApp calls with the business: number, name, time, duration and outcome. Call audio passes live between Meta and the person answering in their browser. It is{" "}
                <strong>not recorded or stored</strong>.
              </li>
            </ul>
            <p>
              <strong>Collected automatically:</strong> basic technical data needed to run and secure the service, such as IP address, browser type and error logs kept by our hosting
              provider.
            </p>
          </Section>

          <Section id="how-we-use" title="4. How we use it">
            <ul>
              <li>To send the messages, campaigns, reminders and payment requests a business sets up, and to deliver their replies and calls.</li>
              <li>To record orders and payments, and to show the business reports (deliveries, reads, replies, sales, best times to message).</li>
              <li>To respect opt-outs and keep within WhatsApp&apos;s sending limits and quality rules.</li>
              <li>To sign you in, keep accounts secure, prevent misuse, and give support.</li>
              <li>To work out each business&apos;s WhatsApp messaging costs and wallet balance.</li>
              <li>To meet legal obligations, such as tax records or lawful requests from authorities.</li>
              <li>
                To measure successful demo enquiries on our public website through Google Ads conversion measurement, where the visitor has granted marketing consent. A conversion
                event is generated only after our server confirms a newly created enquiry and validates its thank-you receipt.
              </li>
            </ul>
            <p>
              We <strong>do not</strong> sell personal data, use merchants&apos; customer lists to build advertising audiences, or combine one business&apos;s customer list with
              another&apos;s. Google Ads measurement on our public website is a separate activity, controlled by the visitor&apos;s marketing-consent choice. Each business sees only
              its own customers.
            </p>
          </Section>

          <Section id="ai" title="5. AI-assisted features">
            <p>
              Some optional tools use artificial intelligence to save time: suggested replies, a template writer, reading an order out of a pasted chat, follow-up messages, audience
              filters and a business assistant that answers questions about the business&apos;s own figures.
            </p>
            <ul>
              <li>
                When a portal user uses one of these, the text needed for that task (for example a customer&apos;s recent messages, or the chat pasted in) is sent to an AI
                provider, <strong>Google (Gemini API)</strong> or <strong>Groq</strong>, which returns a suggestion.
              </li>
              <li>We send only what the task needs. Passwords, access tokens and payment details are never sent.</li>
              <li>The output is a suggestion. A person at the business reviews it and decides whether to use it; nothing is sent to a customer automatically by these tools.</li>
            </ul>
          </Section>

          <Section id="consent" title="6. Consent, opt-in and opt-out">
            <ul>
              <li>
                Businesses must have a customer&apos;s permission before sending them WhatsApp messages, as Meta&apos;s WhatsApp Business policies and Indian law require.
                Thabaal records how and when each customer agreed (for example a QR sign-up or an order form).
              </li>
              <li>
                Customers can stop marketing messages at any time by replying <strong>STOP</strong>. They are marked as opted out for that business straight away and its campaigns
                skip them.
              </li>
              <li>Portal users agree to this policy when they create an account or sign in. They can withdraw by closing their account (see below).</li>
            </ul>
          </Section>

          <Section id="sharing" title="7. Who we share it with">
            <p>We share data only with the service providers that run Thabaal, each bound by their own terms and security commitments:</p>
            <ul>
              <li>
                <strong>Meta Platforms</strong> (WhatsApp Business Platform): every WhatsApp message, call and catalogue order passes through Meta. Meta&apos;s own privacy policy
                and the WhatsApp Business terms apply to that part.
              </li>
              <li>
                <strong>Hostinger</strong>: hosts our production web application, self-hosted PostgreSQL database and uploaded template media attachments (stored in PostgreSQL
                and served through our portal API on the same infrastructure; Vercel and Vercel Blob are not used in production).
              </li>
              <li>
                <strong>Google</strong>: &ldquo;Continue with Google&rdquo; sign-in, Google Sheets sync (when switched on by a business), optional Gemini AI features when enabled,
                and optional Google Ads conversion measurement.
              </li>
              <li>
                <strong>Google Ads</strong>: when a public website visitor grants marketing consent, Google processes website measurement and conversion information associated
                with successful demo enquiries (tag <code>AW-18580810849</code>). The Google tag may use advertising cookies, click identifiers and technical information needed
                for conversion measurement.
              </li>
              <li>
                <strong>Resend</strong>: delivers transactional emails such as password reset links, sign-up notifications and demo enquiry alerts.
              </li>
              <li>
                <strong>Razorpay</strong>: processes merchant subscription payments and wallet recharge transactions.
              </li>
              <li>
                <strong>Groq</strong>: optional AI features when configured.
              </li>
              <li>
                If a business connects through its own WhatsApp app session instead of Meta&apos;s Cloud API, its messages pass through that session, which the business controls.
              </li>
            </ul>
            <p>
              We may also disclose data when the law requires it, to protect people&apos;s safety or our rights, or to a buyer if Thabaal&apos;s business is sold. In that case this
              policy would still protect it.
            </p>
          </Section>

          <Section id="transfers" title="8. Where your data is stored">
            <p>
              Our production web application, PostgreSQL database and uploaded media storage are hosted on a self-managed <strong>Hostinger KVM VPS in India</strong>. When you sign in
              with Google, connect Meta WhatsApp, grant optional Google Ads marketing consent, pay via Razorpay, receive email via Resend or trigger optional AI features, relevant data
              may also be processed by those providers in India, the United States or other regions where they operate, encrypted in transit and at rest and subject to applicable Indian
              law.
            </p>
          </Section>

          <Section id="retention" title="9. How long we keep it">
            <ul>
              <li>
                <strong>Portal user accounts:</strong> while the account is active. After it is closed, deleted within 30 days.
              </li>
              <li>
                <strong>Customer data:</strong> for as long as the business uses Thabaal and keeps it. When a business deletes a customer, or stops using Thabaal and asks us to,
                we delete it within 30 days.
              </li>
              <li>
                <strong>Opt-outs:</strong> a phone number that opted out is kept only so we keep honouring that choice.
              </li>
              <li>
                <strong>Processing, security and operational logs:</strong> under our current VPS configuration, rotated application, cron and backup logs are kept for up to{" "}
                <strong>8 weeks</strong>, database logs for up to <strong>10 weeks</strong>, system logs for <strong>4 weeks</strong>, security rate-limit records for{" "}
                <strong>24 hours</strong> and webhook deduplication claims for <strong>30 days</strong>. Rule 6(1)(e) of the DPDP Rules, 2025 is scheduled to commence on{" "}
                <strong>13 May 2027</strong>. It requires one-year retention of the logs and personal data relevant to detecting, investigating and remediating unauthorised access and
                supporting continued processing after a compromise. We will extend the retention of those relevant security records before that commencement date. Rule 8(3) provides a
                separate one-year retention requirement only for processing purposes specified in the Seventh Schedule; it is not a general one-year retention rule for all Thabaal
                operational logs.
              </li>
              <li>
                <strong>Billing and tax records:</strong> kept for as long as Indian tax and accounting laws require, then deleted.
              </li>
            </ul>
          </Section>

          <Section id="security" title="10. How we protect it">
            <ul>
              <li>All connections use HTTPS; data is encrypted in transit and stored with providers that encrypt it at rest.</li>
              <li>Passwords are stored as bcrypt hashes. Sign-in uses a signed, HttpOnly cookie that browser scripts can&apos;t read.</li>
              <li>Each business can only reach its own data, and staff accounts can be limited to what their role needs.</li>
              <li>Messages from Meta are checked against Meta&apos;s signature before we accept them. Access tokens stay on the server.</li>
            </ul>
            <p>
              No system is perfectly secure. If a personal data breach happens, we will inform affected businesses and users and the Data Protection Board of India within the time
              the law sets, and tell you what we are doing about it.
            </p>
          </Section>

          <Section id="cookies" title="11. Cookies and tracking technologies">
            <p>
              We use strictly necessary technical cookies and local storage mechanisms to keep you signed in, preserve your theme and language preferences, and maintain secure
              sessions:
            </p>
            <ul>
              <li>
                <strong>wp_session</strong>: keeps you signed in (up to 7 days).
              </li>
              <li>
                <strong>wp_client</strong>: remembers which business an administrator is viewing.
              </li>
              <li>
                <strong>wp_oauth_state</strong>: protects &ldquo;Continue with Google&rdquo; sign-in (10 minutes).
              </li>
              <li>Your browser&apos;s local storage remembers display choices such as light or dark mode and language. It stays on your device.</li>
            </ul>
            <p>
              On public marketing pages, we also support optional Google Ads conversion measurement (<code>AW-18580810849</code>) to evaluate the performance of our demo enquiry
              campaigns. This measurement is governed by Google Consent Mode v2:
            </p>
            <ul>
              <li>
                <strong>Default state:</strong> advertising and analytics storage (<code>ad_storage</code>, <code>analytics_storage</code>, <code>ad_user_data</code>,{" "}
                <code>ad_personalization</code>) are denied by default and Google Ads scripts do not load until you grant permission.
              </li>
              <li>
                <strong>Marketing consent:</strong> if you choose &ldquo;Accept&rdquo; on our cookie banner, all four Consent Mode v2 parameters are updated to <code>granted</code>{" "}
                and Google measurement tags may load. If you choose &ldquo;Decline&rdquo;, Google Ads tags are not loaded. If you later withdraw consent after a tag has loaded, all
                four parameters are updated to <code>denied</code> and Thabaal stops dispatching new conversion events. A tag script already downloaded may remain in the current
                document until that document is unloaded; it is not loaded in a later page lifecycle unless you grant consent again.
              </li>
              <li>
                <strong>Consent preference retention:</strong> the <code>thabaal_marketing_consent</code> cookie is kept for up to <strong>365 days</strong>. The{" "}
                <code>thabaal:marketing-consent</code> localStorage preference stays on your device until you reset it or clear this website&apos;s browser data.
              </li>
              <li>
                <strong>Preferences:</strong> you can reset or withdraw your marketing consent immediately on this page using <CookieSettingsButton />, in our site footer, or by
                loading any public page with <code>?reset_consent=1</code>.
              </li>
            </ul>
            <p>We do not use advertising or third-party tracking cookies inside the authenticated merchant application dashboard (<code>/dashboard</code> or <code>/admin</code>).</p>
          </Section>

          <Section id="your-rights" title="12. Your rights">
            <p>
              You may contact us at any time under our published privacy commitments and applicable law to request to:
            </p>
            <ul>
              <li>get a summary of the personal data we process about you and whom it was shared with;</li>
              <li>have inaccurate or incomplete data corrected, completed or updated;</li>
              <li>have your data erased when it is no longer needed or you withdraw consent;</li>
              <li>withdraw consent at any time (customers can simply reply STOP, and website visitors can withdraw marketing consent using Cookie Settings);</li>
              <li>nominate someone to act for you if you die or become unable to act;</li>
              <li>have your grievances addressed and escalated where applicable.</li>
            </ul>
            <p>
              India&apos;s Digital Personal Data Protection Act, 2023 and the Digital Personal Data Protection Rules, 2025 have phased commencement under notifications G.S.R. 843(E)
              and G.S.R. 846(E), dated 13 November 2025. The statutory Data Principal rights in Sections 11&ndash;14 of the Act, including the Section 13 grievance redressal and
              complaint route to the Data Protection Board, are scheduled to commence on <strong>13 May 2027</strong>. Rules 3 and 5&ndash;16 of the Rules are also scheduled for that
              date. The Board-related provisions in Sections 18&ndash;26 of the Act and Rules 17&ndash;21 of the Rules commenced upon publication. We provide privacy request channels
              voluntarily today and respond within 30 days at the latest. Email <Mail /> from the email address or WhatsApp number concerned so we can confirm your identity; if you are a
              merchant&apos;s customer, we will coordinate with the business that holds your data.
            </p>
          </Section>

          <Section id="delete-your-data" title="13. Deleting your data">
            <p>
              <strong>Portal users:</strong> ask your business owner to remove your login, or email <Mail /> from your account&apos;s email address with the subject
              &ldquo;Delete my account&rdquo;. We delete your account and sign-in details within 30 days and confirm by email.
            </p>
            <p>
              <strong>Customers of a business:</strong> reply <strong>STOP</strong> to stop marketing messages at once. To have your details deleted, ask the business, or email{" "}
              <Mail /> with your WhatsApp number and the business&apos;s name. We confirm once it is done, within 30 days.
            </p>
            <p>
              <strong>If you connected through Facebook or WhatsApp sign-up:</strong> you can also remove Thabaal&apos;s access in your Facebook or Meta Business settings (Business
              integrations). Then email us as above and we delete the related data.
            </p>
            <p>Records we must keep by law (for example tax records) are kept only for that purpose and deleted when the period ends.</p>
          </Section>

          <Section id="children" title="14. Children">
            <p>
              Thabaal is a tool for businesses and is not meant for anyone under 18. We do not knowingly collect children&apos;s data. Businesses must not use Thabaal to message
              children without verifiable consent from a parent or guardian. If you believe a child&apos;s data is in Thabaal, email <Mail /> and we will delete it.
            </p>
          </Section>

          <Section id="changes" title="15. Changes to this policy">
            <p>
              We will update this page when our service or the law changes, and change the date at the top. For important changes we will tell portal users in the portal or by
              email before they take effect.
            </p>
          </Section>

          <Section id="contact" title="16. Contact and grievances">
            <p>
              For privacy questions, requests or complaints, contact our Grievance Officer:
            </p>
            <div className="rounded-card border border-line bg-panel p-4 text-sm leading-relaxed">
              <p className="font-semibold text-ink">{OFFICER}</p>
              {LEGAL_NAME !== "Thabaal" && <p>{LEGAL_NAME}</p>}
              <p>{ADDRESS}</p>
              <p className="mt-1">
                Email: <Mail />
              </p>
              {WHATSAPP && (
                <p>
                  WhatsApp:{" "}
                  <a href={`https://wa.me/${WHATSAPP}`} className="font-medium text-brand-deep underline underline-offset-2">
                    +{WHATSAPP}
                  </a>
                </p>
              )}
            </div>
            <p>
              We acknowledge complaints within 2 working days and aim to resolve them within 30 days. If you are not satisfied, you can complain to the{" "}
              <strong>Data Protection Board of India</strong>.
            </p>
          </Section>
        </div>
      </main>

      <footer className="border-t border-line bg-panel">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs text-muted sm:px-6">
          <span>© {new Date().getFullYear()} Thabaal · A message with momentum</span>
          <nav aria-label="Legal pages" className="flex flex-wrap gap-x-4 gap-y-2">
            {LEGAL_NAV_LINKS.map((item) => (
              <Link key={item.href} href={item.href} className="inline-flex min-h-10 items-center sm:min-h-0 hover:text-ink">
                {item.label}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}
