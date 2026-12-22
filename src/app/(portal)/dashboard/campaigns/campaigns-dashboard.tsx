"use client";
import { safeAction } from "@/components/toast";
import { confirmAction } from "@/components/confirm";

import React, { useState, useEffect, useTransition } from "react";
import Link from "@/components/intent-link";
import { ArrowUpRight, IndianRupee, Plus, Send, ShoppingBag } from "@/components/icons";
import { StaggerGroup, StaggerItem } from "@/components/motion";
import { Stat } from "@/components/ui";
import { PortalPage, T } from "../portal-ui";
import { deleteCampaign, duplicateCampaign, resumeMetaPaymentCampaign, toggleCampaign } from "../actions/campaigns";
import { useRouter } from "next/navigation";
import { useLanguage } from "@/lib/i18n/context";

export type CampaignItem = {
  id: string;
  n: string;
  w: string;
  tpl: string;
  s: "scheduled" | "running" | "paused" | "completed" | "drafts";
  aud: string;
  cnt: number;
  /** Scheduled: people in the audience the send will leave out (an offer within the gap, or held back by Meta). */
  skip?: number;
  /** Accepted by Meta; failures are in `fail`. */
  sent: number;
  read?: number;
  seen: number;
  rep: number;
  ord: number;
  sp: number;
  sale: number;
  fail?: number;
  est?: number;
  body?: string;
  buttons?: string[];
  isLive?: boolean;
  targetAtStart?: number;
  pauseReason?: string | null;
  pausedError?: string | null;
  paymentFailedCount?: number;
  billingUrl?: string | null;
  billingMode?: string | null;
  scheduleType?: "ONCE" | "WEEKLY";
  runsCount?: number;
  lastRunStatus?: string | null;
  lastRunAt?: string | null;
};

export type CampaignsDashboardProps = {
  kpi: {
    sent: number;
    spent: number;
    sales: number;
    back: number;
  };
  campaigns: CampaignItem[];
  canManage: boolean;
  children?: React.ReactNode;
  /** Today's Meta limit card, under the figures. */
  limitCard?: React.ReactNode;
  /** Compact actionable multi-number opportunities strip (Surface 1). */
  opportunitiesCard?: React.ReactNode;
  /** False for a marketing-only business: every automation is order-based, so the tab is hidden. */
  showAutomations?: boolean;
};

const TAB_DEFS = [
  { id: "all", label: "All", ta: "அனைத்தும்" },
  { id: "scheduled", label: "Scheduled", ta: "திட்டமிடப்பட்டது" },
  { id: "running", label: "Running", ta: "இயங்குகிறது" },
  { id: "completed", label: "Completed", ta: "முடிந்தது" },
  { id: "drafts", label: "Drafts", ta: "வரைவுகள்" },
  { id: "paused", label: "Paused", ta: "நிறுத்தப்பட்டது" },
  { id: "auto", label: "Automations", ta: "தானியங்கு" },
] as const;

type TabId = (typeof TAB_DEFS)[number]["id"];

const SL: Record<CampaignItem["s"], [string, string, string]> = {
  scheduled: ["info", "Scheduled", "திட்டமிடப்பட்டது"],
  running: ["ok", "Running", "இயங்குகிறது"],
  completed: ["mute", "Completed", "முடிந்தது"],
  drafts: ["mute", "Draft", "வரைவு"],
  paused: ["warn", "Paused", "நிறுத்தப்பட்டது"],
};

function R(n: number) {
  return "₹" + Math.round(n).toLocaleString("en-IN");
}

function ver(c: CampaignItem, isTamil = false): [string, string] | null {
  if (!c.sp || !c.ord) return null;
  const r = c.sale / c.sp;
  if (isTamil) {
    return r >= 10 ? ["ok", "மிகச் சிறந்த பலன்"] : r >= 3 ? ["warn", "நல்ல பலன்"] : ["bad", "செலவுக்கு ஏற்ற பலனில்லை"];
  }
  return r >= 10 ? ["ok", "Working well"] : r >= 3 ? ["warn", "OK"] : ["bad", "Not paying back"];
}

/** How many read it: counted when known, else from the read rate. */
const readOf = (c: CampaignItem) => c.read ?? Math.round((c.sent * c.seen) / 100);

function sum(c: CampaignItem, isTamil = false) {
  const r = Math.round((c.sale / c.sp) * 100) / 100;
  if (isTamil) {
    return (
      `${c.sent.toLocaleString("en-IN")} வாடிக்கையாளர்களை சென்றடைந்தது${c.fail ? ` (${c.fail} தோல்வி, காரணம் முடிவுப் பக்கத்தில்)` : ""}. ` +
      `${readOf(c).toLocaleString("en-IN")} பேர் படித்தனர். ` +
      `${c.ord} ஆர்டர்கள் மூலம் ${R(c.sale)} விற்பனை வந்தது. ` +
      (c.sp > 0 ? `செலவு ${R(c.sp)}. ஒவ்வொரு ₹1 செலவுக்கும் ${R(r)} விற்பனை.` : "செய்திக் கட்டணம் இன்னும் பதிவாகவில்லை.")
    );
  }
  return (
    "Reached " +
    c.sent.toLocaleString("en-IN") +
    " customers" +
    (c.fail ? ` (${c.fail} failed: see why in View result)` : "") +
    ". " +
    readOf(c).toLocaleString("en-IN") +
    " read it. " +
    c.ord +
    " paid orders brought " +
    R(c.sale) +
    (c.sp > 0 ? ". You spent " + R(c.sp) + ". Every ₹1 spent brought " + R(r) + " in sales." : ". No message cost recorded yet.")
  );
}

export function CampaignsDashboard({ kpi, campaigns: initialCampaigns, canManage, children, limitCard, opportunitiesCard, showAutomations = true }: CampaignsDashboardProps) {
  const tabDefs = showAutomations ? TAB_DEFS : TAB_DEFS.filter((t) => t.id !== "auto");
  const router = useRouter();
  const { isTamil } = useLanguage();
  const [items, setItems] = useState<CampaignItem[]>(initialCampaigns);
  const [tab, setTab] = useState<TabId>("all");
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showCompare, setShowCompare] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [progModal, setProgModal] = useState<CampaignItem | null>(null);
  const [pvModal, setPvModal] = useState<CampaignItem | null>(null);
  const [, startTransition] = useTransition();

  // Keep state updated when server revalidates (React-recommended state adjustment during render)
  const [prevInitial, setPrevInitial] = useState(initialCampaigns);
  if (initialCampaigns !== prevInitial) {
    setPrevInitial(initialCampaigns);
    setItems(initialCampaigns);
  }

  // Sync tab with URL hash on mount & hash change
  useEffect(() => {
    const handleHash = () => {
      const h = window.location.hash.replace("#", "").toLowerCase() as TabId;
      if (TAB_DEFS.some((t) => t.id === h) && (showAutomations || h !== "auto")) {
        setTab(h);
      }
    };
    handleHash();
    window.addEventListener("hashchange", handleHash);
    return () => window.removeEventListener("hashchange", handleHash);
  }, [showAutomations]);

  const switchTab = (t: TabId) => {
    setTab(t);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `#${t}`);
    }
  };

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => {
      setToastMsg((prev) => (prev === msg ? null : prev));
    }, 2800);
  };

  // Compare selection toggle
  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const handleCompareClick = () => {
    if (selectedIds.length < 2) {
      showToast("Tick “Compare” on two or more campaigns");
      return;
    }
    setShowCompare(true);
  };

  // Action handlers
  const handlePause = async (c: CampaignItem) => {
    if (c.isLive) {
      startTransition(async () => {
        const res = await safeAction(() => toggleCampaign(c.id, false));
        showToast(res.message || "Campaign paused");
        router.refresh();
      });
    } else {
      setItems((prev) => prev.map((x) => (x.id === c.id ? { ...x, s: "paused" } : x)));
      showToast("Campaign paused");
    }
  };

  const handleResume = async (c: CampaignItem) => {
    if (c.isLive) {
      if (c.pauseReason === "META_PAYMENT" || (c.paymentFailedCount ?? 0) > 0) {
        const retryCount = c.paymentFailedCount ?? 0;
        const ok = await confirmAction({
          title: isTamil
            ? "Meta பில்லிங் / பேமெண்ட் சரிசெய்யப்பட்டதா?"
            : "Confirm Meta billing & eligibility resolution",
          message: isTamil
            ? `"${c.n}" கேம்பெயினைத் தொடரும் முன் Meta Billing Hub-ல் பேமெண்ட் அல்லது கணக்குப் பிரச்சனையை சரிசெய்துவிட்டீர்களா?\n\nஆம் எனில், முதலில் 1 சோதனை மெசேஜ் அனுப்பி உறுதி செய்த பின், ஃபெயில் ஆன ${retryCount} வாடிக்கையாளர்களுக்கும் மீதமுள்ளவர்களுக்கும் அனுப்பப்படும்.`
            : `Have you resolved the Meta WhatsApp billing or business eligibility issue in Meta Business Manager before resuming "${c.n}"?\n\nWe will verify your Meta account health, send 1 test message first, and automatically retry ${retryCount} failed recipient(s) plus remaining queued recipients cleanly.`,
          confirmLabel: isTamil ? "ஆம், சரிபார்த்த பின் Resume செய்" : "Yes, verify Meta & resume",
        });
        if (!ok) return;
        startTransition(async () => {
          const res = await safeAction(() => resumeMetaPaymentCampaign(c.id, { confirmed: true }));
          showToast(res.message || (res.ok ? "Campaign resumed" : "Could not resume campaign"));
          router.refresh();
        });
        return;
      }
      startTransition(async () => {
        const res = await safeAction(() => toggleCampaign(c.id, true));
        showToast(res.message || "Campaign resumed");
        router.refresh();
      });
    } else {
      setItems((prev) => prev.map((x) => (x.id === c.id ? { ...x, s: "running" } : x)));
      showToast("Campaign resumed");
    }
  };

  const handleDelete = async (c: CampaignItem) => {
    // The portal's own dialog, like every other delete (a browser pop-up looks foreign and blocks the page).
    if (!(await confirmAction({ title: `Delete "${c.n}"?`, message: "Messages already sent stay in the log.", confirmLabel: "Delete", danger: true }))) return;
    if (c.isLive) {
      startTransition(async () => {
        const res = await safeAction(() => deleteCampaign(c.id));
        showToast(res.message || "Campaign deleted");
        router.refresh();
      });
    } else {
      setItems((prev) => prev.filter((x) => x.id !== c.id));
      setSelectedIds((prev) => prev.filter((x) => x !== c.id));
      showToast("Campaign deleted");
    }
  };

  const handleDuplicate = async (c: CampaignItem) => {
    if (c.isLive) {
      startTransition(async () => {
        const res = await safeAction(() => duplicateCampaign(c.id));
        showToast(res.message || "Copy saved as a draft");
        router.refresh();
      });
    } else {
      const copy: CampaignItem = {
        ...c,
        id: "draft-" + Date.now(),
        n: c.n + " (copy)",
        s: "drafts",
        sent: 0,
        sale: 0,
        sp: 0,
        ord: 0,
        rep: 0,
        seen: 0,
        fail: 0,
      };
      setItems((prev) => [copy, ...prev]);
      showToast("Copy saved as a draft");
    }
  };

  const handleViewProgress = (c: CampaignItem) => {
    setProgModal(c);
  };

  const handlePreview = (c: CampaignItem) => {
    setPvModal(c);
  };

  const filteredItems = items.filter((x) => {
    const matchesTab =
      tab === "all" ||
      x.s === tab ||
      (tab === "completed" && x.lastRunStatus === "COMPLETED");
    const matchesSearch = !search || x.n.toLowerCase().includes(search.toLowerCase());
    return matchesTab && matchesSearch;
  });

  const comparedList = items.filter((x) => selectedIds.includes(x.id));

  return (
    <PortalPage
      title="Campaigns"
      titleTa="பிரச்சாரங்கள்"
      sub="Create, schedule and improve your WhatsApp broadcasts."
      subTa="உங்கள் WhatsApp பிரச்சாரங்களை உருவாக்கி, திட்டமிட்டு, பலன்களைக் காணுங்கள்."
      actions={
        canManage ? (
          <Link className="btn primary" href="/dashboard/campaigns/new">
            <Plus aria-hidden className="ic shrink-0" /> {isTamil ? "புதிய பிரச்சாரம்" : "New campaign"}
          </Link>
        ) : undefined
      }
    >
      {/* 4-KPI Stat Strip */}
      <StaggerGroup className="grid g4 keep2" suppressHydrationWarning style={{ marginBottom: 16 }}>
        <StaggerItem index={0} className="h-full">
          <Stat
            label={isTamil ? "இம்மாதம் அனுப்பியவை" : "Sent this month"}
            value={kpi.sent.toLocaleString("en-IN")}
            sub={isTamil ? "பிரச்சாரச் செய்திகள்" : "Broadcast messages"}
            icon={<Send className="size-4 shrink-0" />}
            tone="info"
          />
        </StaggerItem>
        <StaggerItem index={1} className="h-full">
          <Stat
            label={isTamil ? "செலவான தொகை" : "Money spent"}
            value={R(kpi.spent)}
            sub={isTamil ? "Meta கட்டணங்கள்" : "Meta message charges"}
            icon={<IndianRupee className="size-4 shrink-0" />}
            tone="amber"
          />
        </StaggerItem>
        <StaggerItem index={2} className="h-full">
          <Stat
            label={isTamil ? "பிரச்சார விற்பனை" : "Sales from campaigns"}
            value={R(kpi.sales)}
            sub={isTamil ? "பணம் வந்த ஆர்டர்கள்" : "Paid orders"}
            icon={<ShoppingBag className="size-4 shrink-0" />}
            tone="brand"
          />
        </StaggerItem>
        <StaggerItem index={3} className="h-full">
          <Stat
            label={isTamil ? "ஒவ்வொரு ₹1-க்கும் வருவாய்" : "Back for every ₹1"}
            value={kpi.spent > 0 ? R(kpi.back) : "—"}
            sub={isTamil ? "விற்பனைத் தொகை" : "Sales, not profit"}
            icon={<ArrowUpRight className="size-4 shrink-0" />}
            tone="violet"
          />
        </StaggerItem>
      </StaggerGroup>

      {limitCard}

      {opportunitiesCard}

      {/* Tabs */}
      <div className="tabs" data-tabs role="tablist" aria-label={isTamil ? "பிரச்சார பார்வைகள்" : "Campaign views"} suppressHydrationWarning>
        {tabDefs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => switchTab(t.id)}>
            <T ta={t.ta}>{t.label}</T>
          </button>
        ))}
      </div>

      {tab !== "auto" ? (
        <section data-panel={tab} suppressHydrationWarning>
          {/* Toolbar */}
          <div className="toolbar" role="search" suppressHydrationWarning>
            <div className="search">
              <label htmlFor="cam-cq" className="sr-only">
                {isTamil ? "பிரச்சாரங்களைத் தேடுக" : "Search campaigns"}
              </label>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-4-4" />
              </svg>
              <input
                type="search"
                id="cam-cq"
                name="q"
                placeholder={isTamil ? "பிரச்சாரத்தின் பெயரைத் தேடுக…" : "Search campaign name"}
                aria-label={isTamil ? "பிரச்சாரத்தின் பெயரைத் தேடுக" : "Search campaign name"}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <button type="button" className="btn sm" id="cmp" style={{ marginLeft: "auto" }} onClick={handleCompareClick}>
              {isTamil ? "தேர்வு செய்தவற்றை ஒப்பிடு" : "Compare selected"}
            </button>
          </div>

          {/* Comparison drawer / card */}
          {showCompare && (
            <div className="card" id="cmpb" style={{ marginTop: 16, marginBottom: 16 }}>
              <div className="hd">
                <h2>{isTamil ? "ஒப்பீடு" : "Comparison"}</h2>
                <button type="button" className="btn sm" id="cmpx" onClick={() => setShowCompare(false)}>
                  {isTamil ? "மூடுக" : "Close"}
                </button>
              </div>
              <div className="tw">
                <table>
                  <thead>
                    <tr>
                      <th>{isTamil ? "பிரச்சாரம்" : "Campaign"}</th>
                      <th className="num">{isTamil ? "அனுப்பியது" : "Sent"}</th>
                      <th className="num">{isTamil ? "படித்தது" : "Read"}</th>
                      <th className="num">{isTamil ? "பதில்கள்" : "Replies"}</th>
                      <th className="num">{isTamil ? "ஆர்டர்கள்" : "Orders"}</th>
                      <th className="num">{isTamil ? "செலவு" : "Spent"}</th>
                      <th className="num">{isTamil ? "விற்பனை" : "Sales"}</th>
                      <th className="num">{isTamil ? "வருவாய்" : "Return"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparedList.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <b>{c.n}</b>
                        </td>
                        <td className="num">{c.sent.toLocaleString("en-IN")}</td>
                        <td className="num">{readOf(c).toLocaleString("en-IN")}</td>
                        <td className="num">{c.rep}</td>
                        <td className="num">{c.ord}</td>
                        <td className="num">{R(c.sp)}</td>
                        <td className="num">{R(c.sale)}</td>
                        <td className="num">{c.sp > 0 ? R(Math.round((c.sale / c.sp) * 100) / 100) : "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Campaign cards stack */}
          <StaggerGroup className="stack" id={`l-${tab}`}>
            {filteredItems.map((c, idx) => {
              const v = ver(c, isTamil);
              const pct = c.cnt > 0 ? Math.round((c.sent / c.cnt) * 100) : 0;
              return (
                <StaggerItem key={c.id} index={idx}>
                  <article className="card">
                  {/* Card Header */}
                  <div className="hd" style={{ marginBottom: 8 }}>
                    <div>
                      <h2 data-data style={{ fontSize: 18 }}>
                        {c.isLive ? (
                          <Link href={`/dashboard/campaigns/${c.id}`} className="max-sm:inline-flex max-sm:min-h-10 max-sm:items-center" style={{ textDecoration: "none", color: "inherit" }}>
                            {c.n}
                          </Link>
                        ) : (
                          c.n
                        )}
                      </h2>
                      <p>
                        {c.w} · {c.aud} · &ldquo;{c.tpl}&rdquo;
                      </p>
                    </div>
                    <div className="tools">
                      {c.pauseReason === "META_PAYMENT" ? (
                        <span className="pill bad">
                          {isTamil ? "நிறுத்தம்: Meta பில்லிங்" : "Paused: Meta billing"}
                        </span>
                      ) : (
                        <span className={`pill ${SL[c.s][0]}`}>{isTamil ? SL[c.s][2] : SL[c.s][1]}</span>
                      )}
                      {c.s === "scheduled" && c.lastRunStatus === "COMPLETED" && (
                        <span className="pill ok" data-testid={`last-run-completed-${c.id}`}>
                          {isTamil
                            ? `கடைசி அனுப்புதல் (${c.lastRunAt ?? ""}): முடிந்தது`
                            : `Last run ${c.lastRunAt ?? ""}: Completed`}
                        </span>
                      )}
                      {v && <span className={`pill ${v[0]}`}>{v[1]}</span>}
                    </div>
                  </div>

                  {/* Card Body */}
                  {c.s === "scheduled" && (
                    <p className="small">
                      {isTamil ? (
                        <>
                          <b>{c.cnt.toLocaleString("en-IN")}</b> நபர்களுக்கு செல்லும் ·{" "}
                          {c.billingMode === "direct" ? "Meta கட்டணம் சுமார் " : "வாலட்டிலிருந்து சுமார் "}
                          <b>{R(c.est ?? 0)}</b>
                          {c.billingMode === "direct" ? "." : " செலவாகும்."}
                        </>
                      ) : (
                        <>
                          Next send: <b>{c.cnt.toLocaleString("en-IN")}</b> people ·{" "}
                          {c.billingMode === "direct" ? "estimated Meta charge ~" : "costs about "}
                          <b>{R(c.est ?? 0)}</b>
                          {c.billingMode === "direct" ? "." : " from your wallet."}
                        </>
                      )}
                    </p>
                  )}
                  {c.s === "scheduled" && !!c.skip && (
                    <p className="small muted" data-testid="campaign-skip">
                      {isTamil
                        ? `${c.skip.toLocaleString("en-IN")} பேர் விடப்படுவார்கள்: ஏற்கனவே பெற்றவர்கள், சமீபத்தில் சலுகை பெற்றவர்கள் அல்லது Meta நிறுத்தி வைத்தவர்கள்.`
                        : `${c.skip.toLocaleString("en-IN")} more are left out: they already got it, got an offer recently, or Meta held one back.`}
                    </p>
                  )}

                  {c.s === "drafts" && (
                    <p className="small muted">
                      {isTamil ? "முடிக்கப்படவில்லை. வாடிக்கையாளர்களையும் தொடங்கும் நேரத்தையும் தேர்வு செய்யவும்." : "Not finished. Pick the customers and the time to start it."}
                    </p>
                  )}

                  {(c.s === "running" || c.s === "paused" || c.s === "completed" || (c.s === "scheduled" && (c.runsCount ?? 0) > 0)) && (
                    <>
                      {c.s === "paused" && c.pauseReason === "META_PAYMENT" && (
                        <p className="note small" style={{ marginBottom: 10, borderColor: "var(--danger-border, #fca5a5)", background: "var(--danger-bg, #fef2f2)", color: "var(--danger, #b91c1c)" }}>
                          {isTamil
                            ? `Meta பில்லிங் / பேமெண்ட் பிரச்சனையால் நிறுத்தப்பட்டது. Meta-வில் சரிசெய்த பின் "Resume" அழுத்தவும்.${c.paymentFailedCount ? ` (${c.paymentFailedCount} ஃபெயில் ஆனவையும் மீண்டும் அனுப்பப்படும்)` : ""}`
                            : `Paused for Meta WhatsApp billing or eligibility: ${c.pausedError || "error 131042"}. Fix in Meta Billing Hub, then click Resume.${c.paymentFailedCount ? ` ${c.paymentFailedCount} payment-failed recipient${c.paymentFailedCount === 1 ? "" : "s"} will be retried cleanly.` : ""}`}
                        </p>
                      )}

                      {c.s === "running" && (
                        <>
                          <div className="bar" style={{ marginBottom: 10 }}>
                            <i style={{ width: `${pct}%`, background: "var(--bar)" }} />
                          </div>
                          <p className="small muted" style={{ marginBottom: 8 }}>
                            {isTamil
                              ? `${c.sent.toLocaleString("en-IN")} / ${(c.targetAtStart ?? c.cnt).toLocaleString("en-IN")} அனுப்பப்பட்டது (${pct}%)${c.fail ? ` · ${c.fail} தோல்வி` : ""}${c.targetAtStart && c.targetAtStart !== c.cnt ? ` · தற்போதைய ஆடியன்ஸ்: ${c.cnt.toLocaleString("en-IN")}` : ""}`
                              : `${c.sent.toLocaleString("en-IN")} of ${(c.targetAtStart ?? c.cnt).toLocaleString("en-IN")} targeted sent (${pct}%)${c.fail ? ` · ${c.fail} failed` : ""}${c.targetAtStart && c.targetAtStart !== c.cnt ? ` · current audience estimate: ${c.cnt.toLocaleString("en-IN")}` : ""}`}
                          </p>
                        </>
                      )}

                      <div className="grid g4 keep2">
                        <div className="stat">
                          <div className="l">{isTamil ? "அனுப்பியது" : "Sent"}</div>
                          <div className="v" style={{ fontSize: 20 }}>
                            {c.sent.toLocaleString("en-IN")}
                          </div>
                          {!!c.fail && <div className="d muted">{isTamil ? `${c.fail} தோல்வி` : `${c.fail} failed`}</div>}
                        </div>
                        <div className="stat">
                          <div className="l">{isTamil ? "படித்தது" : "Read"}</div>
                          <div className="v" style={{ fontSize: 20 }}>
                            {readOf(c).toLocaleString("en-IN")}
                          </div>
                          <div className="d muted">{isTamil ? `100-ல் ${c.seen}` : `${c.seen} of 100`}</div>
                        </div>
                        <div className="stat">
                          <div className="l">{isTamil ? "பதில்கள்" : "Replies"}</div>
                          <div className="v" style={{ fontSize: 20 }}>
                            {c.rep}
                          </div>
                        </div>
                        <div className="stat">
                          <div className="l">{isTamil ? "ஆர்டர்கள்" : "Paid orders"}</div>
                          <div className="v" style={{ fontSize: 20 }}>
                            {c.ord}
                          </div>
                        </div>
                      </div>

                      {c.s === "completed" || (c.s === "scheduled" && (c.runsCount ?? 0) > 0) ? (
                        <p className="note small" style={{ marginTop: 12 }}>
                          {sum(c, isTamil)}
                        </p>
                      ) : (
                        <p className="small" style={{ marginTop: 10 }}>
                          {isTamil ? "செலவு " : "Spent "}<b>{R(c.sp)}</b> · {isTamil ? "விற்பனை " : "Sales "}<b>{R(c.sale)}</b>
                        </p>
                      )}
                    </>
                  )}

                  {/* Card Actions Footer */}
                  <div className="tools" style={{ marginTop: 12 }}>
                    {c.s === "scheduled" && (
                      <>
                        {c.isLive ? (
                          <Link className="btn primary" href={`/dashboard/campaigns/${c.id}`}>
                            {isTamil
                              ? (c.runsCount ?? 0) > 0 ? "முடிவு & நேரத்தைக் காண்க" : "நேரத்தைக் காண்க"
                              : (c.runsCount ?? 0) > 0 ? "View results & schedule" : "View schedule"}
                          </Link>
                        ) : (
                          <button type="button" className="btn primary" onClick={() => handleViewProgress(c)}>
                            {isTamil ? "நேரத்தைக் காண்க" : "View schedule"}
                          </button>
                        )}
                        {c.isLive ? (
                          <Link className="btn sm" href={`/dashboard/campaigns/${c.id}`}>
                            {isTamil ? "நேரத்தை மாற்றுக" : "Edit time"}
                          </Link>
                        ) : (
                          <button type="button" className="btn sm" onClick={() => showToast(isTamil ? "நேரலை செயலியில் மாற்றலாம்" : "Edit opens in the live app")}>
                            {isTamil ? "நேரத்தை மாற்றுக" : "Edit time"}
                          </button>
                        )}
                        <button type="button" className="btn sm" onClick={() => handlePause(c)}>
                          {isTamil ? "நிறுத்துக" : "Pause"}
                        </button>
                        <button type="button" className="btn sm" onClick={() => handlePreview(c)}>
                          {isTamil ? "முன்னோட்டம்" : "Preview"}
                        </button>
                      </>
                    )}

                    {c.s === "running" && (
                      <>
                        <button type="button" className="btn primary" onClick={() => handleViewProgress(c)}>
                          {isTamil ? "நிலையைக் காண்க" : "View progress"}
                        </button>
                        <button type="button" className="btn sm" onClick={() => handlePause(c)}>
                          {isTamil ? "நிறுத்துக" : "Pause"}
                        </button>
                        <Link className="btn sm" href="/dashboard/messages?status=FAILED">
                          {isTamil ? "தோல்வியடைந்த செய்திகள்" : "View failed messages"}
                        </Link>
                      </>
                    )}

                    {c.s === "paused" && (
                      <>
                        <button type="button" className="btn primary" onClick={() => handleResume(c)} data-testid={`resume-campaign-${c.id}`}>
                          {isTamil ? (c.pauseReason === "META_PAYMENT" ? "சரிபார்த்த பின் Resume செய்" : "தொடங்குக") : (c.pauseReason === "META_PAYMENT" ? "Resume & retry" : "Resume")}
                        </button>
                        {c.billingUrl && (
                          <a className="btn sm" href={c.billingUrl} target="_blank" rel="noopener noreferrer">
                            {isTamil ? "Meta Billing" : "Open Meta Billing"}
                          </a>
                        )}
                        {c.isLive ? (
                          <Link className="btn sm" href={`/dashboard/campaigns/${c.id}`}>
                            {isTamil ? "மாற்றுக" : "Edit"}
                          </Link>
                        ) : (
                          <button type="button" className="btn sm" onClick={() => showToast(isTamil ? "நேரலை செயலியில் மாற்றலாம்" : "Edit opens in the live app")}>
                            {isTamil ? "மாற்றுக" : "Edit"}
                          </button>
                        )}
                        <button type="button" className="btn sm" onClick={() => handleDuplicate(c)}>
                          {isTamil ? "நகலெடு" : "Duplicate"}
                        </button>
                        <button type="button" className="btn sm danger" onClick={() => handleDelete(c)}>
                          {isTamil ? "நீக்குக" : "Delete"}
                        </button>
                      </>
                    )}

                    {c.s === "completed" && (
                      <>
                        <button type="button" className="btn primary" onClick={() => handleViewProgress(c)}>
                          {isTamil ? "முடிவைக் காண்க" : "View result"}
                        </button>
                        {c.isLive && (c.paymentFailedCount ?? 0) > 0 && (
                          <button type="button" className="btn sm" onClick={() => handleResume(c)} data-testid={`retry-meta-pay-${c.id}`}>
                            {isTamil
                              ? `${c.paymentFailedCount} ஃபெயில் ஆனவற்றை மீண்டும் அனுப்பு`
                              : `Retry ${c.paymentFailedCount} billing-failed`}
                          </button>
                        )}
                        <button type="button" className="btn sm" onClick={() => handleDuplicate(c)}>
                          {isTamil ? "நகலெடு" : "Duplicate"}
                        </button>
                        <Link className="btn sm" href="/dashboard/campaigns/new">
                          {isTamil ? "தொடர் செய்தி அனுப்பு" : "Send follow-up"}
                        </Link>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            if (!selectedIds.includes(c.id)) {
                              setSelectedIds((prev) => [...prev, c.id]);
                            }
                            showToast(isTamil ? "இரண்டு பிரச்சாரங்களை ஒப்பிடுவதற்குத் தேர்வு செய்யவும்" : "Tick “Compare” on two campaigns, then press Compare selected");
                          }}
                        >
                          {isTamil ? "ஒப்பிடு" : "Compare"}
                        </button>
                      </>
                    )}

                    {c.s === "drafts" && (
                      <>
                        {c.isLive ? (
                          <Link className="btn primary" href={`/dashboard/campaigns/${c.id}`}>
                            {isTamil ? "அமைப்பைத் தொடரவும்" : "Continue setup"}
                          </Link>
                        ) : (
                          <Link className="btn primary" href="/dashboard/campaigns/new">
                            {isTamil ? "அமைப்பைத் தொடரவும்" : "Continue setup"}
                          </Link>
                        )}
                        <button type="button" className="btn sm" onClick={() => handlePreview(c)}>
                          {isTamil ? "முன்னோட்டம்" : "Preview"}
                        </button>
                        <button type="button" className="btn sm" onClick={() => handleDuplicate(c)}>
                          {isTamil ? "நகலெடு" : "Duplicate"}
                        </button>
                        <button type="button" className="btn sm danger" onClick={() => handleDelete(c)}>
                          {isTamil ? "நீக்குக" : "Delete"}
                        </button>
                      </>
                    )}

                    {c.s !== "drafts" && (
                      <label
                        htmlFor={`cmp-${c.id}`}
                        className="small muted"
                        style={{ display: "flex", gap: 6, alignItems: "center", marginLeft: "auto", cursor: "pointer" }}
                      >
                        <input
                          type="checkbox"
                          id={`cmp-${c.id}`}
                          name={`compare-${c.id}`}
                          className="cc"
                          aria-label={isTamil ? `${c.n} ஒப்பிடு` : `Compare ${c.n}`}
                          checked={selectedIds.includes(c.id)}
                          onChange={() => toggleSelect(c.id)}
                        />
                        {isTamil ? "ஒப்பிடு" : "Compare"}
                      </label>
                    )}
                  </div>
                </article>
              </StaggerItem>
            );
          })}

            {filteredItems.length === 0 && (
              <section className="card" style={{ padding: "36px 20px", textAlign: "center" }}>
                <h2 style={{ fontSize: 18, marginBottom: 8 }}>
                  {items.length
                    ? isTamil
                      ? "இந்த பிரிவில் பிரச்சாரங்கள் இல்லை"
                      : "No campaigns in this view"
                    : isTamil
                    ? "இன்னும் பிரச்சாரங்கள் உருவாக்கப்படவில்லை"
                    : "No campaigns yet"}
                </h2>
                <p className="muted" style={{ maxWidth: 440, margin: "0 auto 16px" }}>
                  {items.length
                    ? isTamil
                      ? "வேறு பிரிவைத் தேர்வு செய்யவும் அல்லது தேடலை அழிக்கவும்."
                      : "Try switching to another tab or clearing your search."
                    : canManage
                    ? isTamil
                      ? "சலுகைகள், புதிய வரவுகள் அல்லது தள்ளுபடிகளை அறிவிக்க உங்கள் முதல் WhatsApp பிரச்சாரத்தை உருவாக்கவும்."
                      : "Create your first WhatsApp broadcast to announce offers, new arrivals, or discounts."
                    : isTamil
                    ? "உங்கள் கடைக்கு அமைக்கப்பட்ட பிரச்சாரங்கள் இங்கு தோன்றும்."
                    : "Broadcast campaigns set up for your store will appear here."}
                </p>
                {canManage && !items.length && (
                  <Link className="btn primary" href="/dashboard/campaigns/new" style={{ display: "inline-flex", margin: "0 auto" }}>
                    <Plus aria-hidden className="ic shrink-0" /> {isTamil ? "புதிய பிரச்சாரம்" : "New campaign"}
                  </Link>
                )}
              </section>
            )}
          </StaggerGroup>
        </section>
      ) : (
        /* Automations Tab */
        <section data-panel="auto" suppressHydrationWarning>
          <p className="muted" style={{ marginBottom: 14 }}>
            {isTamil
              ? "இவற்றை ஒருமுறை அமைத்தால் போதும். பிரச்சாரங்கள் இல்லாமலேயே தானாக இயங்கும்."
              : "Set these once. They run on their own, with no campaign to start."}
          </p>
          {/* The automations list (automations.tsx), every switch saved for real. */}
          {children}
        </section>
      )}

      {/* Progress / Result Modal */}
      {progModal && (
        <dialog
          id="prog"
          open
          role="dialog"
          aria-modal="true"
          aria-labelledby="prog-title"
          style={{ display: "block", position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)", zIndex: 100 }}
        >
          <div className="dlg">
            <h2 id="prog-title" data-data>{progModal.n}</h2>
            <div className="list">
              <div className="row">
                <div className="grow muted">{isTamil ? "அனுப்பியது" : "Sent"}</div>
                <b>
                  {progModal.sent.toLocaleString("en-IN")} {isTamil ? "மொத்தம்" : "of"} {progModal.cnt.toLocaleString("en-IN")}
                </b>
              </div>
              <div className="row">
                <div className="grow muted">{isTamil ? "படித்தது" : "Read"}</div>
                <b>{readOf(progModal).toLocaleString("en-IN")}</b>
              </div>
              <div className="row">
                <div className="grow muted">{isTamil ? "பதில்கள்" : "Replies"}</div>
                <b>{progModal.rep}</b>
              </div>
              <div className="row">
                <div className="grow muted">{isTamil ? "பணம் வந்த ஆர்டர்கள்" : "Paid orders"}</div>
                <b>{progModal.ord}</b>
              </div>
              <div className="row">
                <div className="grow muted">{isTamil ? "தோல்வியடைந்தது" : "Failed"}</div>
                <b>{progModal.fail || 0}</b>
              </div>
              <div className="row" style={{ borderTop: "2px solid var(--line)" }}>
                <div className="grow t">{isTamil ? "விற்பனை" : "Sales"}</div>
                <b>{R(progModal.sale)}</b>
              </div>
            </div>
            {progModal.sp > 0 && <p className="note small" style={{ marginTop: 12 }}>{sum(progModal, isTamil)}</p>}
            <div className="acts">
              <button type="button" className="btn" onClick={() => setProgModal(null)}>
                {isTamil ? "மூடுக" : "Close"}
              </button>
            </div>
          </div>
        </dialog>
      )}

      {/* Preview Modal */}
      {pvModal && (
        <dialog
          id="pv"
          open
          role="dialog"
          aria-modal="true"
          aria-labelledby="pv-title"
          style={{ display: "block", position: "fixed", top: "50%", left: "50%", transform: "translate(-50%, -50%)", zIndex: 100 }}
        >
          <div className="dlg">
            <h2 id="pv-title" data-data>{isTamil ? "முன்னோட்டம்: " : "Preview: "}{pvModal.n}</h2>
            <div className="phone">
              <div className="bubble">{pvModal.body || `${pvModal.n}! Special offer for your next order today.`}</div>
              {pvModal.buttons && pvModal.buttons.length > 0 && (
                <div className="qr">
                  {pvModal.buttons.map((b) => (
                    <span key={b}>{b}</span>
                  ))}
                </div>
              )}
            </div>
            <div className="acts">
              <button type="button" className="btn" onClick={() => setPvModal(null)}>
                {isTamil ? "மூடுக" : "Close"}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  showToast(isTamil ? "உங்கள் எண்ணிற்கு சோதனைச் செய்தி அனுப்பப்பட்டது" : "Test message sent to your own number");
                  setPvModal(null);
                }}
              >
                {isTamil ? "எனக்கு சோதனைச் செய்தி அனுப்பு" : "Send me a test"}
              </button>
            </div>
          </div>
        </dialog>
      )}

      {/* Backdrop for open dialogs */}
      {(progModal || pvModal) && (
        <div
          onClick={() => {
            setProgModal(null);
            setPvModal(null);
          }}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(16,40,59,.55)",
            zIndex: 90,
          }}
        />
      )}

      {/* Floating Toast Notification */}
      <div className={`toast ${toastMsg ? "on" : ""}`}>{toastMsg}</div>
    </PortalPage>
  );
}
