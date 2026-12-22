import { CheckCircle2, Clock, FileText, Megaphone, Phone, Plus, RefreshCw, Search } from "@/components/icons";
import { StaggerGroup, StaggerItem } from "@/components/motion";
import type { Metadata } from "next";
import Link from "@/components/intent-link";
import { Stat } from "@/components/ui";
import { WhatsAppBubble } from "@/components/whatsapp-preview";

import { TemplatePreview } from "./template-preview";
import { WabaFilterBar } from "./waba-filter-bar";
import { db } from "@/lib/db";
import { fmtNumber } from "@/lib/format";
import { templateLabel } from "@/lib/plain-error";
import { getScope, owned } from "@/lib/session";
import { clientAccounts } from "@/lib/senders";
import { previewCustomer } from "@/lib/preview-customer";
import { CATEGORY_INFO, renderFor, type Category, type TemplateButton, type VarMap } from "@/lib/template";
import { deleteTemplate, syncTemplates } from "../actions/templates";

import { AutoSelect, PAction, PortalPage, T } from "../portal-ui";
import { planGate } from "@/app/dashboard/plan-lock";

export const metadata: Metadata = { title: "Templates" };
export const dynamic = "force-dynamic";

export default async function TemplatesPage({ searchParams }: PageProps<"/dashboard/templates">) {
  const locked = await planGate();
  if (locked) return locked;
  const sp = await searchParams;
  const { category, q } = sp;
  const sort = typeof sp.sort === "string" ? sp.sort : "latest";
  const st = typeof sp.st === "string" ? sp.st : "";
  const lg = typeof sp.lg === "string" ? sp.lg : "";
  const fm = typeof sp.fm === "string" ? sp.fm : "";
  const wabaParam = typeof sp.waba === "string" ? sp.waba.trim() : "";
  const active = (Object.keys(CATEGORY_INFO) as Category[]).find((c) => c === category);
  const query = typeof q === "string" ? q.trim() : "";
  const scope = await getScope();
  const canCreate = scope.canManage && scope.clientId;
  const [previewFor, accounts] = await Promise.all([
    previewCustomer(scope.clientId),
    scope.clientId ? clientAccounts(scope.clientId) : Promise.resolve([]),
  ]);
  const accountById = new Map(accounts.map((a) => [a.businessAccountId, a]));
  const activeWaba = wabaParam && accountById.has(wabaParam) ? wabaParam : "";
  const showWabaUi = accounts.length > 1;

  const qFilter = query
    ? {
        OR: [
          { name: { contains: query, mode: "insensitive" as const } },
          { body: { contains: query, mode: "insensitive" as const } },
          { language: { contains: query, mode: "insensitive" as const } },
        ],
      }
    : {};

  const stFilter =
    st === "approved" ? { status: "APPROVED" as const } : st === "review" ? { status: "PENDING" as const } : st === "rejected" ? { status: { in: ["REJECTED", "PAUSED", "DISABLED"] as ("REJECTED" | "PAUSED" | "DISABLED")[] } } : st === "draft" ? { status: "DRAFT" as const } : {};
  const lgFilter = lg ? { language: { startsWith: lg } } : {};
  const fmFilter = fm === "image" ? { headerType: "IMAGE" as const } : {};

  const orderBy =
    sort === "name"
      ? [{ name: "asc" as const }]
      : sort === "updated"
      ? [{ updatedAt: "desc" as const }, { createdAt: "desc" as const }]
      : [{ createdAt: "desc" as const }, { id: "desc" as const }];

  const wabaFilter = activeWaba ? { businessAccountId: activeWaba } : {};
  const [templatesAll, counts, statusCounts, wabaCounts] = await Promise.all([
    db.template.findMany({
      where: { ...owned(scope), ...(active ? { category: active } : {}), ...qFilter, ...stFilter, ...lgFilter, ...fmFilter, ...wabaFilter },
      include: { _count: { select: { campaigns: true } }, client: { select: { name: true, defaultImageUrl: true, bannerUrl: true } } },
      orderBy,
    }),
    db.template.groupBy({ by: ["category"], where: { ...owned(scope), ...wabaFilter }, _count: true }),
    // For the totals: every template's status across the selected scope.
    db.template.groupBy({ by: ["status"], where: { ...owned(scope), ...wabaFilter }, _count: true }),
    showWabaUi ? db.template.groupBy({ by: ["businessAccountId"], where: owned(scope), _count: true }) : Promise.resolve([]),
  ]);
  const wabaCountById = new Map(wabaCounts.map((w) => [w.businessAccountId ?? "", w._count]));
  const allWabaTotal = wabaCounts.reduce((a, w) => a + w._count, 0);
  const otherAccountFor = (bId: string | null) =>
    accounts.length === 2 ? accounts.find((a) => a.businessAccountId !== bId) ?? null : null;
  // Format "Text" / "Interactive" depends on the buttons, so it's applied here.
  const hasButtons = (t: { buttons: unknown }) => Array.isArray(t.buttons) && t.buttons.length > 0;
  const templates = fm === "interactive" ? templatesAll.filter(hasButtons) : fm === "text" ? templatesAll.filter((t) => t.headerType === "NONE" || t.headerType === "TEXT").filter((t) => !hasButtons(t)) : templatesAll;
  const total = counts.reduce((a, c) => a + c._count, 0);
  const byStatus = (...xs: string[]) => statusCounts.filter((c) => xs.includes(c.status)).reduce((n, c) => n + c._count, 0);
  // What an image template without its own picture will send.
  const fallbackFor = (c: { defaultImageUrl: string | null; bannerUrl: string | null }) => c.defaultImageUrl ?? c.bannerUrl;


  const qsFor = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(
      Object.entries({ category: active, q: query || undefined, sort: sort !== "latest" ? sort : undefined, st: st || undefined, lg: lg || undefined, fm: fm || undefined, waba: activeWaba || undefined, ...patch }).filter(([, v]) => v) as [string, string][],
    );
    return `/dashboard/templates${next.size ? `?${next}` : ""}`;
  };
  const statusPill = (s: string) =>
    s === "APPROVED" ? { tone: "ok", label: "Approved" } : s === "PENDING" ? { tone: "warn", label: "In review" } : s === "DRAFT" ? { tone: "mute", label: "Draft" } : { tone: "bad", label: s === "PAUSED" ? "Paused by Meta" : s === "DISABLED" ? "Disabled by Meta" : "Rejected" };
  const kindTone = { MARKETING: "warn", UTILITY: "info", AUTHENTICATION: "mute" } as const;
  const formatOf = (t: (typeof templates)[number]) => (t.headerType === "IMAGE" ? "Image" : hasButtons(t) ? "Interactive" : "Text");

  return (
    <PortalPage title="Templates" titleTa="டெம்ப்ளேட்" sub="Meta-approved messages you can send. Marketing, Utility and Authentication." subTa="நீங்கள் அனுப்பக்கூடிய மெட்டா அங்கீகரித்த செய்திகள்.">
      <StaggerGroup className="grid g4 keep2" style={{ marginBottom: 16 }}>
        <StaggerItem index={0} className="h-full">
          <Stat
            label="Total templates"
            value={fmtNumber(total)}
            sub="Synced with Meta"
            icon={<FileText className="size-4 shrink-0" />}
            tone="info"
            href="/dashboard/templates"
          />
        </StaggerItem>
        <StaggerItem index={1} className="h-full">
          <Stat
            label="Approved"
            value={fmtNumber(byStatus("APPROVED"))}
            sub="Ready to send"
            icon={<CheckCircle2 className="size-4 shrink-0" />}
            tone="brand"
            meter={total > 0 ? Math.round((byStatus("APPROVED") / total) * 100) : 0}
          />
        </StaggerItem>
        <StaggerItem index={2} className="h-full">
          <Stat
            label="Marketing"
            value={fmtNumber(counts.find((c) => c.category === "MARKETING")?._count ?? 0)}
            sub="Promotions & offers"
            icon={<Megaphone className="size-4 shrink-0" />}
            tone="violet"
            href={qsFor({ category: "MARKETING" })}
          />
        </StaggerItem>
        <StaggerItem index={3} className="h-full">
          <Stat
            label="In review / Draft"
            value={fmtNumber(byStatus("PENDING", "DRAFT"))}
            sub={byStatus("REJECTED", "PAUSED", "DISABLED") > 0 ? `${byStatus("REJECTED", "PAUSED", "DISABLED")} need fixing` : "Waiting on Meta"}
            icon={<Clock className="size-4 shrink-0" />}
            tone="amber"
          />
        </StaggerItem>
      </StaggerGroup>

      <p className="muted" style={{ marginBottom: 12 }}>
        <T ta="அங்கீகரிக்கப்பட்ட டெம்ப்ளேட்களால் மட்டுமே வாட்ஸ்அப்பில் செய்தி அனுப்ப முடியும். நீங்கள் தேர்ந்தெடுக்கும் வகையே விலையைத் தீர்மானிக்கும்: Marketing அதிகச் செலவு, Utility குறைவு, Authentication ஒருமுறை குறியீடுகளுக்கு.">
          WhatsApp only lets you send messages built from approved templates. The kind you choose decides the price: <b>Marketing</b> costs the most, <b>Utility</b> costs less, <b>Authentication</b> is for
          one-time codes.
        </T>
      </p>

      {showWabaUi && (
        <WabaFilterBar
          accounts={accounts.map((a) => ({
            businessAccountId: a.businessAccountId,
            label: a.displayLabels.join(", "),
            count: wabaCountById.get(a.businessAccountId) ?? 0,
          }))}
          allTotal={allWabaTotal}
          activeWaba={activeWaba}
          preserveParams={{
            category: active,
            q: query || undefined,
            sort: sort !== "latest" ? sort : undefined,
            st: st || undefined,
            lg: lg || undefined,
            fm: fm || undefined,
          }}
          canCreate={Boolean(canCreate)}
        />
      )}

      <div className="chips" style={{ marginBottom: 12, alignItems: "center" }}>
        {[{ key: "", label: "All", n: total }, ...(Object.keys(CATEGORY_INFO) as Category[]).map((c) => ({ key: c, label: CATEGORY_INFO[c].label, n: counts.find((x) => x.category === c)?._count ?? 0 }))].map((tab) => (
          <Link key={tab.key} className="chip" href={qsFor({ category: tab.key || undefined })} aria-current={(active ?? "") === tab.key ? "true" : undefined} scroll={false}>
            {tab.label} <small>{tab.n}</small>
          </Link>
        ))}
        {active && <span className="muted small" style={{ marginLeft: 8 }}>{CATEGORY_INFO[active].hint}</span>}
      </div>

      <form className="toolbar" role="search">
        {active && <input type="hidden" name="category" value={active} />}
        {activeWaba && <input type="hidden" name="waba" value={activeWaba} />}
        <div className="search">
          <Search aria-hidden className="shrink-0" />
          <input type="search" name="q" defaultValue={query} placeholder="Search template name or words inside" aria-label="Search templates" />
        </div>
        <AutoSelect name="st" label="Status" value={st} options={[{ value: "", label: "Status: all" }, { value: "approved", label: "Approved" }, { value: "review", label: "In review" }, { value: "rejected", label: "Rejected or paused" }, { value: "draft", label: "Draft" }]} />
        <AutoSelect name="lg" label="Language" value={lg} options={[{ value: "", label: "Language: all" }, { value: "en", label: "English" }, { value: "ta", label: "Tamil" }, { value: "hi", label: "Hindi" }]} />
        <AutoSelect name="fm" label="Format" value={fm} options={[{ value: "", label: "Format: all" }, { value: "text", label: "Text" }, { value: "image", label: "Image or media" }, { value: "interactive", label: "Interactive (buttons)" }]} />
        <AutoSelect name="sort" label="Sort" value={sort} options={[{ value: "latest", label: "Newest first" }, { value: "updated", label: "Recently changed" }, { value: "name", label: "Name A–Z" }]} />
        {canCreate && (
          <div className="tools" style={{ marginLeft: "auto" }}>
            <PAction action={syncTemplates} title="Fetch the latest templates and statuses from Meta">
              <RefreshCw aria-hidden className="ic shrink-0" style={{ width: 15, height: 15 }} /> <T ta="Meta-வுடன் ஒத்திசை">Sync with Meta</T>
            </PAction>
            {!showWabaUi && (
              <Link className="btn primary sm" href={activeWaba ? `/dashboard/templates/new?waba=${encodeURIComponent(activeWaba)}` : "/dashboard/templates/new"}>
                <Plus aria-hidden className="ic shrink-0" style={{ width: 15, height: 15 }} /> New template
              </Link>
            )}
          </div>
        )}
      </form>

      {/* The default picture for image templates is account setup: Settings › Data and connections. */}

      {templates.length ? (
        <StaggerGroup className="grid g3">
          {templates.map((t, idx) => {
            const r = renderFor({ ...t, headerText: t.headerText ?? "", footer: t.footer ?? "", variables: t.variables as VarMap }, previewFor);
            const sp2 = statusPill(t.status);
            const broken = ["REJECTED", "PAUSED", "DISABLED"].includes(t.status);
            const accInfo = t.businessAccountId ? accountById.get(t.businessAccountId) : null;
            const otherAcc = showWabaUi ? otherAccountFor(t.businessAccountId) : null;
            return (
              <StaggerItem key={t.id} index={idx} className="card h-full" style={{ display: "flex", flexDirection: "column" }}>
                <div className="hd" style={{ marginBottom: 8, flexWrap: "nowrap" }}>
                  <Link href={`/dashboard/templates/${t.id}`} title={t.name} style={{ fontWeight: 700, textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {templateLabel(t.name)}
                  </Link>
                  <span className={`pill ${sp2.tone}`}>{sp2.label}</span>
                </div>
                {showWabaUi && (
                  <div style={{ marginBottom: 8 }}>
                    <span
                      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-brand/45 bg-brand-soft px-2.5 py-0.5 text-[11.5px] font-bold text-brand-deep"
                      title={t.businessAccountId ? `WhatsApp account ${t.businessAccountId}` : "Shared / default account"}
                    >
                      <Phone aria-hidden className="size-3 shrink-0" />
                      <span className="truncate">
                        {accInfo ? accInfo.displayLabels.join(", ") : t.businessAccountId ? `WABA ${t.businessAccountId.slice(-4)}` : "Default account"}
                      </span>
                    </span>
                  </div>
                )}
                <div className="phone" style={{ maxHeight: 240, overflow: "hidden" }}>
                  <WhatsAppBubble
                    header={r.header}
                    headerImage={t.headerType === "IMAGE" ? t.headerMediaUrl || fallbackFor(t.client) : undefined}
                    body={r.body}
                    footer={r.footer}
                    buttons={t.buttons as TemplateButton[]}
                    className="pointer-events-none max-w-[17rem]"
                  />
                </div>
                <p className="muted small" style={{ marginTop: 10 }}>
                  <span className={`pill ${kindTone[t.category as Category]}`}>{CATEGORY_INFO[t.category as Category].label}</span>{" "}
                  {!scope.clientId && `${t.client.name} · `}
                  {t.language} · {formatOf(t)} · {t._count.campaigns ? `used in ${t._count.campaigns} campaign${t._count.campaigns > 1 ? "s" : ""}` : "not in a campaign yet"}
                  {t.qualityScore && t.qualityScore !== "UNKNOWN" && ` · quality ${t.qualityScore.toLowerCase()}`}
                </p>
                {broken && t.statusReason && (
                  <p className="small down" style={{ marginTop: 8 }}>
                    <b>{t.statusReason}</b>
                  </p>
                )}
                {t.headerType === "IMAGE" && !t.headerMediaUrl && !fallbackFor(t.client) && (
                  <p className="note small" style={{ marginTop: 8 }}>
                    Image missing: sends will fail until you add one, or set a default image above.
                  </p>
                )}
                <div className="tools" style={{ marginTop: "auto", paddingTop: 10 }}>
                  <TemplatePreview
                    id={t.id}
                    name={templateLabel(t.name)}
                    summary={`${CATEGORY_INFO[t.category as Category].label} · ${t.language} · ${formatOf(t)} · ${sp2.label}`}
                    kind={CATEGORY_INFO[t.category as Category].label}
                    priceBand={t.category === "MARKETING" ? "Highest" : t.category === "UTILITY" ? "Lower" : "Fixed by Meta"}
                    used={t._count.campaigns ? `In ${t._count.campaigns} campaign${t._count.campaigns > 1 ? "s" : ""}` : "Not in a campaign yet"}
                    why={broken ? t.statusReason : null}
                    canTest={Boolean(scope.canManage) && t.status === "APPROVED"}
                    useHref={t.category === "MARKETING" && t.status === "APPROVED" && canCreate ? "/dashboard/campaigns/new" : null}
                  >
                    <WhatsAppBubble
                      header={r.header}
                      headerImage={t.headerType === "IMAGE" ? t.headerMediaUrl || fallbackFor(t.client) : undefined}
                      body={r.body}
                      footer={r.footer}
                      buttons={t.buttons as TemplateButton[]}
                      className="pointer-events-none max-w-[17rem]"
                    />
                  </TemplatePreview>
                  {t.category === "MARKETING" && t.status === "APPROVED" && canCreate && (
                    <Link className="btn sm primary" href="/dashboard/campaigns/new">
                      <T>Use in campaign</T>
                    </Link>
                  )}
                  {scope.canManage && (
                    <Link className="btn sm ghost" href={`/dashboard/templates/${t.id}`}>
                      <T>{broken ? "Fix and resend" : "Edit"}</T>
                    </Link>
                  )}
                  {canCreate && otherAcc && (
                    <Link className="btn sm ghost" href={`/dashboard/templates/new?from=${t.id}&waba=${encodeURIComponent(otherAcc.businessAccountId)}`}>
                      <T ta={`${otherAcc.displayLabels[0]}-க்கு நகல்`}>{`Copy to ${otherAcc.displayLabels[0]}`}</T>
                    </Link>
                  )}
                  {canCreate && (
                    <Link className="btn sm ghost" href={`/dashboard/templates/new?from=${t.id}`}>
                      <T ta="நகல்">Duplicate</T>
                    </Link>
                  )}
                  {scope.canManage && (
                    <PAction action={deleteTemplate.bind(null, t.id)} className="sm ghost" confirm={`Delete "${t.name}"? This also deletes it from Meta.`} aria-label={`Delete ${t.name}`}>
                      <T>Delete</T>
                    </PAction>
                  )}
                </div>
              </StaggerItem>
            );
          })}
        </StaggerGroup>
      ) : (
        <section className="card">
          <h2>{query ? `No templates matching “${query}”` : "No templates match"}</h2>
          <p className="muted" style={{ marginTop: 6 }}>
            {query || st || lg || fm || active || activeWaba
              ? "Try another filter, or create a template specifically for this WhatsApp number."
              : canCreate
                ? "Create one here, or sync the templates you already made in WhatsApp Manager."
                : "Message templates approved for your WhatsApp number will appear here."}
          </p>
          {canCreate && activeWaba && (
            <div className="tools" style={{ marginTop: 12 }}>
              <Link className="btn primary sm" href={`/dashboard/templates/new?waba=${encodeURIComponent(activeWaba)}`}>
                <Plus aria-hidden className="ic shrink-0" style={{ width: 15, height: 15 }} />{" "}
                <T ta="இந்த எண்ணிற்கு டெம்ப்ளேட் உருவாக்கு">Create template for this number</T>
              </Link>
              <Link className="btn sm ghost" href="/dashboard/templates">
                <T ta="அனைத்து எண்களின் டெம்ப்ளேட்களையும் பார்">View all numbers</T>
              </Link>
            </div>
          )}
        </section>
      )}
    </PortalPage>
  );
}
