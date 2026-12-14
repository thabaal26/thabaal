import Link from "next/link";
import type { ReactNode } from "react";
import { ScrollReveal } from "@/components/motion";
import { LEGAL_INFO, LEGAL_NAV_LINKS } from "@/lib/legal-links";

export { LEGAL_INFO, LEGAL_NAV_LINKS };

export function LegalMailLink({ email = LEGAL_INFO.email }: { email?: string }) {
  return (
    <a href={`mailto:${email}`} className="font-medium text-brand-deep underline underline-offset-2">
      {email}
    </a>
  );
}

export function LegalSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <ScrollReveal as="section" id={id} direction="up" duration={450} className="scroll-mt-6 border-t border-line pt-7 sm:pt-9">
      <h2 className="text-lg font-semibold text-ink sm:text-xl">{title}</h2>
      <div className="mt-3 space-y-3 text-[0.9375rem] leading-relaxed text-ink-2 [&_li]:pl-1 [&_strong]:font-semibold [&_strong]:text-ink [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
        {children}
      </div>
    </ScrollReveal>
  );
}

export function LegalPageShell({
  kicker = "Legal",
  title,
  lastUpdated,
  subtitle,
  children,
}: {
  kicker?: string;
  title: string;
  lastUpdated: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-canvas">
      <header className="border-b border-line bg-panel">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5" aria-label="Thabaal home">
            {/* eslint-disable-next-line @next/next/no-img-element -- small static logo */}
            <img src="/brands/thabaal/thabaal-logo-en-sm.png" alt="Thabaal" width={108} height={36} className="h-9 w-auto" />
          </Link>
          <div className="flex items-center gap-4 text-sm">
            <Link href="/about" className="hidden text-ink-2 hover:text-ink sm:inline">
              About
            </Link>
            <Link href="/contact" className="hidden text-ink-2 hover:text-ink sm:inline">
              Contact Us
            </Link>
            <Link href="/login" className="inline-flex min-h-10 items-center font-medium text-brand-deep hover:underline sm:min-h-0">
              Sign in
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pb-16 pt-8 sm:px-6 sm:pt-12">
        <ScrollReveal direction="up" duration={500}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">{kicker}</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight text-ink sm:text-4xl">{title}</h1>
          <p className="mt-2 text-sm text-muted">
            Last updated: {lastUpdated} · Operated by {LEGAL_INFO.legalName}
          </p>
          {subtitle && <p className="mt-3 text-[0.9375rem] leading-relaxed text-ink-2">{subtitle}</p>}
        </ScrollReveal>

        <div className="mt-8 space-y-8 sm:space-y-10">{children}</div>
      </main>

      <footer className="border-t border-line bg-panel">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 px-4 py-5 text-xs text-muted sm:px-6">
          <span>
            © {new Date().getFullYear()} {LEGAL_INFO.legalName} · Thabaal
          </span>
          <nav aria-label="Legal and support pages" className="flex flex-wrap gap-x-4 gap-y-2">
            {LEGAL_NAV_LINKS.map((item) => (
              <Link key={item.href} href={item.href} className="inline-flex min-h-8 items-center hover:text-ink sm:min-h-0">
                {item.label}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  );
}
