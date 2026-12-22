"use client";

import { AlertCircle, Calendar as CalendarIcon, CalendarDays, CalendarRange, CheckCircle2, Clock, Gauge, Info, Repeat, ShieldAlert, Users, X } from "@/components/icons";
import { Calendar3D, Gauge3D, Send3D } from "@/components/icons-3d";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useTransition } from "react";
import { CalendarPicker, getTodayStr } from "@/components/calendar-picker";
import { MobileActionBar } from "@/components/mobile-action-bar";
import { MultiPicker } from "@/components/multi-picker";
import { Picker } from "@/components/picker";
import { Sheet } from "@/components/sheet";
import { safeAction, toast, toastResult } from "@/components/toast";
import { Button, Callout, Card, CardHeader, CheckRow, Field, Segmented } from "@/components/ui";
import { cn } from "@/lib/cn";
import { templateLabel } from "@/lib/plain-error";
import { useTr } from "@/lib/i18n/context";
import { dayName, DAYS, describeScheduleSummary, effectiveInterval, estimateDuration, formatMinutes, SCHEDULER_TICK_MINUTES, TIME_PRESETS, WEEKLY_PAIRS } from "@/lib/schedule";
import { AUDIENCE_PREFIX, decodeTags, describeTags, encodeTags, TAGS_PREFIX, type TagPick } from "@/lib/audience-tags";
import {
  countCampaignAudience,
  countCampaignAudienceDetailed,
  findEquivalentTemplateAction,
  getDirectCampaignImpactAction,
  getRankedSendersAction,
  saveCampaign,
  searchCampaignCustomers,
  type AudienceDetailedPartition,
  type CampaignInput,
} from "../actions/campaigns";
import { cloneTemplateToWaba } from "../actions/templates";
import { SegmentPicker, type Capacity, type SegmentSummaryProps } from "./segment-picker";
import { PreviousCampaignCard, type ActiveRecoveryPlan } from "./previous-campaign-card";
import {
  RISK_MODAL_COPY,
  type DirectCampaignImpactPreview,
  type PreviousCampaignStrategy,
  type SenderAffinityCandidate,
} from "@/lib/previous-campaign-planner-shared";
import { RISK_POLICY_VERSION } from "@/lib/marketing-frequency-shared";

type SendTo = "all" | "tags" | "saved";
type ScheduleMode = "DATE" | "WEEKLY_1" | "WEEKLY_2" | "WEEKDAYS" | "DAILY" | "CUSTOM";

function getInitialScheduleMode(input: CampaignInput): ScheduleMode {
  if (input.scheduleType === "ONCE") return "DATE";
  const days = input.daysOfWeek ?? [];
  if (days.length === 7) return "DAILY";
  if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return "WEEKDAYS";
  if (days.length === 2) return "WEEKLY_2";
  if (days.length === 1) return "WEEKLY_1";
  return "CUSTOM";
}

const PRESETS = [
  { label: "Gentle", batch: 50, interval: 15 },
  { label: "Balanced", batch: 100, interval: 10 },
  { label: "Fast", batch: 250, interval: 5 },
];

function formatUnlockIST(isoString: string | null | undefined, isTa: boolean): string {
  if (!isoString) return isTa ? "தகவல் இல்லை" : "None";
  try {
    const d = new Date(isoString);
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(d);
  } catch {
    return isoString;
  }
}

export function CampaignForm({
  id,
  initial,
  templates,
  audience,
  numbers,
  segments,
  people = [],
  initialRecovery,
}: {
  id: string | null;
  initial: CampaignInput;
  /** Names of the people already added or left out by hand. */
  people?: { id: string; name: string; phone: string }[];
  templates: { id: string; name: string; category: string; status: string; businessAccountId: string | null }[];
  audience: { all: number; tags: { tag: string; label: string; hint?: string; n: number }[] };
  numbers: { id: string; label: string; businessAccountId: string; isDefault: boolean; dailyLimit: number | null; quality: string | null; capacity?: Capacity }[];
  /** Live engagement groups and who is left out (lib/engagement-segments.ts). */
  segments: SegmentSummaryProps;
  initialRecovery?: { fromCampaignId: string; strategy: PreviousCampaignStrategy };
}) {
  const { tr, isTa } = useTr();
  const [c, setC] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  const set = (patch: Partial<CampaignInput>) => setC((s) => ({ ...s, ...patch }));

  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>(() => getInitialScheduleMode(initial));

  const todayStr = useMemo(() => getTodayStr(), []);

  function chooseScheduleMode(next: ScheduleMode) {
    setScheduleMode(next);
    if (next === "DATE") {
      set({ scheduleType: "ONCE", runDate: c.runDate || todayStr });
    } else if (next === "WEEKLY_1") {
      const day = c.daysOfWeek.length === 1 ? c.daysOfWeek[0] : 1;
      set({ scheduleType: "WEEKLY", daysOfWeek: [day] });
    } else if (next === "WEEKLY_2") {
      const days = c.daysOfWeek.length === 2 ? c.daysOfWeek : [2, 5];
      set({ scheduleType: "WEEKLY", daysOfWeek: days });
    } else if (next === "WEEKDAYS") {
      set({ scheduleType: "WEEKLY", daysOfWeek: [1, 2, 3, 4, 5] });
    } else if (next === "DAILY") {
      set({ scheduleType: "WEEKLY", daysOfWeek: [0, 1, 2, 3, 4, 5, 6] });
    } else if (next === "CUSTOM") {
      set({ scheduleType: "WEEKLY", daysOfWeek: c.daysOfWeek.length ? c.daysOfWeek : [1, 3, 5] });
    }
  }

  const isPastTimeToday = useMemo(() => {
    if (c.scheduleType !== "ONCE" || c.runDate !== todayStr) return false;
    try {
      const nowTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date());
      return c.sendTime <= nowTime;
    } catch {
      return false;
    }
  }, [c.scheduleType, c.runDate, c.sendTime, todayStr]);

  // "Send to": everyone, one or more tags (any or all of them), or a saved audience.
  const savedOptions = audience.tags.filter((t) => t.tag.startsWith(AUDIENCE_PREFIX));
  const tagOptions = audience.tags.filter((t) => !t.tag.startsWith(AUDIENCE_PREFIX));
  const [sendTo, setSendTo] = useState<SendTo>(!initial.audienceTag ? "all" : initial.audienceTag.startsWith(AUDIENCE_PREFIX) ? "saved" : "tags");
  const [pick, setPick] = useState<TagPick>(decodeTags(initial.audienceTag) ?? { match: "any", tags: [] });
  // No tags picked yet stays a (rejected) tag list, never quietly "everyone".
  const tagValue = (p: TagPick) => encodeTags(p) || `${TAGS_PREFIX}${JSON.stringify({ match: p.match, tags: [] })}`;
  const chooseSendTo = (v: SendTo) => {
    setSendTo(v);
    set({
      audienceTag: v === "all" ? "" : v === "tags" ? tagValue(pick) : (savedOptions.find((o) => o.tag === c.audienceTag)?.tag ?? savedOptions[0]?.tag ?? ""),
      segments: [],
    });
  };
  const choosePick = (next: TagPick) => {
    setPick(next);
    set({ audienceTag: tagValue(next), segments: [] });
  };

  // Several tags can overlap, and people can be added or left out by hand, so the reach is counted on the server
  // (with how many don't open offers, and the test numbers still in it).
  const multi = sendTo === "tags" && pick.tags.length > 1;
  const handPicked = c.includeIds.length > 0 || c.excludeIds.length > 0;
  // Meta only sends a template from numbers in the account that approved it.
  // Compute effective sender before audience counting so changing Default Number invalidates cached counts too.
  const sender = numbers.find((n) => n.id === c.senderId) ?? numbers[0];
  const effectiveSenderId = sender?.id ?? "";
  // Groups only once the business has campaign history; before that a first send goes to everyone eligible.
  const picked = segments.history ? (c.segments ?? []) : [];
  const serverSize = multi || handPicked || picked.length > 0;
  const peopleKey = JSON.stringify([c.audienceTag, c.includeIds, c.excludeIds, picked, c.templateId, c.senderId, effectiveSenderId]);
  const [counted, setCounted] = useState<{ key: string; n: number; unread: number; testIds: string[] } | null>(null);
  const [partition, setPartition] = useState<AudienceDetailedPartition | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"eligible" | "gap" | "meta" | "excluded">("eligible");
  const [cohortStrategy, setCohortStrategy] = useState<"ALL_ELIGIBLE" | "SPLIT_CHILD_DRAFT" | "DEFER_ALL">("ALL_ELIGIBLE");
  const [recoveryPlan, setRecoveryPlan] = useState<ActiveRecoveryPlan | null>(null);
  const [recoveryModalNonce, setRecoveryModalNonce] = useState(0);

  // Gap 1: Recommended Number Advisor inside "Send from" picker
  const [rankedSenders, setRankedSenders] = useState<SenderAffinityCandidate[]>([]);
  const [cloningTemplate, setCloningTemplate] = useState(false);

  // Persona B: Direct Campaign Impact Preview & Level 3 Receipt Modal (when recoveryPlan is not active)
  const [directImpact, setDirectImpact] = useState<DirectCampaignImpactPreview | null>(null);
  const [directModalOpen, setDirectModalOpen] = useState(false);
  const [directChecked, setDirectChecked] = useState(false);
  const [acceptedDirectImpactHash, setAcceptedDirectImpactHash] = useState<string | null>(null);

  useEffect(() => {
    if (numbers.length <= 1) return;
    let active = true;
    const t = setTimeout(async () => {
      const rows = await getRankedSendersAction(id, c.templateId || null).catch(() => []);
      if (active) setRankedSenders(rows);
    }, 150);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [id, c.templateId, numbers.length]);

  const scheduleKey = `${c.scheduleType}:${c.runDate}:${c.sendTime}:${[...c.daysOfWeek].sort().join(",")}`;

  const applyUnlockSchedule = (isoUtc: string) => {
    try {
      const d = new Date(isoUtc);
      const runDate = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d);
      const timeParts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(d);
      const hh = timeParts.find((p) => p.type === "hour")?.value ?? "10";
      const mm = timeParts.find((p) => p.type === "minute")?.value ?? "00";
      const sendTime = `${hh === "24" ? "00" : hh}:${mm}`;
      setScheduleMode("DATE");
      set({ scheduleType: "ONCE", runDate, sendTime, daysOfWeek: [] });
      toast(
        true,
        isTa
          ? `அன்லாக் நேரத்திற்கு (${formatUnlockIST(isoUtc, true)}) திட்டமிடப்பட்டது.`
          : `Scheduled for unlock window (${formatUnlockIST(isoUtc, false)} IST).`,
      );
    } catch {
      // Ignore invalid date
    }
  };

  const handleSelectSender = async (nextId: string) => {
    const next = numbers.find((n) => n.id === nextId) ?? numbers[0];
    const prevTemplateId = c.templateId;
    const keep = templates.find(
      (t) => t.id === prevTemplateId && (!t.businessAccountId || t.businessAccountId === next.businessAccountId),
    );
    // Immediately clear stale counts & recovery previews when switching sender!
    setPartition(null);
    setRecoveryPlan(null);
    setDirectImpact(null);
    setAcceptedDirectImpactHash(null);
    set({ senderId: nextId, templateId: keep ? prevTemplateId : "" });

    // Gap 5: If template belonged to another WABA, auto-match strict approved equivalent on target WABA!
    if (!keep && prevTemplateId && next?.businessAccountId) {
      const parity = await findEquivalentTemplateAction(id, prevTemplateId, next.businessAccountId).catch(() => null);
      if (parity?.matchId && parity.matchStatus === "EXACT_APPROVED") {
        set({ senderId: nextId, templateId: parity.matchId });
        toast(
          true,
          isTa
            ? `இந்த எண்ணின் WABA-வில் பொருந்தும் அனுமதிக்கப்பட்ட டெம்ப்ளேட் "${templateLabel(parity.matchName ?? "")}" தானாகத் தேர்ந்தெடுக்கப்பட்டது.`
            : `Auto-selected exact approved equivalent "${templateLabel(parity.matchName ?? "")}" on ${next.label}.`,
        );
      }
    }
  };

  const handleCloneTemplateToCurrentWaba = async (sourceTplId: string) => {
    if (!sender?.businessAccountId || cloningTemplate) return;
    setCloningTemplate(true);
    try {
      const res = await safeAction(() => cloneTemplateToWaba(sourceTplId, sender.businessAccountId, true));
      toastResult(res);
      if (res.ok) {
        router.refresh();
      }
    } finally {
      setCloningTemplate(false);
    }
  };

  // When user picked "Tags" tab but hasn't chosen any tag yet (and hasn't hand-added anyone),
  // NEVER query or display "Everyone" counts!
  const waitingForTag = sendTo === "tags" && pick.tags.length === 0 && c.includeIds.length === 0;

  useEffect(() => {
    if (waitingForTag) {
      setCounted({ key: peopleKey, n: 0, unread: 0, testIds: [] });
      setPartition(null);
      setRecoveryPlan(null);
      return;
    }
    const t = setTimeout(async () => {
      const [rSimple, rDetailed] = await Promise.all([
        countCampaignAudience(id, c.audienceTag, { includeIds: c.includeIds, excludeIds: c.excludeIds, segments: picked, templateId: c.templateId }).catch(() => ({ ok: false, n: 0, unread: 0, testIds: [] })),
        countCampaignAudienceDetailed(id, c.audienceTag, { includeIds: c.includeIds, excludeIds: c.excludeIds, segments: picked, templateId: c.templateId, senderId: c.senderId || null }).catch(() => null),
      ]);
      setCounted({ key: peopleKey, n: rSimple.ok ? rSimple.n : -1, unread: rSimple.unread ?? 0, testIds: rSimple.testIds ?? [] }); // -1: couldn't count
      if (rDetailed && rDetailed.ok) {
        setPartition(rDetailed);
      }
    }, 300);
    return () => clearTimeout(t);
    // peopleKey stands for audienceTag, includeIds, excludeIds, picked groups, templateId, senderId and effectiveSenderId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peopleKey, id, waitingForTag]);
  const counting = serverSize && counted?.key !== peopleKey;
  const fresh = counted?.key === peopleKey ? counted : null;

  const rawSize = serverSize
    ? Math.max(0, counted?.n ?? 0)
    : sendTo === "all" || !c.audienceTag
      ? audience.all
      : sendTo === "tags" && !pick.tags.length
        ? 0
        : (audience.tags.find((t) => t.tag === (sendTo === "tags" ? pick.tags[0] : c.audienceTag))?.n ?? 0);
  const tagLabel = (tag: string) => tagOptions.find((t) => t.tag === tag)?.label ?? tag;

  // People added or left out by hand: names come from the page, then from searches.
  const [names, setNames] = useState(() => new Map(people.map((p) => [p.id, p])));
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ id: string; name: string; phone: string; tags: string[] }[]>([]);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) return;
    const t = setTimeout(async () => {
      const rows = await searchCampaignCustomers(id, text).catch(() => []);
      setFound(rows);
      setNames((m) => new Map([...m, ...rows.map((r) => [r.id, r] as const)]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, id]);
  const shown = q.trim().length >= 2 ? found : [];
  const addPerson = (pid: string) => set({ includeIds: [...new Set([...c.includeIds, pid])], excludeIds: c.excludeIds.filter((x) => x !== pid) });
  const leaveOut = (ids: string[]) => set({ excludeIds: [...new Set([...c.excludeIds, ...ids])], includeIds: c.includeIds.filter((x) => !ids.includes(x)) });
  const nameOf = (pid: string) => names.get(pid)?.name ?? (isTa ? "வாடிக்கையாளர்" : "Customer");

  const usable = sender ? templates.filter((t) => !t.businessAccountId || t.businessAccountId === sender.businessAccountId) : templates;
  const chosen = usable.find((t) => t.id === c.templateId);
  const isMarketing = chosen?.category === "MARKETING";
  const isSenderRed = sender?.quality === "RED";
  const isSenderWarning = Boolean(
    sender && ["YELLOW", "UNKNOWN", "NA", "FLAGGED", "RESTRICTED", "BANNED", "DISABLED", "RATE_LIMITED"].includes((sender.quality ?? "").toUpperCase())
  );
  const isBlockedByQuality = isSenderRed && isMarketing;
  const hasApprovedMarketingForSender = usable.some((t) => t.category === "MARKETING" && t.status === "APPROVED");
  const otherWabaMarketingTemplate = useMemo(
    () =>
      sender
        ? templates.find(
            (t) =>
              t.category === "MARKETING" &&
              t.status === "APPROVED" &&
              t.businessAccountId &&
              t.businessAccountId !== sender.businessAccountId,
          ) ?? null
        : null,
    [sender, templates],
  );
  const recommendedSender = useMemo(
    () => rankedSenders.find((s) => s.isHealthyForMarketing) ?? rankedSenders[0] ?? null,
    [rankedSenders],
  );

  // Persona B live cross-campaign impact + 14d same-offer repeat + 1/24h–3/7d unlock waves
  const directImpactKey = JSON.stringify([
    id,
    c.senderId,
    c.templateId,
    c.audienceTag,
    c.includeIds,
    c.excludeIds,
    picked,
    scheduleKey,
    Boolean(recoveryPlan),
    isMarketing,
  ]);
  useEffect(() => {
    if (!isMarketing || recoveryPlan || waitingForTag || c.audienceTag === "cohort:frozen") {
      setDirectImpact(null);
      return;
    }
    let active = true;
    const t = setTimeout(async () => {
      const res = await getDirectCampaignImpactAction(id, {
        currentSenderId: c.senderId || null,
        currentAudienceTag: c.audienceTag || null,
        includeIds: c.includeIds,
        excludeIds: c.excludeIds,
        segments: picked,
        templateId: c.templateId || null,
        scheduleKey,
      }).catch(() => null);
      if (active) setDirectImpact(res);
    }, 350);
    return () => {
      active = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directImpactKey]);

  // Real send reach: respects active previous-campaign recovery plan or canonical disjoint decision counts
  const gapHours = partition?.marketingGap.gapHours ?? 72;
  const canonical = isMarketing ? partition?.canonicalSummary : undefined;
  const canonicalEligibleNow = canonical ? canonical.eligibleToSendNow : (partition?.eligibleNow ?? 0);
  const canonicalDeferredFreq = canonical ? canonical.deferredByFrequency : 0;
  const canonicalDeferredCooldown = canonical ? canonical.deferredByCooldown : (partition?.marketingGap.count ?? 0);
  const canonicalMeta = canonical ? canonical.metaProtected : (partition?.metaHoldback.count ?? 0);
  const canonicalExcluded = canonical ? canonical.permanentlyExcluded + canonical.unreadSuppressed : (partition?.excluded.total ?? 0);
  const canonicalTotal = canonical ? canonical.audienceMatches : (partition?.total ?? 0);

  const size =
    waitingForTag
      ? 0
      : recoveryPlan && isMarketing
      ? recoveryPlan.preview.counts.sendableNow
      : partition && isMarketing
        ? cohortStrategy === "DEFER_ALL"
          ? canonicalEligibleNow + canonicalDeferredFreq + canonicalDeferredCooldown
          : canonicalEligibleNow
        : rawSize;
  // While the server is counting (or couldn't), the summary shows that instead of 0.
  const sizeKnown = !serverSize || (!counting && (counted?.n ?? -1) >= 0);

  const batches = c.batchSize > 0 ? Math.ceil(size / c.batchSize) : 0;
  const mins = estimateDuration(size, c.batchSize, c.intervalMinutes);
  const [h, m] = c.sendTime.split(":").map(Number);
  const totalEndMins = (h || 0) * 60 + (m || 0) + mins;
  const endNextDay = totalEndMins >= 1440;
  const endClockMins = ((totalEndMins % 1440) + 1440) % 1440;
  const endHour24 = Math.floor(endClockMins / 60);
  const endMin = endClockMins % 60;
  const endHour12 = endHour24 % 12 === 0 ? 12 : endHour24 % 12;
  const endLabel = `${endHour12}:${String(endMin).padStart(2, "0")} ${endHour24 < 12 ? "am" : "pm"}`;
  const perWeek = c.scheduleType === "WEEKLY" ? c.daysOfWeek.length : 0;
  // Meta's 24-hour limit can stretch a big send over several days.
  const days = sender?.dailyLimit ? Math.ceil(size / sender.dailyLimit) : 1;

  function save() {
    if (pending) return;
    if (isBlockedByQuality) {
      toast(false, isTa ? "எண் தரம் RED என்பதால் மார்க்கெட்டிங் பிரச்சாரத்தை சேமிக்க முடியாது." : "Cannot save active marketing campaign while sender quality is RED.");
      return;
    }
    if (sendTo === "tags" && !pick.tags.length && !recoveryPlan) {
      toast(false, isTa ? "குறைந்தது ஒரு குறிச்சொல்லைத் தேர்ந்தெடுக்கவும்" : "Pick at least one tag.");
      return;
    }
    if (recoveryPlan?.preview.requiresRiskAck && !recoveryPlan.riskAck?.accepted) {
      setRecoveryModalNonce((n) => n + 1);
      return;
    }
    if (
      !recoveryPlan &&
      isMarketing &&
      directImpact?.requiresReceiptAck &&
      acceptedDirectImpactHash !== directImpact.impactHash
    ) {
      setDirectChecked(false);
      setDirectModalOpen(true);
      return;
    }
    start(async () => {
      const payload: CampaignInput = {
        ...c,
        cohortStrategy,
        childCohortRunAt: partition?.marketingGap.latestUnlockAt ?? undefined,
        ...(recoveryPlan
          ? {
              previousCampaignPlan: {
                sourceCampaignId: recoveryPlan.sourceCampaignId,
                strategy: recoveryPlan.strategy,
                splitSecondRunAt: recoveryPlan.splitSecondRunAt,
                riskAck: recoveryPlan.riskAck,
              },
            }
          : directImpact?.requiresReceiptAck && acceptedDirectImpactHash === directImpact.impactHash
            ? {
                directImpactAck: {
                  accepted: true,
                  impactHash: directImpact.impactHash,
                  riskPolicyVersion: RISK_POLICY_VERSION,
                },
              }
            : {}),
      };
      const r = await safeAction(() => saveCampaign(id, payload));
      toastResult(r);
      if (r.ok) {
        router.push(`/dashboard/campaigns/${r.id}`);
        router.refresh();
      }
    });
  }

  return (
    <div className="min-w-0 grid items-start gap-4 sm:gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-4 sm:space-y-6">
        <Card className="card-3d">
          <CardHeader tone="brand" icon={<Send3D />} title="Message" />
          <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 sm:p-5">
            {!isBlockedByQuality && isSenderWarning && sender && (
              <Callout tone="warning" className="sm:col-span-2">
                <b>
                  {isTa
                    ? `${sender.label} — எண் தரம்: ${(sender.quality ?? "UNKNOWN").toUpperCase()}`
                    : `${sender.label} — Number health: ${(sender.quality ?? "UNKNOWN").toUpperCase()}`}
                </b>
                <p className="mt-1 text-xs">
                  {isTa
                    ? "Meta மார்க்கெட்டிங் அனுப்புவதற்கு முன் எண் தரம் GREEN எனச் சரிபார்க்கப்படும். முதலில் Settings → WhatsApp பக்கத்தில் இந்த எண்ணின் நிலையை sync செய்யவும்."
                    : "Marketing campaigns require a verified GREEN quality rating from Meta. Sync this number's status in Settings → WhatsApp before launching."}
                </p>
              </Callout>
            )}
            {isBlockedByQuality && (
              <Callout tone="danger" className="sm:col-span-2">
                <b>{isTa ? "எண் தரம்: RED (குறைவு) — மார்க்கெட்டிங் நிறுத்தி வைக்கப்பட்டுள்ளது" : "Number Quality: RED (Low) — Marketing Paused to Prevent Ban"}</b>
                <p className="mt-1 text-xs">
                  {isTa
                    ? "Meta உங்கள் எண்ணின் தரத்தைக் குறைவாகக் குறித்துள்ளது. நிரந்தரத் தடையைத் தடுக்க அனைத்து விளம்பரப் பிரச்சாரங்களும் நிறுத்தப்பட்டுள்ளன. குறைந்தது 7 நாட்கள் (29 நவம்பர் வரை) காத்திருக்கவும்."
                    : "Meta has rated this number as Low Quality (RED). To protect your WhatsApp Business Account from a permanent ban, promotional marketing is paused. 7-day cooldown active until at least 29 Nov 2026."}
                </p>
              </Callout>
            )}
            <Field id="cname" label="Campaign name" className="sm:col-span-2">
              <input className="field" placeholder="Weekly offers" value={c.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            {numbers.length > 1 && (
              <div className="sm:col-span-2 space-y-2">
                <label htmlFor="sender" className="block text-sm font-medium text-ink-2">{tr("Send from")}</label>
                <Picker
                  id="sender"
                  title="Send from"
                  value={c.senderId}
                  onChange={(nextId) => {
                    void handleSelectSender(nextId);
                  }}
                  options={[
                    { value: "", label: "Default number", hint: numbers.find((n) => n.isDefault)?.label ?? numbers[0].label },
                    ...numbers.map((n) => ({ value: n.id, label: n.label, hint: n.dailyLimit ? (isTa ? `நாளுக்கு ${n.dailyLimit.toLocaleString("en-IN")} பேர் வரை` : `Up to ${n.dailyLimit.toLocaleString("en-IN")} people a day`) : "No daily limit" })),
                  ]}
                />
                {/* Gap 1: Recommended Number Advisor inside "Send from" */}
                {recommendedSender && (
                  <div
                    data-testid="recommended-sender-advisor"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-emerald-300/60 bg-emerald-50/45 px-3 py-2 text-xs dark:border-emerald-800/50 dark:bg-emerald-950/20"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="pill ok">{isTa ? "பரிந்துரைக்கப்படும் எண்" : "Best fit"}</span>
                        <span className="font-semibold text-ink">{recommendedSender.label}</span>
                        {recommendedSender.isHealthyForMarketing && (
                          <span className="text-2xs font-medium text-emerald-700 dark:text-emerald-400">GREEN</span>
                        )}
                        {recommendedSender.sameWabaAsTemplate && (
                          <span className="text-2xs text-muted">· {isTa ? "அதே WABA" : "Same WABA"}</span>
                        )}
                        {recommendedSender.isPreferredForAudience ? (
                          <span className="text-2xs text-muted">· {isTa ? "வழக்கமான வாடிக்கையாளர் எண்" : "Established thread"}</span>
                        ) : recommendedSender.isDefault ? (
                          <span className="text-2xs text-muted">· {isTa ? "முதன்மை எண்" : "Primary number"}</span>
                        ) : null}
                      </div>
                      {rankedSenders.some((s) => s.id !== recommendedSender.id && s.notRecommendedReason) && (
                        <p className="text-2xs text-muted">
                          {rankedSenders
                            .filter((s) => s.id !== recommendedSender.id && s.notRecommendedReason)
                            .slice(0, 2)
                            .map((s) => {
                              const r =
                                s.notRecommendedReason === "needs_sync"
                                  ? isTa ? "Sync தேவை" : "Needs health sync"
                                  : s.notRecommendedReason === "unhealthy"
                                    ? isTa ? "தரம் நிறுத்தம்" : "Paused (Health)"
                                    : s.notRecommendedReason === "template_missing"
                                      ? isTa ? "டெம்ப்ளேட் இல்லை" : "Template unavailable"
                                      : s.notRecommendedReason === "capped"
                                        ? isTa ? "தினசரி வரம்பு" : "Daily cap reached"
                                        : isTa ? "வேறு WABA" : "Other WABA";
                              return `${s.label.split(" · ")[0]}: ${r}`;
                            })
                            .join(" · ")}
                        </p>
                      )}
                    </div>
                    {effectiveSenderId !== recommendedSender.id && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          void handleSelectSender(recommendedSender.id);
                        }}
                      >
                        {isTa ? "பரிந்துரைத்த எண்ணைப் பயன்படுத்து" : "Use recommended number"}
                      </Button>
                    )}
                  </div>
                )}
                <p className="text-xs text-muted">{tr("Templates below are the ones approved for this number.")}</p>
              </div>
            )}
            <div className="sm:col-span-2">
              <label htmlFor="tpl" className="mb-1.5 block text-sm font-medium text-ink-2">{tr("Template")}</label>
              <Picker
                id="tpl"
                title="Template"
                value={chosen ? c.templateId : ""}
                onChange={(templateId) => set({ templateId })}
                placeholder={usable.length ? "Choose a template…" : "No templates for this number yet"}
                options={[...usable].sort((a, b) => Number(b.category === "MARKETING") - Number(a.category === "MARKETING")).map((t) => ({
                  value: t.id,
                  label: templateLabel(t.name),
                  hint: `${tr(`${t.category.charAt(0)}${t.category.slice(1).toLowerCase()}`)}${t.status !== "APPROVED" ? (isTa ? " · இன்னும் அனுமதிக்கப்படவில்லை" : " · not approved yet") : isTa ? " · அனுமதிக்கப்பட்டது" : " · approved"}`,
                }))}
              />
              {chosen && chosen.status !== "APPROVED" && <p className="mt-1.5 text-xs text-warning">{tr("Sending waits until Meta approves this template.")}</p>}
              {sender && numbers.length > 1 && (!usable.length || !hasApprovedMarketingForSender) && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-control border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs">
                  <span className="text-ink">
                    {!usable.length
                      ? isTa
                        ? `${sender.label} எண்ணிற்கு இன்னும் டெம்ப்ளேட்கள் இல்லை.`
                        : `No templates are approved for ${sender.label} yet.`
                      : isTa
                        ? `${sender.label} எண்ணிற்கு இன்னும் அங்கீகரிக்கப்பட்ட Marketing டெம்ப்ளேட் இல்லை.`
                        : `No approved Marketing template is available for ${sender.label} yet.`}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {otherWabaMarketingTemplate && (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        loading={cloningTemplate}
                        onClick={() => {
                          void handleCloneTemplateToCurrentWaba(otherWabaMarketingTemplate.id);
                        }}
                      >
                        {isTa
                          ? `"${templateLabel(otherWabaMarketingTemplate.name)}"-ஐ இந்த WABA-க்கு நகலெடுத்து அனுப்பு`
                          : `Copy "${templateLabel(otherWabaMarketingTemplate.name)}" to this WABA & submit`}
                      </Button>
                    )}
                    <a
                      className="btn sm secondary"
                      href={`/dashboard/templates/new?waba=${encodeURIComponent(sender.businessAccountId)}`}
                    >
                      {isTa ? "இந்த எண்ணிற்கு உருவாக்கு" : "Create for this number"}
                    </a>
                    <a className="btn sm ghost" href="/dashboard/templates">
                      {isTa ? "மற்ற எண்ணிலிருந்து நகலெடு" : "Copy from another number"}
                    </a>
                  </div>
                </div>
              )}
            </div>
            <fieldset className="min-w-0 space-y-3 sm:col-span-2">
              <legend className="mb-1.5 text-sm font-medium text-ink-2">{tr("Send to")}</legend>
              {c.audienceTag === "cohort:frozen" ? (
                <div className="rounded-xl border border-blue-500/30 bg-blue-500/10 p-3.5 text-sm text-blue-300">
                  <div className="flex items-center gap-2 font-semibold">
                    <span className="inline-block size-2 rounded-full bg-blue-400 animate-pulse" />
                    {isTa ? "முடக்கப்பட்ட வாடிக்கையாளர் பட்டியல் (Part 2 — Cooldown Cohort)" : "Frozen Recipient Cohort (Part 2 — Cooldown Cohort)"}
                  </div>
                  <p className="text-xs text-blue-300/80 mt-1">
                    {isTa
                      ? `இந்த கேம்பெயின் முந்தைய கேம்பெயினில் 72 மணி நேர கூல்டவுனில் இருந்த ${c.includeIds.length} வாடிக்கையாளர்களுக்கு மட்டுமே அனுப்பப்படும். பாதுகாப்புக் காரணங்களுக்காக இந்த பட்டியலை விரிவுபடுத்த முடியாது.`
                      : `This campaign is frozen strictly to the ${c.includeIds.length} recipients who were in cooldown during Part 1. Target list cannot be modified.`}
                  </p>
                </div>
              ) : (
                <Segmented
                  label="Send to"
                  value={sendTo}
                  onChange={chooseSendTo}
                  options={[
                    { value: "all", label: "Everyone" },
                    { value: "tags", label: "Tags" },
                    ...(savedOptions.length ? [{ value: "saved" as const, label: "Audience" }] : []),
                  ]}
                  className="w-full sm:w-auto"
                />
              )}

              {sendTo === "tags" && (
                <div className="space-y-3">
                  <MultiPicker
                    id="aud-tags"
                    title="Customers tagged"
                    placeholder={tagOptions.length ? "Choose one or more tags…" : "No tags yet"}
                    value={pick.tags}
                    onChange={(tags) => choosePick({ ...pick, tags })}
                    options={tagOptions.map((t) => ({ value: t.tag, label: t.label, hint: `${t.n.toLocaleString("en-IN")} ${tr(t.n === 1 ? "customer" : "customers")}` }))}
                  />
                  {pick.tags.length > 0 && (
                    <ul aria-label="Chosen tags" className="flex flex-wrap gap-1.5">
                      {pick.tags.map((tag) => (
                        <li key={tag}>
                          <span className="inline-flex min-h-8 items-center gap-1 rounded-full bg-brand-soft py-0.5 pl-3 pr-1 text-sm font-medium text-brand-deep">
                            {tagLabel(tag)}
                            <button
                              type="button"
                              aria-label={isTa ? `${tagLabel(tag)} நீக்கு` : `Remove ${tagLabel(tag)}`}
                              onClick={() => choosePick({ ...pick, tags: pick.tags.filter((x) => x !== tag) })}
                              className="grid size-7 place-items-center rounded-full transition hover:bg-brand/15 active:bg-brand/20 pointer-coarse:size-9"
                            >
                              <X aria-hidden className="size-3.5 shrink-0" />
                            </button>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {pick.tags.length > 1 && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <span className="text-sm text-ink-2">{tr("Customers with")}</span>
                      <Segmented
                        label="Customers with"
                        value={pick.match}
                        onChange={(match) => choosePick({ ...pick, match })}
                        options={[
                          { value: "any", label: "any of these" },
                          { value: "all", label: "all of these" },
                        ]}
                      />
                    </div>
                  )}
                </div>
              )}

              {sendTo === "saved" && (
                <Picker
                  id="aud"
                  title="Saved audience"
                  value={c.audienceTag}
                  onChange={(audienceTag) => set({ audienceTag })}
                  options={savedOptions.map((t) => ({ value: t.tag, label: t.label.replace(/^★\s*/, ""), hint: `${t.n.toLocaleString("en-IN")} ${tr(t.n === 1 ? "customer" : "customers")}${t.hint ? ` · ${t.hint}` : ""}` }))}
                />
              )}

              {c.audienceTag !== "cohort:frozen" && !waitingForTag && (
                <SegmentPicker
                  campaignId={id}
                  audienceTag={c.audienceTag}
                  summary={segments}
                  value={picked}
                  onChange={(v) => set({ segments: v })}
                  capacity={sender?.capacity ?? null}
                  mode={sendTo}
                  tagsCount={sendTo === "tags" ? pick.tags.length : undefined}
                />
              )}

              <p className="tabular text-sm text-muted" aria-live="polite" data-testid="audience-size">
                {isTa
                  ? picked.length && !counting && (counted?.n ?? -1) >= 0
                    ? `தேர்ந்தெடுத்த குழுக்களில் ${size.toLocaleString("en-IN")} வாடிக்கையாளர்கள்.`
                    : sendTo === "all" && !handPicked
                    ? `ஒப்புதல் அளித்த அனைத்து ${audience.all.toLocaleString("en-IN")} வாடிக்கையாளர்களும்.`
                    : sendTo === "tags" && !pick.tags.length
                      ? tr("Pick at least one tag.")
                      : counting
                        ? tr("Counting customers…")
                        : serverSize && counted?.n === -1
                          ? `${describeTags(pick, tagLabel)} குறிச்சொல் உள்ளவர்கள். இப்போது எண்ண முடியவில்லை; பொருந்தும் அனைவருக்கும் பிரச்சாரம் சென்றடையும்.`
                          : handPicked
                            ? `${size.toLocaleString("en-IN")} வாடிக்கையாளர்கள் (${c.includeIds.length} சேர்த்தது, ${c.excludeIds.length} விலக்கியது).`
                          : `${size.toLocaleString("en-IN")} வாடிக்கையாளர்கள்${sendTo === "tags" ? ` (${describeTags(pick, tagLabel)})` : ""}.`
                  : picked.length && !counting && (counted?.n ?? -1) >= 0
                    ? `${size.toLocaleString("en-IN")} customer${size === 1 ? "" : "s"} in the groups you picked.`
                  : sendTo === "all" && !handPicked
                  ? `All ${audience.all.toLocaleString("en-IN")} opted-in customers.`
                  : sendTo === "tags" && !pick.tags.length
                    ? "Pick at least one tag."
                    : counting
                      ? "Counting customers…"
                      : serverSize && counted?.n === -1
                        ? `Customers tagged ${describeTags(pick, tagLabel)}. Couldn't count them right now; the campaign still reaches everyone who matches.`
                      : handPicked
                        ? `${size.toLocaleString("en-IN")} customer${size === 1 ? "" : "s"} (${c.includeIds.length} added, ${c.excludeIds.length} left out).`
                      : `${size.toLocaleString("en-IN")} customer${size === 1 ? "" : "s"}${sendTo === "tags" ? ` tagged ${describeTags(pick, tagLabel)}` : ""}.`}
              </p>

              {/* Surface 3: Recent Campaign Recovery, 7-Way Split & Risk Modal (non-frozen marketing campaigns) */}
              {c.audienceTag !== "cohort:frozen" && isMarketing && !waitingForTag && (
                <PreviousCampaignCard
                  campaignId={id}
                  senderId={c.senderId}
                  templateId={c.templateId}
                  audienceTag={c.audienceTag}
                  includeIds={c.includeIds}
                  excludeIds={c.excludeIds}
                  segments={picked}
                  scheduleKey={scheduleKey}
                  initialFromCampaignId={initialRecovery?.fromCampaignId}
                  initialStrategy={initialRecovery?.strategy}
                  openModalNonce={recoveryModalNonce}
                  onApplySchedule={applyUnlockSchedule}
                  onPlanChange={setRecoveryPlan}
                />
              )}

              {/* Persona B: Live Cross-Campaign Ripple, 14d Same-Offer Repeat & 1/24h–3/7d Unlock Waves (Direct Send) */}
              {!recoveryPlan && isMarketing && directImpact && directImpact.impactTier !== "LEVEL_1_INLINE" && (
                <div
                  data-testid="direct-impact-strip"
                  className={cn(
                    "space-y-2 rounded-control border p-3 text-xs",
                    directImpact.impactTier === "LEVEL_3_MODAL"
                      ? "border-amber-400/70 bg-amber-50/55 dark:border-amber-700/60 dark:bg-amber-950/25"
                      : "border-indigo-300/60 bg-indigo-50/45 dark:border-indigo-800/50 dark:bg-indigo-950/20",
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-semibold text-ink">
                      <AlertCircle aria-hidden className="size-4 shrink-0 text-amber-600" />
                      {directImpact.impactTier === "LEVEL_3_MODAL"
                        ? isTa ? "லைவ் பிரச்சார தாக்க அறிவிப்பு (உறுதிப்படுத்தல் தேவை)" : "Live Campaign Impact Notice (Confirmation Required)"
                        : isTa ? "லைவ் பிரச்சார அட்டவணை & வரம்பு விபரம்" : "Live Schedule & Frequency Notice"}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {directImpact.recommendedScheduleAt && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => applyUnlockSchedule(directImpact.recommendedScheduleAt!)}
                        >
                          <CalendarIcon aria-hidden className="size-3.5 shrink-0" />
                          {isTa ? "அன்லாக் நேரத்தில் திட்டமிடு" : "Schedule at unlock"}
                        </Button>
                      )}
                      {directImpact.requiresReceiptAck && acceptedDirectImpactHash !== directImpact.impactHash && (
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            setDirectChecked(false);
                            setDirectModalOpen(true);
                          }}
                        >
                          {isTa ? "தாக்கத்தைச் சரிபார்" : "Review Impact"}
                        </Button>
                      )}
                    </div>
                  </div>
                  <ul className="list-disc space-y-1 pl-4 text-2xs text-muted">
                    {directImpact.tenantFrequencyProtected > 0 && (
                      <li>
                        {isTa
                          ? `${directImpact.tenantFrequencyProtected} பேர் 1/24h–3/7d வரம்பில் உள்ளனர் (மீற முடியாது; அன்லாக் மதிப்பீடு: ${formatUnlockIST(directImpact.earliestFreqUnlockAt, true)}).`
                          : `${directImpact.tenantFrequencyProtected} contact(s) protected by 1/24h–3/7d cap (non-bypassable; est. eligible ${formatUnlockIST(directImpact.earliestFreqUnlockAt, false)}).`}
                      </li>
                    )}
                    {directImpact.sameTemplateRepeatCount > 0 && (
                      <li className="font-medium text-amber-800 dark:text-amber-300">
                        {isTa
                          ? `ஒரே சலுகை / டெம்ப்ளேட் (14 நாட்கள்): ${directImpact.sameTemplateRepeatCount} பேர் ஏற்கனவே பெற்றுள்ளனர்.`
                          : `Same offer / template repeat (14d): ${directImpact.sameTemplateRepeatCount} contact(s) already received this promotion.`}
                      </li>
                    )}
                    {directImpact.overlappingCampaigns.slice(0, 3).map((ov) => (
                      <li key={ov.campaignId}>
                        {isTa
                          ? `"${ov.campaignName}" (${ov.scheduleType}) கேம்பெயினில் ${ov.overlapCount} பொதுவானவர்கள் (${ov.totalEligible} → ${ov.projectedAfter}).`
                          : `Competing "${ov.campaignName}" (${ov.scheduleType}): ${ov.overlapCount} overlapping (${ov.totalEligible} → ${ov.projectedAfter}).`}
                      </li>
                    ))}
                  </ul>
                  {directImpact.requiresReceiptAck && acceptedDirectImpactHash === directImpact.impactHash && (
                    <p className="flex items-center gap-1 text-2xs font-semibold text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />
                      {isTa ? "தாக்க உறுதிப்படுத்தல் பதிவானது." : "Impact receipt acknowledged for this plan."}
                    </p>
                  )}
                </div>
              )}

              {/* Persona B Level 3 Impact Receipt Modal (Upgraded Visual Design + Sticky Footer Ack) */}
              <Sheet
                open={directModalOpen}
                onClose={() => setDirectModalOpen(false)}
                title={isTa ? RISK_MODAL_COPY.ta.directTitle : RISK_MODAL_COPY.en.directTitle}
                className="sm:max-w-xl"
                footer={
                  <div className="w-full space-y-2.5" data-testid="direct-impact-sticky-footer">
                    <label
                      htmlFor="persona-b-impact-ack"
                      className="flex items-start gap-2.5 rounded-control border-2 border-amber-400/75 bg-amber-50/60 px-3 py-2 text-xs cursor-pointer dark:bg-amber-950/30"
                    >
                      <input
                        id="persona-b-impact-ack"
                        type="checkbox"
                        checked={directChecked}
                        onChange={(e) => setDirectChecked(e.target.checked)}
                        className="mt-0.5 shrink-0 text-brand focus:ring-brand"
                      />
                      <span className="leading-snug font-medium text-ink">
                        {isTa ? RISK_MODAL_COPY.ta.checkbox : RISK_MODAL_COPY.en.checkbox}
                      </span>
                    </label>
                    <div className="flex w-full flex-wrap items-center justify-between gap-2">
                      <span className="text-2xs text-muted">
                        {isTa ? "அனைத்து பாதுகாப்பு வரம்புகளும் பதிவாகும்" : "Audit-logged · Zero raw phone numbers stored"}
                      </span>
                      <div className="flex flex-wrap gap-2">
                        <Button variant="secondary" onClick={() => setDirectModalOpen(false)}>
                          {isTa ? "ரத்து செய்" : "Cancel"}
                        </Button>
                        <Button
                          variant="primary"
                          disabled={!directChecked}
                          onClick={() => {
                            if (directImpact) setAcceptedDirectImpactHash(directImpact.impactHash);
                            setDirectModalOpen(false);
                          }}
                        >
                          {isTa ? "உறுதிப்படுத்தித் தொடர்" : "Acknowledge & Continue"}
                        </Button>
                      </div>
                    </div>
                  </div>
                }
              >
                {directImpact && (
                  <div className="space-y-3 text-xs" data-testid="direct-impact-modal-body">
                    <div className="grid grid-cols-3 gap-2 text-center">
                      <div className="rounded-control border border-emerald-300/60 bg-emerald-50/70 px-2 py-2 dark:border-emerald-800/60 dark:bg-emerald-950/25">
                        <p className="text-[11px] font-medium text-emerald-800 dark:text-emerald-300">
                          {isTa ? "இப்போது அனுப்பத் தகுதி" : "Eligible to send now"}
                        </p>
                        <p className="tabular mt-0.5 text-lg font-extrabold text-emerald-700 dark:text-emerald-400">
                          {directImpact.sendableNowAfterFreq.toLocaleString("en-IN")}
                        </p>
                        <p className="text-[10px] leading-tight text-emerald-800/80 dark:text-emerald-300/80">
                          {isTa ? "நேரடி WhatsApp விநியோகம்" : "Live WhatsApp delivery"}
                        </p>
                      </div>
                      <div className="rounded-control border border-amber-300/70 bg-amber-50/70 px-2 py-2 dark:border-amber-800/60 dark:bg-amber-950/25">
                        <p className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                          {isTa ? "ஒரே சலுகை (14d)" : "Same Offer (14d)"}
                        </p>
                        <p className="tabular mt-0.5 text-lg font-extrabold text-amber-800 dark:text-amber-300">
                          {directImpact.sameTemplateRepeatCount.toLocaleString("en-IN")}
                        </p>
                        <p className="text-[10px] leading-tight text-amber-800/80 dark:text-amber-300/80">
                          {isTa ? "அனைத்து WABA-க்களிலும்" : "Across all WABAs"}
                        </p>
                      </div>
                      <div className="rounded-control border border-indigo-300/60 bg-indigo-50/70 px-2 py-2 dark:border-indigo-800/60 dark:bg-indigo-950/25">
                        <p className="text-[11px] font-medium text-indigo-800 dark:text-indigo-300">
                          {isTa ? "1/24h–3/7d பாதுகாப்பு" : "Freq Protected"}
                        </p>
                        <p className="tabular mt-0.5 text-lg font-extrabold text-indigo-700 dark:text-indigo-400">
                          {directImpact.tenantFrequencyProtected.toLocaleString("en-IN")}
                        </p>
                        <p className="text-[10px] leading-tight text-indigo-800/80 dark:text-indigo-300/80">
                          {isTa ? "மீற முடியாது" : "Non-bypassable"}
                        </p>
                      </div>
                    </div>

                    <Callout tone="warning">
                      <div className="flex items-start gap-2">
                        <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                        <div className="space-y-1 leading-relaxed">
                          <p className="font-semibold text-ink">
                            {isTa ? "இதை அனுப்பினால் என்ன நடக்கும்?" : "What happens if you proceed now?"}
                          </p>
                          <p>{isTa ? RISK_MODAL_COPY.ta.warning : RISK_MODAL_COPY.en.warning}</p>
                        </div>
                      </div>
                    </Callout>

                    {directImpact.recommendedScheduleAt && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-emerald-300/70 bg-gradient-to-r from-emerald-50/70 to-sky-50/50 p-2.5 dark:border-emerald-800/60 dark:from-emerald-950/25 dark:to-sky-950/20">
                        <span className="font-bold text-emerald-900 dark:text-emerald-200">
                          {isTa ? "பாதுகாப்பான மாற்று வழி (பரிந்துரை):" : "Safer alternative (Recommended):"}
                        </span>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            applyUnlockSchedule(directImpact.recommendedScheduleAt!);
                            setDirectModalOpen(false);
                          }}
                        >
                          <CalendarIcon aria-hidden className="size-3.5 shrink-0" />
                          {isTa
                            ? `அன்லாக் நேரத்தில் திட்டமிடு (${formatUnlockIST(directImpact.recommendedScheduleAt, true)})`
                            : `Schedule at unlock (${formatUnlockIST(directImpact.recommendedScheduleAt, false)})`}
                        </Button>
                      </div>
                    )}

                    <div className="rounded-control border border-line bg-panel overflow-hidden">
                      <div className="border-b border-line bg-sunken/50 px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-muted">
                        {isTa ? "விரிவான தாக்க ரசீது (Impact Receipt)" : "Detailed Impact Receipt"}
                      </div>
                      <div className="divide-y divide-line px-3">
                        <div className="grid grid-cols-1 gap-x-4 gap-y-1.5 py-2 sm:grid-cols-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted">{isTa ? "ஒரே சலுகை (14 நாட்கள்):" : "Same offer repeat (14d):"}</span>
                            <span className="tabular font-bold text-amber-700 dark:text-amber-400">
                              {directImpact.sameTemplateRepeatCount.toLocaleString("en-IN")}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted">{isTa ? "1/24h–3/7d பாதுகாப்பில்:" : "Protected by 1/24h–3/7d cap:"}</span>
                            <span className="tabular font-semibold text-indigo-700 dark:text-indigo-400">
                              {directImpact.tenantFrequencyProtected.toLocaleString("en-IN")}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted">{isTa ? "Meta பாதுகாப்பு / விலக்கு:" : "Meta held / Excluded:"}</span>
                            <span className="tabular font-semibold text-ink">
                              {directImpact.canonicalSummary.metaProtected} / {directImpact.canonicalSummary.permanentlyExcluded}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted">{isTa ? "மொத்தப் பார்வையாளர்கள்:" : "Audience matches:"}</span>
                            <span className="tabular font-semibold text-ink">
                              {directImpact.canonicalSummary.audienceMatches.toLocaleString("en-IN")}
                            </span>
                          </div>
                        </div>
                        {directImpact.overlappingCampaigns.length > 0 && (
                          <div className="py-2 space-y-1">
                            <div className="font-medium text-ink">{isTa ? "பிற திட்டமிட்ட கேம்பெயின்களில் லைவ் தாக்கம்:" : "Live ripple on scheduled campaigns:"}</div>
                            <div className="space-y-1 text-2xs font-medium text-ink">
                              {directImpact.overlappingCampaigns.slice(0, 4).map((ov) => (
                                <div key={ov.campaignId} className="flex items-center justify-between gap-2 rounded bg-sunken/60 px-2 py-1">
                                  <span className="truncate">{ov.campaignName}</span>
                                  <span className="tabular shrink-0 font-bold text-amber-700 dark:text-amber-400">
                                    {ov.totalEligible} → {ov.projectedAfter} (-{ov.overlapCount})
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 rounded-control border border-line bg-sunken/40 px-3 py-2 text-[11px] text-muted">
                      <span className="font-semibold text-ink">
                        {isTa ? "எப்போதும் பூட்டப்பட்ட பாதுகாப்புகள்:" : "Always enforced (cannot bypass):"}
                      </span>
                      <span className="pill mute">STOP / Opt-in</span>
                      <span className="pill mute">1/24h &amp; 3/7d</span>
                      <span className="pill mute">Meta 131049 / 130472</span>
                      <span className="pill mute">GREEN Health</span>
                    </div>
                  </div>
                )}
              </Sheet>

              {/* Pre-Flight Audience Health & Safety Card (Canonical Disjoint Decision Counts) */}
              {!waitingForTag && (
              <div className="space-y-3.5 rounded-panel border border-brand/25 bg-brand-soft/20 p-4 sm:p-5" data-testid="campaign-preflight-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ShieldAlert className="size-4 text-brand shrink-0" />
                    <h4 className="text-sm font-semibold text-ink">
                      {isTa ? "வாடிக்கையாளர் பாதுகாப்பு மற்றும் தகுதித் தணிக்கை" : "Audience Eligibility & Safety Inspection"}
                    </h4>
                  </div>
                  <span className="rounded-full bg-brand/10 px-2.5 py-0.5 text-xs font-medium text-brand-deep">
                    {partition
                      ? isTa
                        ? `மொத்தம் ${canonicalTotal.toLocaleString("en-IN")} நபர்கள்`
                        : `${canonicalTotal.toLocaleString("en-IN")} Total Matching`
                      : isTa
                        ? "கணக்கிடப்படுகிறது…"
                        : "Calculating…"}
                  </span>
                </div>

                {recoveryPlan && isMarketing && partition && (
                  <div
                    data-testid="strategy-reconciliation-banner"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-sky-300/70 bg-sky-50/70 px-3 py-2 text-xs text-sky-900 dark:border-sky-800/60 dark:bg-sky-950/25 dark:text-sky-200"
                  >
                    <span>
                      {isTa
                        ? `மேலே தேர்ந்தெடுத்த உத்தி இப்போது ${recoveryPlan.preview.counts.sendableNow.toLocaleString("en-IN")} பேருக்கு அனுப்பும் (நேரடி கொள்கையின் கீழ் ${canonicalEligibleNow.toLocaleString("en-IN")} பேர் தகுதி).`
                        : `Selected strategy above sends to ${recoveryPlan.preview.counts.sendableNow.toLocaleString("en-IN")} now (${canonicalEligibleNow.toLocaleString("en-IN")} eligible under direct policy before strategy split).`}
                    </span>
                  </div>
                )}

                {partition && canonicalTotal > 0 && (
                  <div className="space-y-1.5">
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-line flex">
                      {canonicalEligibleNow > 0 && (
                        <div
                          style={{ width: `${(canonicalEligibleNow / canonicalTotal) * 100}%` }}
                          className="h-full bg-emerald-500 transition-all duration-300"
                          title={`${isTa ? "இப்போது அனுப்பத் தகுதி" : "Eligible to send now"}: ${canonicalEligibleNow}`}
                        />
                      )}
                      {canonicalDeferredFreq > 0 && (
                        <div
                          style={{ width: `${(canonicalDeferredFreq / canonicalTotal) * 100}%` }}
                          className="h-full bg-indigo-500 transition-all duration-300"
                          title={`${isTa ? "1/24h–3/7d வரம்பு" : "1/24h–3/7d Freq Cap"}: ${canonicalDeferredFreq}`}
                        />
                      )}
                      {canonicalDeferredCooldown > 0 && (
                        <div
                          style={{ width: `${(canonicalDeferredCooldown / canonicalTotal) * 100}%` }}
                          className="h-full bg-amber-500 transition-all duration-300"
                          title={`${isTa ? `${gapHours}h கூல்டவுன்` : `${gapHours}h Cooldown`}: ${canonicalDeferredCooldown}`}
                        />
                      )}
                      {canonicalMeta > 0 && (
                        <div
                          style={{ width: `${(canonicalMeta / canonicalTotal) * 100}%` }}
                          className="h-full bg-purple-500 transition-all duration-300"
                          title={`${isTa ? "Meta நிறுத்தியவை" : "Meta Holdback"}: ${canonicalMeta}`}
                        />
                      )}
                      {canonicalExcluded > 0 && (
                        <div
                          style={{ width: `${(canonicalExcluded / canonicalTotal) * 100}%` }}
                          className="h-full bg-rose-500 transition-all duration-300"
                          title={`${isTa ? "விலக்கப்பட்டவை" : "Excluded"}: ${canonicalExcluded}`}
                        />
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-2xs text-muted">
                      <span className="flex items-center gap-1">
                        <span className="size-2 rounded-full bg-emerald-500" />
                        {isTa ? "உடனே தயார்" : "Ready"} ({canonicalEligibleNow.toLocaleString("en-IN")})
                      </span>
                      {canonicalDeferredFreq > 0 && (
                        <span className="flex items-center gap-1">
                          <span className="size-2 rounded-full bg-indigo-500" />
                          {isTa ? "1/24h–3/7d வரம்பு" : "1/24h–3/7d Cap"} ({canonicalDeferredFreq.toLocaleString("en-IN")})
                        </span>
                      )}
                      <span className="flex items-center gap-1">
                        <span className="size-2 rounded-full bg-amber-500" />
                        {isTa ? `${gapHours}h கேப்` : `${gapHours}h Gap`} ({canonicalDeferredCooldown.toLocaleString("en-IN")})
                      </span>
                      <span className="flex items-center gap-1">
                        <span className="size-2 rounded-full bg-purple-500" />
                        {isTa ? "Meta நிறுத்தியவை" : "Meta Hold"} ({canonicalMeta.toLocaleString("en-IN")})
                      </span>
                      <span className="flex items-center gap-1">
                        <span className="size-2 rounded-full bg-rose-500" />
                        {isTa ? "விலக்கு" : "Excluded"} ({canonicalExcluded.toLocaleString("en-IN")})
                      </span>
                    </div>
                  </div>
                )}

                {partition && (
                  <div className={cn("grid grid-cols-2 gap-2", canonicalDeferredFreq > 0 ? "sm:grid-cols-5" : "sm:grid-cols-4")}>
                    <div className="rounded-control border border-emerald-200 bg-emerald-50/70 p-2.5 dark:border-emerald-900/50 dark:bg-emerald-950/20">
                      <p className="text-2xs font-medium text-emerald-800 dark:text-emerald-300">{isTa ? "இப்போது அனுப்பத் தகுதி" : "Eligible to Send"}</p>
                      <p className="tabular mt-0.5 text-lg font-bold text-emerald-700 dark:text-emerald-400">{canonicalEligibleNow.toLocaleString("en-IN")}</p>
                      <p className="text-2xs text-emerald-800 dark:text-emerald-300">{isTa ? "அனைத்து வரம்புகளும் சரி" : "Ready for this send"}</p>
                    </div>
                    {canonicalDeferredFreq > 0 && (
                      <div className="rounded-control border border-indigo-200 bg-indigo-50/70 p-2.5 dark:border-indigo-900/50 dark:bg-indigo-950/20">
                        <p className="text-2xs font-medium text-indigo-800 dark:text-indigo-300">{isTa ? "1/24h–3/7d வரம்பு" : "Freq Protected"}</p>
                        <p className="tabular mt-0.5 text-lg font-bold text-indigo-700 dark:text-indigo-400">{canonicalDeferredFreq.toLocaleString("en-IN")}</p>
                        <p className="text-2xs text-indigo-800 dark:text-indigo-300">{isTa ? "மீற முடியாத பாதுகாப்பு" : "1/24h & 3/7d cap"}</p>
                      </div>
                    )}
                    <div className="rounded-control border border-amber-200 bg-amber-50/70 p-2.5 dark:border-amber-900/50 dark:bg-amber-950/20">
                      <p className="text-2xs font-medium text-amber-800 dark:text-amber-300">{isTa ? `${gapHours}h கூல்டவுன்` : `${gapHours}h Cooldown`}</p>
                      <p className="tabular mt-0.5 text-lg font-bold text-amber-700 dark:text-amber-400">{canonicalDeferredCooldown.toLocaleString("en-IN")}</p>
                      <p className="text-2xs text-amber-800 dark:text-amber-300">{isTa ? "இந்த எண் இடைவெளி" : "Sender cooldown"}</p>
                    </div>
                    <div className="rounded-control border border-purple-200 bg-purple-50/70 p-2.5 dark:border-purple-900/50 dark:bg-purple-950/20">
                      <p className="text-2xs font-medium text-purple-800 dark:text-purple-300">{isTa ? "Meta நிறுத்தியவை" : "Meta Holdback"}</p>
                      <p className="tabular mt-0.5 text-lg font-bold text-purple-700 dark:text-purple-400">{canonicalMeta.toLocaleString("en-IN")}</p>
                      <p className="text-2xs text-purple-800 dark:text-purple-300">{isTa ? "பிழை 131049" : "Error 131049"}</p>
                    </div>
                    <div className="rounded-control border border-rose-200 bg-rose-50/70 p-2.5 dark:border-rose-900/50 dark:bg-rose-950/20">
                      <p className="text-2xs font-medium text-rose-800 dark:text-rose-300">{isTa ? "விலக்கப்பட்டவை" : "Excluded"}</p>
                      <p className="tabular mt-0.5 text-lg font-bold text-rose-700 dark:text-rose-400">{canonicalExcluded.toLocaleString("en-IN")}</p>
                      <p className="text-2xs text-rose-800 dark:text-rose-300">{isTa ? "STOP / பிழைகள்" : "Opt-out / Blocked"}</p>
                    </div>
                  </div>
                )}

                {partition && isMarketing && (numbers.length > 1 || partition.marketingGap.scope === "PER_NUMBER" || partition.marketingGap.unattributedCount > 0) && (
                  <div
                    data-testid="multi-number-gap-breakdown"
                    className="rounded-control border border-line bg-sunken/40 p-2.5 text-2xs space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-ink">
                        {isTa ? "நம்பர் வாரியான கூல்டவுன் விபரம்" : "Sender-Aware Cooldown Breakdown"}
                        {partition.marketingGap.effectiveSenderLabel ? ` · ${partition.marketingGap.effectiveSenderLabel}` : ""}
                      </span>
                      <span className={`pill ${partition.marketingGap.scope === "PER_NUMBER" ? "info" : "mute"}`}>
                        {partition.marketingGap.scope === "PER_NUMBER" ? "PER_NUMBER" : "PORTFOLIO"}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted">
                      <span>
                        {isTa ? "இந்த நம்பரில்:" : "This number:"}{" "}
                        <b className="text-ink tabular">{partition.marketingGap.thisNumberCount.toLocaleString("en-IN")}</b>
                      </span>
                      <span>
                        {isTa ? "பிற நம்பரில்:" : "Another number:"}{" "}
                        <b className="text-ink tabular">{partition.marketingGap.otherNumberCount.toLocaleString("en-IN")}</b>
                        {partition.marketingGap.scope === "PER_NUMBER" && partition.marketingGap.otherNumberCount > 0
                          ? (isTa ? " (இந்த நம்பருக்கு புதியது)" : " (new to this number)")
                          : ""}
                      </span>
                      {partition.marketingGap.unattributedCount > 0 && (
                        <span>
                          {isTa ? "பழைய பதிவு (நம்பர் தெரியாது):" : "Legacy unknown sender:"}{" "}
                          <b className="text-ink tabular">{partition.marketingGap.unattributedCount.toLocaleString("en-IN")}</b>
                        </span>
                      )}
                      <span>
                        {isTa ? "Meta நிறுத்தம் (அனைத்து நம்பர்களுக்கும்):" : "Meta holdbacks (all numbers):"}{" "}
                        <b className="text-ink tabular">{partition.metaHoldback.count.toLocaleString("en-IN")}</b>
                      </span>
                    </div>
                    <p className="text-muted leading-snug">
                      {isTa
                        ? "Thabaal-ன் இந்த நம்பர் கூல்டவுனில் தகுதி பெற்றாலும், Meta-வின் 131049/130472, STOP, மற்றும் unreachable கட்டுப்பாடுகள் எல்லா நம்பர்களுக்கும் தொடர்ந்து பொருந்தும்."
                        : "Eligible under Thabaal's cooldown for this number. Meta's recipient-level marketing restrictions (131049/130472), STOP opt-outs, and unreachable flags still apply across all numbers."}
                    </p>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="gap-1.5"
                    onClick={() => {
                      setActiveTab(partition && partition.marketingGap.count > 0 ? "gap" : "eligible");
                      setInspectorOpen(true);
                    }}
                  >
                    <Info className="size-3.5 text-brand" />
                    {isTa ? "விவரங்களைத் தணிக்கை செய் & அட்டவணை" : "Inspect Full Audit & Unlock Timeline"}
                  </Button>
                  {partition?.marketingGap.earliestUnlockAt && (
                    <span className="text-2xs text-muted">
                      {isTa ? "அடுத்த அன்லாக்: " : "Earliest unlock: "}
                      <b className="text-ink">{formatUnlockIST(partition.marketingGap.earliestUnlockAt, isTa)}</b>
                    </span>
                  )}
                </div>

                {/* Mixed Audience Strategy Selector (only when canonical disjoint sender-cooldown contacts > 0) */}
                {partition && !recoveryPlan && canonicalDeferredCooldown > 0 && canonicalEligibleNow > 0 && isMarketing && (
                  <div className="mt-3 space-y-2.5 rounded-control border border-amber-300/80 bg-amber-50/60 p-3.5 dark:border-amber-800/60 dark:bg-amber-950/30">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="size-4 text-amber-600 shrink-0" />
                      <h5 className="text-xs font-semibold text-ink">
                        {isTa ? "கலப்புப் பார்வையாளர் உத்தி (Mixed Audience Strategy)" : "Mixed Audience Strategy Selection"}
                      </h5>
                    </div>
                    <p className="text-2xs text-muted leading-relaxed">
                      {isTa
                        ? `${canonicalDeferredCooldown} வாடிக்கையாளர்கள் கடந்த ${gapHours} மணி நேரத்திற்குள் சலுகை பெற்றுள்ளனர். உங்கள் எண்ணின் தரத்தைப் பாதுகாக்க தகுந்த வழியைத் தேர்வு செய்யவும்:`
                        : `${canonicalDeferredCooldown} contacts received an offer in the last ${gapHours} hours. Choose how to handle them to protect your sender score:`}
                    </p>
                    <div className="space-y-2">
                      <label className="flex items-start gap-2.5 p-2 rounded-control border border-line bg-panel cursor-pointer hover:border-brand transition">
                        <input
                          type="radio"
                          name="cohortStrategy"
                          className="mt-0.5 text-brand focus:ring-brand"
                          checked={cohortStrategy === "ALL_ELIGIBLE"}
                          onChange={() => setCohortStrategy("ALL_ELIGIBLE")}
                        />
                        <div className="text-xs leading-tight">
                          <span className="font-semibold text-ink">
                            {isTa
                              ? `விருப்பம் 1: தயாராக உள்ள ${canonicalEligibleNow} நபர்களுக்கு மட்டும் உடனே அனுப்பவும் (பரிந்துரைக்கப்பட்டது)`
                              : `Option A: Send to ${canonicalEligibleNow} Eligible Now only (Recommended)`}
                          </span>
                          <p className="text-2xs text-muted mt-0.5">
                            {isTa
                              ? `கூல்டவுனில் உள்ள ${canonicalDeferredCooldown} பேர் தவிர்க்கப்படுவார்கள்; எண் தரம் முழுமையாகப் பாதுகாக்கப்படும்.`
                              : `${canonicalDeferredCooldown} contacts in cooldown will be safely skipped to protect quality.`}
                          </p>
                        </div>
                      </label>

                      <label className="flex items-start gap-2.5 p-2 rounded-control border border-line bg-panel cursor-pointer hover:border-brand transition">
                        <input
                          type="radio"
                          name="cohortStrategy"
                          className="mt-0.5 text-brand focus:ring-brand"
                          checked={cohortStrategy === "SPLIT_CHILD_DRAFT"}
                          onChange={() => setCohortStrategy("SPLIT_CHILD_DRAFT")}
                        />
                        <div className="text-xs leading-tight">
                          <span className="font-semibold text-ink">
                            {isTa
                              ? `விருப்பம் 2: ${canonicalEligibleNow} பேருக்கு உடனே அனுப்பவும் + மீதி ${canonicalDeferredCooldown} பேருக்கு அன்லாக் ஆனதும் தானாக செல்ல Part 2 டிராஃப்ட் அமைக்கவும்`
                              : `Option B: Send ${canonicalEligibleNow} Now + Auto-schedule Part 2 Draft for ${canonicalDeferredCooldown} at unlock`}
                          </span>
                          <p className="text-2xs text-muted mt-0.5">
                            {isTa
                              ? `Part 2 கேம்பெயின் ${formatUnlockIST(partition.marketingGap.latestUnlockAt, isTa)} நேரத்திற்கு டிராஃப்ட் நிலையில் உருவாகும்.`
                              : `A linked Part 2 child campaign will be drafted for ${formatUnlockIST(partition.marketingGap.latestUnlockAt, isTa)}.`}
                          </p>
                        </div>
                      </label>

                      <label className="flex items-start gap-2.5 p-2 rounded-control border border-line bg-panel cursor-pointer hover:border-brand transition">
                        <input
                          type="radio"
                          name="cohortStrategy"
                          className="mt-0.5 text-brand focus:ring-brand"
                          checked={cohortStrategy === "DEFER_ALL"}
                          onChange={() => setCohortStrategy("DEFER_ALL")}
                        />
                        <div className="text-xs leading-tight">
                          <span className="font-semibold text-ink">
                            {isTa
                              ? `விருப்பம் 3: அனைவரும் அன்லாக் ஆகும் வரை (${formatUnlockIST(partition.marketingGap.latestUnlockAt, isTa)}) முழு கேம்பெயினையும் தள்ளி வைக்கவும்`
                              : `Option C: Defer entire campaign until all contacts unlock (${formatUnlockIST(partition.marketingGap.latestUnlockAt, isTa)})`}
                          </span>
                          <p className="text-2xs text-muted mt-0.5">
                            {isTa
                              ? `அனைத்து ${canonicalEligibleNow + canonicalDeferredCooldown} வாடிக்கையாளர்களும் அன்லாக் ஆனதும் ஒரே நேரத்தில் பெறுவார்கள்.`
                              : `All ${canonicalEligibleNow + canonicalDeferredCooldown} customers will receive the broadcast together when unlocked.`}
                          </p>
                        </div>
                      </label>
                    </div>
                  </div>
                )}
              </div>
              )}

              {/* Audience Eligibility & Safety Inspection Detailed Modal Sheet */}
              <Sheet
                open={inspectorOpen}
                onClose={() => setInspectorOpen(false)}
                title={isTa ? "வாடிக்கையாளர் தகுதி மற்றும் பாதுகாப்புத் தணிக்கை" : "Audience Eligibility & Safety Inspection"}
                description={
                  isTa
                    ? `மொத்தம் ${partition?.total ?? 0} தொடர்புகள். மார்க்கெட்டிங் கேப் (72h) மற்றும் Meta பாதுகாப்பு விவரங்கள்:`
                    : `Total ${partition?.total ?? 0} matching contacts. Detailed 72h marketing gap and Meta safety breakdown:`
                }
                className="sm:max-w-xl"
                footer={
                  <div className="flex w-full justify-end">
                    <Button variant="secondary" onClick={() => setInspectorOpen(false)}>
                      {isTa ? "சரி / மூடு" : "Close"}
                    </Button>
                  </div>
                }
              >
                <div className="space-y-4">
                  {/* Tab Navigation */}
                  <div role="tablist" className="flex border-b border-line text-xs font-medium">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "eligible"}
                      onClick={() => setActiveTab("eligible")}
                      className={cn(
                        "flex items-center gap-1.5 border-b-2 px-3 py-2.5 transition",
                        activeTab === "eligible"
                          ? "border-emerald-600 text-emerald-700 font-semibold dark:border-emerald-400 dark:text-emerald-400"
                          : "border-transparent text-muted hover:text-ink"
                      )}
                    >
                      <CheckCircle2 className="size-3.5 text-emerald-600" />
                      {isTa ? "உடனே தயார்" : "Eligible"} ({partition?.eligibleNow ?? 0})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "gap"}
                      onClick={() => setActiveTab("gap")}
                      className={cn(
                        "flex items-center gap-1.5 border-b-2 px-3 py-2.5 transition",
                        activeTab === "gap"
                          ? "border-amber-600 text-amber-700 font-semibold dark:border-amber-400 dark:text-amber-400"
                          : "border-transparent text-muted hover:text-ink"
                      )}
                    >
                      <Clock className="size-3.5 text-amber-600" />
                      {isTa ? "72h கேப்" : "72h Cooldown"} ({partition?.marketingGap.count ?? 0})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "meta"}
                      onClick={() => setActiveTab("meta")}
                      className={cn(
                        "flex items-center gap-1.5 border-b-2 px-3 py-2.5 transition",
                        activeTab === "meta"
                          ? "border-purple-600 text-purple-700 font-semibold dark:border-purple-400 dark:text-purple-400"
                          : "border-transparent text-muted hover:text-ink"
                      )}
                    >
                      <ShieldAlert className="size-3.5 text-purple-600" />
                      {isTa ? "Meta ஹோல்ட்" : "Meta Hold"} ({partition?.metaHoldback.count ?? 0})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "excluded"}
                      onClick={() => setActiveTab("excluded")}
                      className={cn(
                        "flex items-center gap-1.5 border-b-2 px-3 py-2.5 transition",
                        activeTab === "excluded"
                          ? "border-rose-600 text-rose-700 font-semibold dark:border-rose-400 dark:text-rose-400"
                          : "border-transparent text-muted hover:text-ink"
                      )}
                    >
                      <X className="size-3.5 text-rose-600" />
                      {isTa ? "விலக்கு" : "Excluded"} ({partition?.excluded.total ?? 0})
                    </button>
                  </div>

                  {/* Tab Panels */}
                  {activeTab === "eligible" && (
                    <div className="space-y-3 text-xs">
                      <Callout tone="success">
                        <b>{isTa ? "உடனடி அனுப்பலுக்குத் தயாராக உள்ளவர்கள்" : "Ready for Immediate Dispatch"}</b>
                        <p className="mt-1">
                          {isTa
                            ? "இந்த வாடிக்கையாளர்கள் ஒப்புதல் அளித்துள்ளனர், வாட்ஸ்அப்பில் செயலில் உள்ளனர், கடந்த 72 மணி நேரத்தில் சலுகை பெறவில்லை, மற்றும் Meta கட்டுப்பாடுகள் எதுவும் இவர்களுக்கு இல்லை."
                            : "These contacts have active WhatsApp accounts, valid consent, no marketing sent in the last 72 hours, and are not restricted by Meta."}
                        </p>
                      </Callout>
                      <div className="rounded-control border border-line p-3 bg-panel">
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "மொத்தத் தகுதி:" : "Total Eligible Now:"}</span>
                          <span className="font-bold text-ink">{partition?.eligibleNow.toLocaleString("en-IN")}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "பாதுகாப்பு நிலை:" : "Safety Assessment:"}</span>
                          <span className="font-semibold text-emerald-600">{isTa ? "பாதுகாப்பானது (Safe)" : "100% Safe to Send"}</span>
                        </div>
                        <div className="flex justify-between py-1">
                          <span className="text-muted">{isTa ? "தரம் மீதான தாக்கம்:" : "Sender Quality Impact:"}</span>
                          <span className="font-semibold text-emerald-600">{isTa ? "நம்பகமானது (Zero Risk)" : "Zero Risk of Spam Penalty"}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {activeTab === "gap" && (
                    <div className="space-y-3 text-xs">
                      <Callout tone="warning">
                        <b>{isTa ? "72 மணி நேர மார்க்கெட்டிங் இடைவெளி பாதுகாப்பு" : "72-Hour Marketing Gap Protection"}</b>
                        <p className="mt-1">
                          {isTa
                            ? "ஒரே வாடிக்கையாளருக்கு மிக அடிக்கடி சலுகைகள் அனுப்பப்பட்டால், அவர்கள் புகாரளிக்கவோ பிளாக் செய்யவோ வாய்ப்புள்ளது. உங்கள் எண்ணின் தரத்தைக் காப்பாற்ற 72 மணி நேர இடைவெளி கட்டாயமாகப் பின்பற்றப்படுகிறது."
                            : "Sending promotions too frequently causes users to report or block your number, downgrading sender quality to RED. To prevent bans, Thabaal strictly enforces a 72-hour cooldown window."}
                        </p>
                      </Callout>

                      <div className="rounded-control border border-line p-3 bg-panel space-y-2">
                        <h6 className="font-semibold text-ink">{isTa ? "அன்லாக் அட்டவணை (Unlock Timeline — IST)" : "Unlock Timeline (IST)"}</h6>
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "முதல் அன்லாக் நேரம்:" : "Earliest Unlock:"}</span>
                          <span className="font-bold text-ink">{formatUnlockIST(partition?.marketingGap.earliestUnlockAt, isTa)}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "கடைசி அன்லாக் நேரம்:" : "Latest Unlock:"}</span>
                          <span className="font-bold text-ink">{formatUnlockIST(partition?.marketingGap.latestUnlockAt, isTa)}</span>
                        </div>
                        <div className="flex justify-between py-1">
                          <span className="text-muted">{isTa ? "கூல்டவுனில் உள்ளவர்கள்:" : "Total in Cooldown:"}</span>
                          <span className="font-bold text-amber-600">{partition?.marketingGap.count.toLocaleString("en-IN")}</span>
                        </div>
                      </div>

                      {partition && partition.marketingGap.buckets.length > 0 && (
                        <div className="rounded-control border border-line p-3 bg-panel space-y-2">
                          <h6 className="font-semibold text-ink">{isTa ? "மணி நேர வாரியான அன்லாக் விவரங்கள்:" : "Hourly Unlock Buckets:"}</h6>
                          <div className="divide-y divide-line/40">
                            {partition.marketingGap.buckets.map((b) => (
                              <div key={b.label} className="flex justify-between py-1.5">
                                <span className="text-muted">{b.label}</span>
                                <span className="font-bold text-ink">{b.count.toLocaleString("en-IN")} {isTa ? "நபர்கள்" : "contacts"}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {activeTab === "meta" && (
                    <div className="space-y-3 text-xs">
                      <Callout tone="info">
                        <b>{isTa ? "Meta Ecosystem Holdback (Error 131049)" : "Meta Ecosystem Frequency Cap"}</b>
                        <p className="mt-1">
                          {isTa
                            ? "ஒருவருக்கு அனைத்து வணிகங்களிலிருந்தும் (All WhatsApp Businesses) வரும் சலுகைகளை Meta கட்டுப்படுத்துகிறது. இது வாடிக்கையாளர் சலிப்படையாமல் இருக்க Meta-வின் சொந்த AI அல்காரிதம் மூலம் நிர்ணயிக்கப்படுகிறது."
                            : "Meta restricts how many promotional messages any single user receives across ALL businesses on WhatsApp to protect user experience. This frequency cap is enforced by Meta's algorithm."}
                        </p>
                      </Callout>

                      <div className="rounded-control border border-line p-3 bg-panel space-y-2">
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "தற்காலிகமாக நிறுத்தி வைக்கப்பட்டவர்கள்:" : "Held Back by Meta:"}</span>
                          <span className="font-bold text-purple-600">{partition?.metaHoldback.count.toLocaleString("en-IN")}</span>
                        </div>
                        <div className="flex justify-between py-1 border-b border-line/50">
                          <span className="text-muted">{isTa ? "காரணம்:" : "Reason:"}</span>
                          <span className="text-ink">Meta Error 131049</span>
                        </div>
                        <div className="flex justify-between py-1">
                          <span className="text-muted">{isTa ? "மறுமுயற்சி கொள்கை:" : "Retry Policy:"}</span>
                          <span className="text-ink">{isTa ? "24 மணி நேரத்துக்குப் பின் மீண்டும் முயற்சி செய்யலாம்" : "Can be retried after 24h"}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  {activeTab === "excluded" && (
                    <div className="space-y-3 text-xs">
                      <Callout tone="danger">
                        <b>{isTa ? "தானாக விலக்கப்பட்ட வாடிக்கையாளர்கள்" : "Automatically Excluded Contacts"}</b>
                        <p className="mt-1">
                          {isTa
                            ? "வாட்ஸ்அப் கொள்கை மீறல்கள், வாடிக்கையாளர் புகார்கள் மற்றும் கட்டண இழப்புகளைத் தடுக்க பின்வரும் தொடர்புகள் பிரச்சாரத்திலிருந்து விலக்கப்பட்டுள்ளன."
                            : "Contacts suppressed to comply with WhatsApp opt-out rules, prevent spam complaints, and avoid billable delivery failures."}
                        </p>
                      </Callout>

                      <div className="rounded-control border border-line p-3 bg-panel divide-y divide-line/40">
                        <div className="flex justify-between py-2">
                          <div>
                            <span className="font-semibold text-ink">{isTa ? "விலகியவர்கள் (Opted Out / STOP)" : "Opted Out (STOP / Unsubscribed)"}</span>
                            <p className="text-2xs text-muted">{isTa ? "STOP, வேண்டாம் என்று குறுஞ்செய்தி அனுப்பியவர்கள்" : "Replied STOP, opt-out, or வேண்டாம்"}</p>
                          </div>
                          <span className="font-bold text-rose-600">{partition?.excluded.optedOut.toLocaleString("en-IN")}</span>
                        </div>

                        <div className="flex justify-between py-2">
                          <div>
                            <span className="font-semibold text-ink">{isTa ? "அடைய முடியாதவர்கள் (Unreachable)" : "Unreachable (Meta 131026)"}</span>
                            <p className="text-2xs text-muted">{isTa ? "வாட்ஸ்அப் இல்லாதவர்கள் அல்லது உங்களைத் தடுத்தவர்கள்" : "Not on WhatsApp, old app, or blocked you"}</p>
                          </div>
                          <span className="font-bold text-rose-600">{partition?.excluded.unreachable.toLocaleString("en-IN")}</span>
                        </div>

                        <div className="flex justify-between py-2">
                          <div>
                            <span className="font-semibold text-ink">{isTa ? "தவறான தொலைபேசி எண் (< 10 இலக்கங்கள்)" : "Invalid Phone (< 10 digits)"}</span>
                            <p className="text-2xs text-muted">{isTa ? "அழைக்க முடியாத சிதைந்த எண்கள்" : "Malformed phone numbers"}</p>
                          </div>
                          <span className="font-bold text-rose-600">{partition?.excluded.invalidPhone.toLocaleString("en-IN")}</span>
                        </div>

                        <div className="flex justify-between py-2">
                          <div>
                            <span className="font-semibold text-ink">{isTa ? "செயலற்றவர்கள் (Dormant / Inactive)" : "Dormant (Tag: inactive)"}</span>
                            <p className="text-2xs text-muted">{isTa ? "தோல்விக்குப் பின் நீங்கள் Dormant-க்கு மாற்றியவர்கள்" : "Marked dormant after delivery failures"}</p>
                          </div>
                          <span className="font-bold text-rose-600">{partition?.excluded.dormant.toLocaleString("en-IN")}</span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </Sheet>

              {/* Add one person, or leave some out, on top of "Send to". */}
              <div className="space-y-2.5 rounded-control border border-line p-3" data-testid="campaign-people">
                <label htmlFor="people-q" className="block text-sm font-medium text-ink-2">
                  {isTa ? "சிலரைச் சேர் அல்லது விலக்கு" : "Add or leave out people"}
                </label>
                <input
                  id="people-q"
                  type="search"
                  className="field"
                  autoComplete="off"
                  placeholder={isTa ? "பெயர் அல்லது எண்ணைத் தேடுங்கள்" : "Search a name or number"}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                {shown.length > 0 && (
                  <ul aria-label={isTa ? "தேடல் முடிவுகள்" : "Search results"} className="divide-y divide-line rounded-control border border-line">
                    {shown.map((p) => (
                      <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                        <span className="min-w-0 flex-1 text-sm">
                          <span className="font-medium text-ink">{p.name}</span> <span className="tabular text-muted">+{p.phone}</span>
                        </span>
                        <Button size="sm" variant="secondary" disabled={c.includeIds.includes(p.id)} onClick={() => addPerson(p.id)}>
                          {isTa ? "சேர்" : "Add"}
                        </Button>
                        <Button size="sm" variant="secondary" disabled={c.excludeIds.includes(p.id)} onClick={() => leaveOut([p.id])}>
                          {isTa ? "விலக்கு" : "Leave out"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {fresh && fresh.testIds.length > 0 && (
                  <Button size="sm" variant="secondary" onClick={() => leaveOut(fresh.testIds)}>
                    {isTa ? `சோதனை எண்களை விலக்கு (${fresh.testIds.length})` : `Leave out test numbers (${fresh.testIds.length})`}
                  </Button>
                )}
                {(
                  [
                    ["include", c.includeIds, isTa ? "சேர்த்தவர்கள்" : "Added", "bg-brand-soft text-brand-deep"],
                    ["exclude", c.excludeIds, isTa ? "விலக்கியவர்கள்" : "Left out", "bg-danger-bg text-danger"],
                  ] as const
                ).map(([kind, ids, title, tone]) =>
                  ids.length ? (
                    <div key={kind}>
                      <div className="mb-1 text-xs font-medium text-muted">{title}</div>
                      <ul aria-label={title} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
                        {ids.map((pid) => (
                          <li key={pid}>
                            <span className={cn("inline-flex min-h-8 items-center gap-1 rounded-full py-0.5 pl-3 pr-1 text-sm font-medium", tone)}>
                              {nameOf(pid)}
                              <button
                                type="button"
                                aria-label={isTa ? `${nameOf(pid)} நீக்கு` : `Remove ${nameOf(pid)}`}
                                onClick={() => set(kind === "include" ? { includeIds: c.includeIds.filter((x) => x !== pid) } : { excludeIds: c.excludeIds.filter((x) => x !== pid) })}
                                className="grid size-7 place-items-center rounded-full transition hover:bg-black/5 pointer-coarse:size-9"
                              >
                                <X aria-hidden className="size-3.5 shrink-0" />
                              </button>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null,
                )}
              </div>

              <CheckRow
                label={isTa ? "கடைசி 3 சலுகைகளைத் திறக்காதவர்களை விலக்கு" : "Leave out people who didn't open their last 3 offers"}
                description={
                  isTa
                    ? `இதில் ${fresh?.unread ?? 0} பேர். அவர்களின் கடைசி 3 சலுகைகள் போனைச் சேர்ந்தன, ஒன்றும் திறக்கப்படவில்லை. திறக்காதவர்களுக்கு மீண்டும் அனுப்புவது உங்கள் எண்ணின் தரத்தைக் குறைக்கும். சிலர் read receipt-ஐ அணைத்திருப்பார்கள், அதனால் இது உங்கள் விருப்பம்.`
                    : `${fresh?.unread ?? 0} in this campaign. Their last 3 offers reached the phone and none was opened. Offers to people who never open them lower your number's quality. Some people turn read receipts off, so this is your choice.`
                }
                checked={c.skipUnread}
                onChange={(e) => set({ skipUnread: e.target.checked })}
              />

              <details className="rounded-control border border-line px-3 py-2 text-sm">
                <summary className="flex min-h-10 cursor-pointer items-center font-medium text-ink-2">{isTa ? "யார் தானாக விலக்கப்படுகிறார்கள், ஏன்" : "Who is left out automatically, and why"}</summary>
                <ul className="mt-2 list-disc space-y-1.5 pl-5 text-muted">
                  {(isTa
                    ? [
                        "வாட்ஸ்அப் பெற முடியாதவர்கள் (Meta 131026: வாட்ஸ்அப் இல்லை, பழைய ஆப், அல்லது உங்களைத் தடுத்தவர்கள்): முதல் தோல்விக்குப் பின் எந்தப் பிரச்சாரத்திலும் இல்லை.",
                        "STOP அனுப்பியவர்கள், அல்லது உங்கள் சலுகைகளை அணைத்தவர்கள் (Meta 131050): மீண்டும் சலுகை இல்லை.",
                        "Meta நிறுத்தி வைத்தவர்கள் (131049): ஒருவருக்கு எல்லா வணிகங்களிலிருந்தும் வரும் சலுகைகளை Meta கட்டுப்படுத்துகிறது. 3 நாள் பிரச்சாரங்களில் தவிர்க்கப்படுவார்கள்; 24 மணி நேரத்துக்குப் பின் பிரச்சாரப் பக்கத்தில் நீங்களே ஒருமுறை மீண்டும் அனுப்பலாம்.",
                        "Meta சோதனையில் உள்ளவர்கள் (130472): சலுகைகள் அவர்களைச் சேராது; 3 நாள் தவிர்க்கப்படுவார்கள்.",
                        "செயலற்றவர்கள் (inactive குறிச்சொல்): தோல்விக்குப் பின் நீங்கள் Dormant-க்கு மாற்றியவர்கள்.",
                        "சமீபத்தில் உங்கள் சலுகை பெற்றவர்கள் (கடைசி சலுகைக்குப் பின் இடைவெளி), ஆர்டர் நடந்துகொண்டிருப்பவர்கள், சலுகை வேண்டாம் என்றவர்கள்.",
                        "வாட்ஸ்அப் எண்ணின் 24 மணி நேர வரம்பு முடிந்தால், மீதி அடுத்த நேரத்தில் தானாகச் செல்லும்.",
                      ]
                    : [
                        "Can't receive WhatsApp (Meta 131026: not on WhatsApp, an old app, or they blocked you): left out of every campaign after the first failure.",
                        "Replied STOP, or turned off your offers (Meta 131050): never offered again.",
                        "Held back by Meta (131049): Meta limits how many offers one person gets from all businesses. Campaigns skip them for 3 days; after 24 hours you can send once more from the campaign page.",
                        "In a Meta test (130472): offers don't reach them at all. Skipped for 3 days.",
                        "Dormant (tag inactive): people you moved to Dormant after their messages failed.",
                        "Got an offer from you recently (your gap between offers), have an order in progress, or asked for no offers.",
                        "When the number's 24-hour limit is reached, the rest go out by themselves when it frees up.",
                      ]
                  ).map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              </details>
            </fieldset>
          </div>
        </Card>

        <Card className="card-3d">
          <CardHeader tone="info" icon={<Calendar3D />} title="Schedule" description="Times are in India Standard Time." />
          <div className="space-y-5 p-4 sm:p-5">
            {/* Mode selection buttons */}
            <fieldset>
              <legend className="mb-2 block text-sm font-medium text-ink-2">{tr("Schedule type")}</legend>
              <div role="radiogroup" aria-label={tr("Schedule type")} className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {[
                  { key: "DATE" as const, title: "Calendar date", hint: "Send once on a date", icon: CalendarIcon },
                  { key: "WEEKLY_1" as const, title: "Weekly once", hint: "1 day every week", icon: Repeat },
                  { key: "WEEKLY_2" as const, title: "Weekly twice", hint: "2 days every week", icon: Repeat },
                  { key: "WEEKDAYS" as const, title: "Weekdays", hint: "Mon–Fri (5×/wk)", icon: CalendarDays },
                  { key: "DAILY" as const, title: "Every day", hint: "Daily (7 days/wk)", icon: Clock },
                  { key: "CUSTOM" as const, title: "Custom days", hint: "Pick any days", icon: CalendarRange },
                ].map((m) => {
                  const on = scheduleMode === m.key;
                  const Icon = m.icon;
                  return (
                    <button
                      key={m.key}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => chooseScheduleMode(m.key)}
                      className={cn(
                        "flex min-h-12 flex-col justify-center rounded-control border p-2.5 text-left transition active:scale-[0.98] sm:min-h-14 sm:p-3 pointer-coarse:min-h-14",
                        on
                          ? "border-brand bg-brand-soft text-brand-deep shadow-xs ring-1 ring-brand/30"
                          : "border-line-strong/40 bg-panel text-ink hover:border-line-strong hover:bg-sunken/40",
                      )}
                    >
                      <span className="flex items-center gap-1.5 text-xs font-semibold sm:text-sm">
                        <Icon aria-hidden className="size-3.5 sm:size-4 shrink-0" />
                        <span className="truncate">{tr(m.title)}</span>
                      </span>
                      <span className={cn("mt-0.5 text-2xs leading-tight sm:text-xs", on ? "text-brand-deep" : "text-muted")}>
                        {tr(m.hint)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            {/* If DATE: Show interactive calendar */}
            {scheduleMode === "DATE" && (
              <div className="space-y-2">
                <label className="block text-sm font-medium text-ink-2">{tr("Pick date from calendar")}</label>
                <CalendarPicker
                  value={c.runDate}
                  onChange={(runDate) => set({ runDate })}
                />
              </div>
            )}

            {/* If WEEKLY_1: Pick 1 day */}
            {scheduleMode === "WEEKLY_1" && (
              <fieldset className="space-y-2">
                <legend className="flex w-full items-baseline justify-between gap-2 text-sm font-medium text-ink-2">
                  <span>{tr("Day to send each week")}</span>
                  <span className="text-xs font-normal text-muted">{tr("Pick 1 day")}</span>
                </legend>
                <div className="grid grid-cols-7 gap-0.5 sm:flex sm:flex-wrap sm:gap-2">
                  {DAYS.map((d, i) => {
                    const on = c.daysOfWeek.includes(i);
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        onClick={() => set({ daysOfWeek: [i] })}
                        className={cn(
                          "flex h-11 min-w-0 items-center justify-center rounded-control border px-0.5 text-xs font-medium transition active:scale-95 sm:w-12 sm:flex-none pointer-coarse:min-h-11",
                          on ? "border-brand bg-brand text-on-brand shadow-xs font-semibold" : "border-line-strong/50 bg-panel text-ink-2 hover:border-line-strong",
                        )}
                      >
                        {dayName(i, isTa)}
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-muted">
                  {isTa ? (
                    <>ஒவ்வொரு வாரமும் <b>{c.daysOfWeek.length ? dayName(c.daysOfWeek[0], true) : "தேர்வு செய்த நாள்"}</b> அன்று ஒருமுறை அனுப்பும்.</>
                  ) : (
                    <>Sends once every week on <b>{c.daysOfWeek.length ? DAYS[c.daysOfWeek[0]] : "selected day"}</b>.</>
                  )}
                </p>
              </fieldset>
            )}

            {/* If WEEKLY_2: Pick 2 days */}
            {scheduleMode === "WEEKLY_2" && (
              <fieldset className="space-y-3">
                <legend className="flex w-full items-baseline justify-between gap-2 text-sm font-medium text-ink-2">
                  <span>{tr("Days to send each week")}</span>
                  <span className="text-xs font-normal text-muted">{isTa ? `2-ல் ${c.daysOfWeek.length} தேர்வு` : `${c.daysOfWeek.length} of 2 selected`}</span>
                </legend>
                {/* Quick pair presets */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted mr-1">{tr("Popular pairs:")}</span>
                  {WEEKLY_PAIRS.map((p) => {
                    const activePair = c.daysOfWeek.length === 2 && c.daysOfWeek.includes(p.days[0]) && c.daysOfWeek.includes(p.days[1]);
                    return (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => set({ daysOfWeek: [...p.days] })}
                        className={cn(
                          "min-h-10 rounded-full border px-3 py-1 text-xs font-medium transition active:scale-95 sm:min-h-8 sm:px-2.5 sm:pointer-coarse:min-h-10",
                          activePair
                            ? "border-brand bg-brand text-on-brand shadow-xs"
                            : "border-line bg-sunken/60 text-ink-2 hover:border-line-strong",
                        )}
                      >
                        {tr(p.label)}
                      </button>
                    );
                  })}
                </div>
                {/* 7 day buttons */}
                <div className="grid grid-cols-7 gap-0.5 sm:flex sm:flex-wrap sm:gap-2">
                  {DAYS.map((d, i) => {
                    const on = c.daysOfWeek.includes(i);
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          if (on) {
                            set({ daysOfWeek: c.daysOfWeek.filter((x) => x !== i) });
                          } else if (c.daysOfWeek.length < 2) {
                            set({ daysOfWeek: [...c.daysOfWeek, i].sort() });
                          } else {
                            // Replace first day with new day
                            set({ daysOfWeek: [c.daysOfWeek[1], i].sort() });
                          }
                        }}
                        className={cn(
                          "flex h-11 min-w-0 items-center justify-center rounded-control border px-0.5 text-xs font-medium transition active:scale-95 sm:w-12 sm:flex-none pointer-coarse:min-h-11",
                          on ? "border-brand bg-brand text-on-brand shadow-xs font-semibold" : "border-line-strong/50 bg-panel text-ink-2 hover:border-line-strong",
                        )}
                      >
                        {dayName(i, isTa)}
                      </button>
                    );
                  })}
                </div>
                {c.daysOfWeek.length < 2 ? (
                  <p className="text-xs text-warning">{tr("Pick 1 more day to make 2 days per week.")}</p>
                ) : (
                  <p className="text-xs text-muted">
                    {isTa ? (
                      <>வாரம் இருமுறை <b>{dayName(c.daysOfWeek[0], true)}</b> மற்றும் <b>{dayName(c.daysOfWeek[1], true)}</b> அன்று அனுப்பும்.</>
                    ) : (
                      <>Sends twice a week on <b>{DAYS[c.daysOfWeek[0]]}</b> and <b>{DAYS[c.daysOfWeek[1]]}</b>.</>
                    )}
                  </p>
                )}
              </fieldset>
            )}

            {/* If WEEKDAYS: Mon-Fri */}
            {scheduleMode === "WEEKDAYS" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-sm font-medium text-ink-2">
                  <span>{tr("Every weekday")}</span>
                  <span className="text-xs font-normal text-muted">{tr("5 days per week")}</span>
                </div>
                <div className="grid grid-cols-7 gap-0.5 sm:flex sm:flex-wrap sm:gap-2">
                  {DAYS.map((d, i) => {
                    const on = i >= 1 && i <= 5;
                    return (
                      <div
                        key={d}
                        className={cn(
                          "flex h-11 min-w-0 items-center justify-center rounded-control border px-0.5 text-xs font-medium sm:w-12 sm:flex-none",
                          on ? "border-brand bg-brand text-on-brand shadow-xs font-semibold" : "border-line bg-sunken text-muted/50 opacity-60",
                        )}
                      >
                        {dayName(i, isTa)}
                      </div>
                    );
                  })}
                </div>
                <p className="text-xs text-muted">{tr("Sends Monday through Friday (skips weekends).")}</p>
              </div>
            )}

            {/* If DAILY: All 7 days */}
            {scheduleMode === "DAILY" && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-sm font-medium text-ink-2">
                  <span>{tr("Every day")}</span>
                  <span className="text-xs font-normal text-muted">{tr("7 days per week")}</span>
                </div>
                <div className="grid grid-cols-7 gap-0.5 sm:flex sm:flex-wrap sm:gap-2">
                  {DAYS.map((d, i) => (
                    <div
                      key={d}
                      className="flex h-11 min-w-0 items-center justify-center rounded-control border border-brand bg-brand text-on-brand shadow-xs px-0.5 text-xs font-semibold sm:w-12 sm:flex-none"
                    >
                      {dayName(i, isTa)}
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted">{tr("Sends every day, Sunday through Saturday.")}</p>
              </div>
            )}

            {/* If CUSTOM: Toggle any days */}
            {scheduleMode === "CUSTOM" && (
              <fieldset className="space-y-2">
                <legend className="flex w-full items-baseline justify-between gap-2 text-sm font-medium text-ink-2">
                  <span>{tr("Custom days")}</span>
                  <span className="text-xs font-normal text-muted">{isTa ? `வாரம் ${c.daysOfWeek.length}` : `${c.daysOfWeek.length} per week`}</span>
                </legend>
                <div className="grid grid-cols-7 gap-0.5 sm:flex sm:flex-wrap sm:gap-2">
                  {DAYS.map((d, i) => {
                    const on = c.daysOfWeek.includes(i);
                    return (
                      <button
                        key={d}
                        type="button"
                        aria-pressed={on}
                        onClick={() => set({ daysOfWeek: on ? c.daysOfWeek.filter((x) => x !== i) : [...c.daysOfWeek, i].sort() })}
                        className={cn(
                          "flex h-11 min-w-0 items-center justify-center rounded-control border px-0.5 text-xs font-medium transition active:scale-95 sm:w-12 sm:flex-none pointer-coarse:min-h-11",
                          on ? "border-brand bg-brand text-on-brand shadow-xs font-semibold" : "border-line-strong/50 bg-panel text-ink-2 hover:border-line-strong",
                        )}
                      >
                        {dayName(i, isTa)}
                      </button>
                    );
                  })}
                </div>
                <p className="text-xs text-muted">
                  {c.daysOfWeek.length === 0
                    ? tr("Pick at least one day.")
                    : isTa
                      ? `${c.daysOfWeek.map((d) => dayName(d, true)).join(", ")} அன்று அனுப்பும் (வாரம் ${c.daysOfWeek.length} முறை).`
                      : `Sends on ${c.daysOfWeek.map((d) => DAYS[d]).join(", ")} (${c.daysOfWeek.length}× per week).`}
                </p>
              </fieldset>
            )}

            {/* Start Time section */}
            <div className="space-y-2.5 border-t border-line/60 pt-4">
              <div className="flex items-center justify-between">
                <label htmlFor="time" className="text-sm font-medium text-ink-2">{tr("Start time (IST)")}</label>
                <span className="text-xs text-muted">{tr("India Standard Time")}</span>
              </div>
              {/* Quick time chips */}
              <div className="flex flex-wrap gap-1.5">
                {TIME_PRESETS.map((tp) => {
                  const on = c.sendTime === tp.time;
                  return (
                    <button
                      key={tp.time}
                      type="button"
                      onClick={() => set({ sendTime: tp.time })}
                      className={cn(
                        "min-h-10 rounded-full border px-3 py-1 text-xs font-medium transition active:scale-95 sm:min-h-8 sm:px-2.5 sm:pointer-coarse:min-h-10",
                        on
                          ? "border-brand bg-brand text-on-brand shadow-xs"
                          : "border-line bg-sunken/60 text-ink-2 hover:border-line-strong",
                      )}
                    >
                      {tr(tp.label)} ({tp.hint})
                    </button>
                  );
                })}
              </div>
              <div className="max-w-xs">
                <input
                  id="time"
                  type="time"
                  className="field tabular"
                  value={c.sendTime}
                  onChange={(e) => set({ sendTime: e.target.value })}
                />
              </div>
            </div>

            {/* Schedule Live Preview Banner */}
            <div className="flex items-center gap-2.5 rounded-control bg-brand-soft/70 px-3.5 py-2.5 text-xs text-brand-deep border border-brand/20">
              <Clock aria-hidden className="size-4 shrink-0 text-brand" />
              <div className="min-w-0">
                <span className="font-semibold">{tr("Schedule summary:")} </span>
                <span>{describeScheduleSummary(c.scheduleType, c.daysOfWeek, c.sendTime, c.runDate, isTa)}</span>
              </div>
            </div>

            {/* Validation warning if past date/time chosen */}
            {isPastTimeToday && (
              <Callout tone="warning">
                {isTa
                  ? `இன்று ${c.sendTime} நேரம் ஏற்கனவே கடந்துவிட்டது. பிந்தைய நேரத்தையோ நாளையையோ தேர்வு செய்யவும்.`
                  : `The time ${c.sendTime} has already passed for today. Please choose a later time or select tomorrow.`}
              </Callout>
            )}
          </div>
        </Card>

        <Card className="card-3d">
          <CardHeader tone="brand" icon={<Gauge3D />} title="Pacing" description="Send in small batches so your number keeps a good quality rating with Meta." />
          <div className="space-y-5 p-4 sm:p-5">
            <div role="group" aria-label="Pace presets" className="grid gap-2 min-[420px]:grid-cols-3 sm:flex sm:flex-wrap">
              {PRESETS.map((p) => {
                const on = c.batchSize === p.batch && c.intervalMinutes === p.interval;
                return (
                  <button
                    key={p.label}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set({ batchSize: p.batch, intervalMinutes: p.interval })}
                    className={cn(
                      "flex min-h-11 items-baseline justify-between gap-2 rounded-control border px-3 py-2 text-left text-xs transition active:scale-[0.98] min-[420px]:block",
                      on ? "border-brand bg-brand-soft text-brand-deep" : "border-line-strong/50 bg-panel hover:border-line-strong",
                    )}
                  >
                    <span className="block text-sm font-medium">{tr(p.label)}</span>
                    <span className={on ? "text-brand-deep" : "text-muted"}>
                      {isTa ? `${p.interval} நிமிடத்துக்கு ${p.batch}` : `${p.batch} every ${p.interval} min`}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field id="batch" label="Customers per batch" hint="1–1,000">
                <input type="number" inputMode="numeric" min={1} max={1000} className="field tabular" value={c.batchSize || ""} onChange={(e) => set({ batchSize: Number(e.target.value) })} />
              </Field>
              <Field id="interval" label="Wait between batches" hint="minutes">
                <input type="number" inputMode="numeric" min={1} max={1440} className="field tabular" value={c.intervalMinutes || ""} onChange={(e) => set({ intervalMinutes: Number(e.target.value) })} />
              </Field>
            </div>
            {c.intervalMinutes > 0 && c.intervalMinutes < SCHEDULER_TICK_MINUTES && (
              <Callout tone="warning">
                {isTa
                  ? `தொகுதிகள் அதிகபட்சம் ${SCHEDULER_TICK_MINUTES} நிமிடத்துக்கு ஒருமுறை செல்லும், எனவே ${c.intervalMinutes} நிமிடம் ${SCHEDULER_TICK_MINUTES} ஆகவே செயல்படும். வேகமாக அனுப்ப, தொகுதி அளவை உயர்த்துங்கள்.`
                  : `Batches go out at most once every ${SCHEDULER_TICK_MINUTES} minutes, so ${c.intervalMinutes} min works as ${SCHEDULER_TICK_MINUTES}. For a faster pace, raise the batch size instead.`}
              </Callout>
            )}
          </div>
        </Card>
      </div>

      <aside aria-label={isTa ? "சுருக்கம்" : "Summary"} className="min-w-0 space-y-4 lg:sticky lg:top-8">
        <Card className="card-3d overflow-hidden">
          <div className="surface-dark bg-night p-5 text-white">
            <p className="text-xs font-semibold uppercase tracking-wider text-white/70">{tr("Each send")}</p>
            <p className="tabular mt-2 text-3xl font-semibold">
              {sizeKnown ? size.toLocaleString("en-IN") : "…"} <span className="text-base font-normal text-white/75">{tr(size === 1 ? "customer" : "customers")}</span>
            </p>
            {recoveryPlan && isMarketing && recoveryPlan.preview.counts.part2Count > 0 && (
              <p className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-sky-400/20 px-2.5 py-0.5 text-xs font-medium text-sky-200">
                <span>+ {recoveryPlan.preview.counts.part2Count.toLocaleString("en-IN")} {isTa ? "பகுதி 2 வரைவு" : "in Part 2 Draft"}</span>
              </p>
            )}
            {recoveryPlan && isMarketing && recoveryPlan.preview.estimates.costNowInr > 0 && (
              <p className="mt-1 text-xs text-white/75 tabular">
                {isTa
                  ? `மதிப்பிடப்பட்ட Meta செலவு: ₹${recoveryPlan.preview.estimates.costNowInr.toLocaleString("en-IN")} (GST உட்பட)`
                  : `Est. Meta charge: ₹${recoveryPlan.preview.estimates.costNowInr.toLocaleString("en-IN")} (incl. GST)`}
              </p>
            )}
            {!recoveryPlan && partition && isMarketing && (canonicalDeferredCooldown > 0 || canonicalDeferredFreq > 0) && cohortStrategy !== "DEFER_ALL" && (
              <p className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-amber-400/20 px-2.5 py-0.5 text-xs font-medium text-amber-200">
                <span>
                  + {(canonicalDeferredCooldown + canonicalDeferredFreq).toLocaleString("en-IN")}{" "}
                  {canonicalDeferredFreq > 0 && canonicalDeferredCooldown === 0
                    ? isTa ? "1/24h–3/7d பாதுகாப்பில்" : "in 1/24h–3/7d cap"
                    : isTa ? `${gapHours}h கூல்டவுன் / வரம்பில்` : `in ${gapHours}h cooldown / cap`}
                </span>
                <span className="opacity-75">
                  ({cohortStrategy === "SPLIT_CHILD_DRAFT" && canonicalDeferredCooldown > 0 ? (isTa ? "Part 2 டிராஃப்ட்" : "Part 2 draft") : (isTa ? "தவிர்க்கப்பட்டது" : "protected")})
                </span>
              </p>
            )}
            <p className="mt-1 text-sm text-white/80">
              {!sizeKnown
                ? tr("Counting customers…")
                : !size
                  ? tr("No customers match yet")
                  : isTa
                    ? `${batches} தொகுதி · ${days > 1 ? `சுமார் ${days} நாட்களில்` : formatMinutes(mins, true)} முடியும்`
                    : <>{batches} batch{batches === 1 ? "" : "es"} · {days > 1 ? `done in about ${days} days` : mins < 1 ? "all at once" : `done in ${formatMinutes(mins)}`}</>}
            </p>
            {days > 1 && sender?.dailyLimit && (
              <p className="mt-2 rounded-control bg-white/10 px-2.5 py-1.5 text-xs text-white/85">
                {isTa
                  ? `${sender.label.split(" · ")[0]} நாளுக்கு ${sender.dailyLimit.toLocaleString("en-IN")} பேருக்கு அனுப்ப முடியும்; அனைவரையும் அடையும் வரை இந்த அனுப்புதல் ஒவ்வொரு நாளும் தானாகத் தொடரும்.`
                  : `${sender.label.split(" · ")[0]} can message ${sender.dailyLimit.toLocaleString("en-IN")} people a day, so this send continues automatically each day until everyone is reached.`}
              </p>
            )}
            {sender?.quality === "RED" && (
              <p className="mt-2 rounded-control bg-white/10 px-2.5 py-1.5 text-xs text-danger-on-dark">
                {isTa ? "இந்த எண்ணின் தரம் குறைவு. Meta மதிப்பீட்டை உயர்த்தும் வரை அனுப்புதல் நிறுத்தப்பட்டிருக்கும்." : "This number's quality is low. Sends stay paused until Meta rates it higher."}
              </p>
            )}
          </div>
          <ul className="space-y-3 p-5 text-sm">
            <li className="flex gap-3">
              <Users aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
              {isTa ? `ஒரே நேரத்தில் ${c.batchSize || 0} வாடிக்கையாளர்கள்` : `${c.batchSize || 0} customers at a time`}
            </li>
            <li className="flex gap-3">
              <Gauge aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
              {isTa
                ? `பிறகு ${effectiveInterval(c.intervalMinutes || 0)} நிமிடம் காத்திருக்கும்`
                : `then waits ${effectiveInterval(c.intervalMinutes || 0)} minute${effectiveInterval(c.intervalMinutes || 0) === 1 ? "" : "s"}`}
            </li>
            <li className="flex gap-3">
              <Clock aria-hidden className="mt-0.5 size-4 shrink-0 text-muted" />
              <span className="tabular">
                {c.sendTime} → {isTa ? "சுமார்" : "about"} {endLabel}
                {endNextDay && (isTa ? " (மறுநாள்)" : " (next day)")}
              </span>
            </li>
          </ul>
          {perWeek > 0 && sizeKnown && (
            <p className="border-t border-line px-5 py-3 text-xs text-muted">
              {isTa ? (
                <>வாரம் {perWeek} முறை ≈ வாரத்துக்கு <b className="text-ink">{(size * perWeek).toLocaleString("en-IN")}</b> செய்திகள்.</>
              ) : (
                <>{perWeek}× a week ≈ <b className="text-ink">{(size * perWeek).toLocaleString("en-IN")}</b> messages weekly.</>
              )}
            </p>
          )}
          <div className="border-t border-line px-5 py-3 text-xs text-muted">
            <p className="font-semibold text-ink">{tr("Schedule")}</p>
            <p className="mt-0.5">{describeScheduleSummary(c.scheduleType, c.daysOfWeek, c.sendTime, c.runDate, isTa)}</p>
          </div>
        </Card>

        <Card className="card-3d px-4 py-1">
          <CheckRow label="Campaign active" description="Paused campaigns keep their settings but don't send." checked={c.active} onChange={(e) => set({ active: e.target.checked })} />
        </Card>

        <div className="hidden lg:block">
          <Button className="w-full" loading={pending} disabled={isBlockedByQuality} onClick={save}>
            {id ? "Save changes" : "Create campaign"}
          </Button>
          {isBlockedByQuality && (
            <p className="mt-2 text-center text-xs font-semibold text-danger">
              {isTa ? "எண் தரம் RED: மார்க்கெட்டிங் பிரச்சாரம் முடக்கப்பட்டுள்ளது" : "Quality RED: Marketing campaign is blocked"}
            </p>
          )}
        </div>
        {id && <p className="text-center text-xs text-muted">{tr("Pacing changes also apply to a run that is already sending, from its next batch.")}</p>}
      </aside>
      <MobileActionBar>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="tabular truncate text-sm font-semibold">{sizeKnown ? `${size.toLocaleString("en-IN")} ${tr(size === 1 ? "customer" : "customers")}` : tr("Counting…")}</p>
          <p className="truncate text-xs text-muted">
            {!sizeKnown
              ? isTa
                ? `${describeTags(pick, tagLabel)} குறிச்சொல்`
                : `Tagged ${describeTags(pick, tagLabel)}`
              : !size
                ? tr("No customers match yet")
                : isTa
                  ? `${batches} தொகுதி · ${days > 1 ? `சுமார் ${days} நாட்கள்` : mins < 1 ? "ஒரே நேரத்தில்" : `${formatMinutes(mins, true)}-ல் முடியும்`}`
                  : `${batches} batch${batches === 1 ? "" : "es"} · ${days > 1 ? `about ${days} days` : mins < 1 ? "all at once" : `done in ${formatMinutes(mins)}`}`}
          </p>
        </div>
        <Button className="!flex-none shrink-0 px-6" loading={pending} disabled={isBlockedByQuality} onClick={save}>
          {id ? "Save" : "Create"}
        </Button>
      </MobileActionBar>
    </div>
  );
}
