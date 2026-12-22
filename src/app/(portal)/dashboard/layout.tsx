import type { Metadata, Viewport } from "next";
import Link from "@/components/intent-link";
import { cache } from "react";
import { CallWidget } from "@/components/call-widget";
import { isSectionEnabled } from "@/lib/client-sections";
import { db } from "@/lib/db";
import { pendingSignupCount } from "@/lib/meta-signup";
import { getScope, owned, ownedMessages, requireUser } from "@/lib/session";
import { getSettings, isSimulated } from "@/lib/provider";
import { clientNumbers, normalizeNumberName, senderFor } from "@/lib/senders";
import { themeCss, themeStyle } from "@/lib/theme";
import { ClientSwitcher, HeaderClientSwitcher } from "./client-switcher";
import { BottomNav, SettingsLink, SideNav, type NavRole } from "./nav";
import { WalletBanner } from "./wallet/wallet-banner";
import { NotificationBell, NotificationProvider } from "@/components/notification-center";
import { ShellProvider } from "@/components/shell-tools";
import { ThemeToggle } from "@/components/theme-toggle";
import { LanguageSwitch, LanguageToggle } from "@/lib/i18n/language-switch";
import { AppearanceSync } from "@/components/appearance-sync";
import { IconSetLink } from "@/components/icon-set-link";
import { InlineScript } from "@/components/inline-script";
import { UsageBeacon } from "@/components/usage-beacon";
import { PlanLockPopup } from "./plan-lock-popup";
import "./portal.css";
import "./mobile.css";
import "./design.css";
import { PlanDueBar } from "./plan-due-bar";
import { ViewOnlyBar } from "./view-only-bar";
import { DemoWorkspaceBanner } from "@/components/demo-workspace-banner";
import { WhatsAppHealthBar } from "@/components/whatsapp-health-bar";
import type { WhatsAppHealthItem } from "@/app/api/whatsapp-health/route";
import { MetaPaymentWatcher } from "./meta-payment-popup";
import { getActiveMetaPaymentPauses, type ActiveMetaPaymentPause } from "@/lib/meta-payment";
import { LogOut } from "@/components/icons";
import { logout } from "@/app/login/actions";
import { clientAccessNow } from "@/lib/plan-access";
import { inr } from "@/lib/account-plans";
import { livePlans } from "@/lib/plan-prices-server";
import { appearanceAttrs, appearanceDataset, appearanceScript, resolveAppearance } from "@/lib/appearance";
import { redirect } from "next/navigation";

/** The client whose look the dashboard wears: a client login's own, or the one an admin picked.
    Read once per request (the metadata and the layout both need it). */
const brandedClient = cache(async () => {
  const scope = await getScope();
  return scope.clientId ? db.client.findUnique({ where: { id: scope.clientId } }) : null;
});

export async function generateMetadata(): Promise<Metadata> {
  const client = await brandedClient();
  // One tab icon: listing mark.png (127 KB) as a second one made browsers download it on every first visit.
  const icons = {
    icon: [{ url: "/icon", type: "image/png", sizes: "512x512" }],
    shortcut: "/icon",
    apple: [{ url: "/apple-icon", sizes: "180x180", type: "image/png" }],
  };
  const common = { applicationName: "Thabaal", manifest: "/manifest.webmanifest", icons, appleWebApp: { capable: true, title: "Thabaal", statusBarStyle: "default" as const } };
  return client
    ? { ...common, title: { default: `Thabaal · ${client.name}`, template: `%s · ${client.name} · Thabaal` } }
    : { ...common, title: { default: "Thabaal · Customer Messaging", template: "%s · Thabaal" } };
}

export async function generateViewport(): Promise<Viewport> {
  // The cream top bar; the theme script switches it to the dark canvas when dark mode is on.
  return { themeColor: "#FFF9F0" };
}

/** Thabaal's mark and name: the product's own brand, top left of every page. */
function Logo({ size }: { size: "sm" | "md" }) {
  return (
    <Link
      href="/dashboard"
      aria-label="Thabaal home"
      className={`flex shrink-0 items-center gap-2 transition hover:opacity-90 ${size === "md" ? "-translate-x-1.5" : ""}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brands/thabaal/artifact-logo.png"
        alt=""
        width={40}
        height={22}
        data-keep
        className={`h-auto dark:[filter:drop-shadow(0_0_0.6px_#fff)_drop-shadow(0_0_1.2px_rgb(255_255_255/0.55))] ${size === "md" ? "w-11" : "w-9"}`}
      />
      {/* The same drawn wordmark as the sign-in page (dark letters by day, white at night), not typed text. A copy
          sized for the menu (shown 24–28px tall; 7 KB instead of the sign-in page's 120 KB). */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brands/thabaal/w-day-sm.png"
        alt="thabaal"
        width={300}
        height={84}
        data-keep
        className={`w-auto dark:hidden ${size === "md" ? "h-7" : "h-6"}`}
      />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brands/thabaal/w-night-sm.png"
        alt="thabaal"
        width={300}
        height={84}
        data-keep
        className={`hidden w-auto dark:block ${size === "md" ? "h-7" : "h-6"}`}
      />
    </Link>
  );
}

/** The client's own logo (white-label), or its initials. */
function ClientMark({ logoUrl, name, size = "md" }: { logoUrl?: string | null; name: string; size?: "sm" | "md" }) {
  const sz = size === "sm" ? "size-7" : "size-8";
  if (logoUrl) {
    // eslint-disable-next-line @next/next/no-img-element -- admin-supplied path or URL of any size
    return <img src={logoUrl} alt="" data-keep className={`${sz} shrink-0 rounded-control object-cover ring-1 ring-line`} />;
  }
  const initials =
    name
      .split(/\s+/)
      .map((w) => w[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?";
  return <span className={`grid ${sz} shrink-0 place-items-center rounded-control bg-brand-soft text-xs font-bold text-ink ring-1 ring-line`}>{initials}</span>;
}

export default async function DashboardLayout({ children }: LayoutProps<"/dashboard">) {
  await requireUser();
  const scope = await getScope();
  // Admins work in the admin panel. The business app opens for them only inside one business (Help a client ›
  // Open to make changes, or read-only); the old "All clients" view of every business together doesn't open.
  if (scope.isAdmin && !scope.clientId) redirect("/admin");
  const [settings, client, sender, connectedNumbers, clients, rawOpenReplies, rawOrdersToHandle, rawPaymentsToCheck, requestsToCheck, access, plans, metaPaymentPauses] = await Promise.all([
    getSettings(),
    brandedClient(),
    scope.clientId ? senderFor(scope.clientId) : null,
    scope.clientId ? clientNumbers(scope.clientId).catch(() => []) : Promise.resolve([]),
    scope.isAdmin ? db.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
    db.reply.groupBy({ by: ["customerId"], where: { handled: false, customer: { ...owned(scope), chatArchivedAt: null } } }).then((g) => g.length),
    // New orders to confirm plus confirmed or paid ones to pack: the same work Home and Orders count.
    db.order.count({ where: { status: { in: ["NEW", "CONFIRMED", "PAID"] }, ...owned(scope) } }).catch(() => 0),
    // Payments that need someone: customers who say they paid (check the bank), and refunds still due.
    db.order
      .count({
        where: {
          ...owned(scope),
          OR: [
            { paidAt: null, paymentClaimedAt: { not: null }, status: { not: "CANCELLED" } },
            { status: "CANCELLED", refundedAt: null, OR: [{ paidAt: { not: null } }, { paidAmount: { gt: 0 } }] },
          ],
        },
      })
      .catch(() => 0),
    // Thabaal only: plan payments clients sent for checking that nobody has verified yet (the Requests page).
    scope.isAdmin ? Promise.all([db.planPurchase.count({ where: { status: "PENDING" } }).catch(() => 0), pendingSignupCount()]).then(([a, b]) => a + b) : 0,
    // Plan payment state for the notice above each page (lib/plan-access.ts): already read by getScope this request.
    scope.clientId ? clientAccessNow(scope.clientId).catch(() => null) : null,
    scope.clientId ? livePlans().catch(() => []) : [],
    scope.clientId ? getActiveMetaPaymentPauses(scope.clientId).catch(() => [] as ActiveMetaPaymentPause[]) : Promise.resolve([] as ActiveMetaPaymentPause[]),
  ]);

  const renewPlan = access ? plans.find((p) => p.k === access.plan) : undefined;
  const renewAmount = renewPlan ? inr(renewPlan.p[access?.cycle === "q" || access?.cycle === "y" ? access.cycle : "m"]) : null;
  // A running auto-pay subscription renews by itself, so the "due" notice stays quiet (checked only when it would show).
  const autoPayOn =
    !!scope.clientId && !!access && (access.state === "due" || access.state === "overdue")
      ? !!(await db.razorpayRecord
          .findFirst({ where: { kind: "subscription", purpose: "plan", clientId: scope.clientId, status: { in: ["authenticated", "active"] } }, select: { id: true } })
          .catch(() => null))
      : false;

  const disabledSections = client?.disabledSections ?? [];
  const ordersOn = isSectionEnabled(disabledSections, "orders");
  const repliesOn = isSectionEnabled(disabledSections, "replies");
  const callsOn = isSectionEnabled(disabledSections, "calls");
  const notificationsOn = isSectionEnabled(disabledSections, "notifications");

  const openReplies = repliesOn ? rawOpenReplies : 0;
  const ordersToHandle = ordersOn ? rawOrdersToHandle : 0;
  const unreadNotifications = openReplies + ordersToHandle;
  const paymentsToCheck = ordersOn ? rawPaymentsToCheck : 0;

  const look = resolveAppearance(settings.appearance, client);
  const lookData = appearanceDataset(look);
  const name = client?.name ?? (scope.isAdmin ? "All clients" : "Thabaal");
  const via = settings.provider === "LOCAL" ? "Local session" : "Meta Cloud API";
  const live = !isSimulated(settings, client && sender ? sender.cfg : undefined);
  // A client without its own number: say so plainly (to the client too), never "demo mode".
  const notConnected = settings.provider === "META" && Boolean(client) && Boolean(sender?.cfg.notConnected);

  const role: NavRole = !scope.isAdmin && scope.operator && !scope.manager ? "staff" : "manager";

  // The real connection state, in plain words. Setup details are the admin's to fix.
  const dotLine = (tone: "ok" | "warn", text: string) => (
    <span className={`flex min-w-0 items-center gap-1.5 font-medium ${tone === "ok" ? "text-ink-2" : "text-warning"}`}>
      <span aria-hidden className={`size-2 shrink-0 rounded-full ${tone === "ok" ? "bg-success-solid" : "bg-warning-solid"}`} />
      <span className="truncate">{text}</span>
    </span>
  );
  const status = notConnected
    ? dotLine("warn", scope.isAdmin ? "WhatsApp not connected: add this client's number" : "WhatsApp not connected yet")
    : live
      ? dotLine("ok", scope.isAdmin && !client ? `Sending via ${via}` : "WhatsApp connected")
      : scope.isAdmin
        ? dotLine("warn", `Demo mode · ${via} not set up`)
        : null;

  const nowHealthMs = Date.now();
  const initialWhatsAppHealth: WhatsAppHealthItem[] = connectedNumbers.map((n, index) => ({
    id: n.id,
    label: normalizeNumberName(n.label, { index, isDefault: n.isDefault }),
    displayPhone: n.displayPhone || "",
    isDefault: n.isDefault,
    qualityRating: n.qualityRating ? n.qualityRating.toUpperCase() : null,
    messagingTier: n.messagingTier ?? null,
    statusCheckedAt: n.statusCheckedAt?.toISOString() ?? null,
    stale: !n.statusCheckedAt || nowHealthMs - n.statusCheckedAt.getTime() > 24 * 60 * 60_000,
  }));

  return (
    <NotificationProvider initialUnreadCount={unreadNotifications}>
      <ShellProvider notifications={notificationsOn}>
        <div {...appearanceAttrs(look)} style={themeStyle(client)} className="min-h-dvh w-full overflow-x-clip bg-canvas lg:flex lg:items-start lg:gap-3 lg:bg-desk lg:p-3 print:bg-white print:p-0">
          {client && themeCss(client) && <style>{themeCss(client)}</style>}
          {/* The portal's look (Settings → Appearance, or this client's own): set on <html> before
              anything paints, so sheets and dialogs wear it too. */}
          <IconSetLink set={lookData.iconset} />
          <InlineScript html={appearanceScript(lookData)} />
          <AppearanceSync data={lookData} />
          {/* Sections a business opens, for the admin panel's Usage page (Thabaal's own logins aren't counted). */}
          {!scope.isAdmin && <UsageBeacon />}
          <a href="#main" className="sr-only z-[70] rounded-control bg-panel px-4 py-2 text-sm font-medium text-ink shadow-pop focus:not-sr-only focus:fixed focus:left-4 focus:top-4">
            Skip to content
          </a>

          {/* Computers: two floating bars on a darker backdrop. The menu (white) stays pinned while the
              page bar (cream) scrolls with the window, so sticky headers and pinned buttons keep working. */}
          <aside className="sticky top-3 hidden h-[calc(100dvh-1.5rem)] w-[248px] shrink-0 flex-col overflow-hidden rounded-[22px] border border-line bg-panel shadow-float lg:flex print:!hidden">
            <div className="flex h-[72px] shrink-0 items-center justify-center border-b border-line px-5">
              <Logo size="md" />
            </div>
            {scope.isAdmin && (
              <div className="shrink-0 px-3 pb-1 pt-3">
                <ClientSwitcher clients={clients} current={scope.clientId} />
              </div>
            )}
            <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
              <SideNav
                isAdmin={scope.isAdmin}
                showWallet={client?.billingMode === "wallet"}
                disabledSections={disabledSections}
                openReplies={openReplies}
                newOrders={ordersToHandle}
                unreadNotifications={unreadNotifications}
                paymentsToCheck={paymentsToCheck}
                requestsToCheck={requestsToCheck}
              />
              <Link href="/dashboard/guide" className="mt-4 block px-3 text-[12.5px] text-muted underline-offset-4 hover:text-ink hover:underline">
                What changed in this menu
              </Link>
            </div>
            <div className="shrink-0 border-t border-line p-3 space-y-2">
              <div className="flex items-center justify-between px-1">
                <span className="text-2xs font-semibold text-muted">மொழி / Lang</span>
                <LanguageSwitch size="sm" />
              </div>
              {/* The business card opens Settings; sign out sits beside it, the last thing in the menu. */}
              <div className="flex items-center gap-1">
                <Link href="/dashboard/settings" className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl p-2 transition hover:bg-sunken">
                  <ClientMark logoUrl={client?.logoUrl} name={name} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-semibold text-ink">{name}</span>
                    {status && <span className="block text-[12px]">{status}</span>}
                  </span>
                </Link>
                <form action={logout} className="shrink-0">
                  <button
                    type="submit"
                    title="Sign out · வெளியேறு"
                    aria-label="Sign out"
                    className="flex h-12 w-11 flex-col items-center justify-center gap-0.5 rounded-xl border border-line text-muted transition hover:border-danger-border hover:bg-danger-bg hover:text-danger"
                  >
                    <LogOut aria-hidden className="size-[18px]" />
                    <span className="text-[10px] font-semibold leading-none">Logout</span>
                  </button>
                </form>
              </div>
            </div>
          </aside>

          {/* Phones and tablets: a slim top bar with the logo, the business and quick controls. */}
          <header data-mhead className="sticky top-0 z-30 w-full border-b border-line bg-canvas/95 pt-[env(safe-area-inset-top)] text-ink backdrop-blur-md lg:hidden print:hidden">
            <div className="flex h-14 items-center gap-1.5 pl-3 pr-1.5 sm:gap-3 sm:pl-4 sm:pr-2">
              <Logo size="sm" />
              {scope.isAdmin ? (
                <HeaderClientSwitcher clients={clients} current={scope.clientId} title={client ? name : "All clients"}>
                  <span className="block text-2xs leading-tight">{status}</span>
                </HeaderClientSwitcher>
              ) : (
                // Under 360px there's no room for a readable name next to the controls; the page title has it.
                <Link
                  href="/dashboard/settings#profile-picture"
                  className="flex min-w-0 flex-1 items-center justify-end gap-2 rounded-lg px-1 py-0.5 transition hover:bg-sunken [@media(max-width:359px)]:invisible"
                >
                  <div className="min-w-0 text-right">
                    <p className="truncate text-xs font-semibold leading-tight text-ink">{name}</p>
                    {status && <div className="flex justify-end text-2xs leading-tight">{status}</div>}
                  </div>
                  {client && (
                    <span className="hidden shrink-0 sm:inline-flex">
                      <ClientMark logoUrl={client.logoUrl} name={name} size="sm" />
                    </span>
                  )}
                </Link>
              )}
              {/* 40px tap targets on phones; the light/dark switch lives in Settings there, to leave room for the name. */}
              <LanguageSwitch size="sm" className="h-11 shrink-0 max-sm:hidden [&>button]:min-h-10 [&>button]:min-w-10" />
              <LanguageToggle className="sm:hidden" />
              <ThemeToggle className="max-sm:hidden" />
              {notificationsOn && <NotificationBell className="max-sm:size-10" />}
              <SettingsLink />
              <form action={logout} className="shrink-0">
                <button
                  type="submit"
                  title="Sign out · வெளியேறு"
                  aria-label="Sign out"
                  className="grid size-10 shrink-0 place-items-center rounded-xl text-muted transition hover:bg-danger-bg hover:text-danger active:scale-95 sm:size-11"
                >
                  <LogOut aria-hidden className="size-5" />
                </button>
              </form>
            </div>
          </header>

          <div className="app-canvas min-w-0 flex-1 lg:min-h-[calc(100dvh-1.5rem)] lg:rounded-[22px] lg:border lg:border-line lg:bg-canvas lg:shadow-float print:border-0 print:shadow-none print:bg-none">
            <main
              id="main"
              className="stagger relative mx-auto w-full px-3.5 pb-[calc(4.75rem+env(safe-area-inset-bottom))] pt-3.5 sm:px-6 sm:pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:pt-6 lg:px-[clamp(2rem,2.5vw,3.5rem)] lg:pb-12 lg:pt-7 print:p-0"
            >
              {/* Every page sits in the portal design (portal.css); pages built from it add their own frame. */}
              <div className="thabaal-portal">
                <div className="wrapin">
                  <DemoWorkspaceBanner mode={client?.workspaceMode} clientId={client?.id} clientName={client?.name} />
                  {initialWhatsAppHealth.length > 0 && <WhatsAppHealthBar initialNumbers={initialWhatsAppHealth} />}
                  {scope.viewOnly && <ViewOnlyBar name={scope.clientName ?? "this business"} />}
                  {/* Unpaid business: pages open, and any change answers with the "Subscribe to continue" popup. */}
                  {scope.planLocked && <PlanLockPopup canPay={scope.manager && !scope.viewOnly} />}
                  {client?.billingMode === "wallet" && <WalletBanner clientId={client.id} lowAlert={client.walletLowAlert} />}
                  <MetaPaymentWatcher initialPauses={metaPaymentPauses} />
                  {access && <PlanDueBar state={access.state} days={access.days} amount={renewAmount} isAdmin={scope.isAdmin} autoPay={autoPayOn} />}
                  {children}
                </div>
              </div>
            </main>
          </div>
          {callsOn && scope.canOperate && <CallWidget />}
          <BottomNav
            isAdmin={scope.isAdmin}
            showWallet={client?.billingMode === "wallet"}
            role={role}
            disabledSections={disabledSections}
            openReplies={openReplies}
            newOrders={ordersToHandle}
            unreadNotifications={unreadNotifications}
            paymentsToCheck={paymentsToCheck}
            requestsToCheck={requestsToCheck}
          />
        </div>
      </ShellProvider>
    </NotificationProvider>
  );
}
