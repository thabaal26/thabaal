"use client";

import { Bold, Braces, Eye, ImageIcon, Italic, Plus, Send, Sparkles, Strikethrough, Trash2, TriangleAlert, Upload } from "@/components/icons";
import { Messages3D, Send3D, Sparkles3D, Target3D, Template3D, Users3D } from "@/components/icons-3d";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";
import { MobileActionBar } from "@/components/mobile-action-bar";
import { Sheet } from "@/components/sheet";
import { safeAction, toastResult } from "@/components/toast";
import { ScrollReveal, StaggerGroup, StaggerItem } from "@/components/motion";
import { Badge, Button, Callout, Card, CardHeader, CheckRow, Field, Label, Segmented, Spinner, StatusBadge } from "@/components/ui";
import { buttonClass } from "@/components/ui-classes";
import { PhoneFrame, WhatsAppBubble } from "@/components/whatsapp-preview";
import { cn } from "@/lib/cn";
import { shrinkImage } from "@/lib/shrink-image";
import { ANY_IMAGE_ACCEPT, isImageFileCandidate, MAX_UPLOAD_BYTES } from "@/lib/image-upload";
import {
  CATEGORY_INFO,
  decodeVarSource,
  DEFAULT_PERSONALISATION_OPTIONS,
  encodeVarSource,
  LANGUAGES,
  placeholders,
  renderFor,
  SAMPLE_CUSTOMER,
  validateDraft,
  type Category,
  type CustomerLike,
  type PersonalisationOption,
  type TemplateButton,
  type TemplateDraft,
  type VarSource,
} from "@/lib/template";
import { Picker } from "@/components/picker";
import { useTr } from "@/lib/i18n/context";
import { generateAiTemplateAction } from "../actions/ai";
import { saveTemplate, sendTestMessage } from "../actions/templates";

const STARTERS: Record<Category, Partial<TemplateDraft>> = {
  MARKETING: {
    headerType: "TEXT",
    headerText: "This week's special ☕",
    body: "Hi {{1}}, enjoy *{{2}}* on your next visit. Show this message at the counter before Sunday.",
    footer: "Reply STOP to unsubscribe",
    buttons: [{ type: "QUICK_REPLY", text: "Interested" }],
    variables: { "1": { source: "first_name" }, "2": { source: "static", value: "20% off" } },
  },
  UTILITY: {
    headerType: "NONE",
    body: "Hi {{1}}, your order is confirmed and will be ready for pickup at {{2}}. Thank you!",
    footer: "",
    buttons: [],
    variables: { "1": { source: "first_name" }, "2": { source: "static", value: "5:30 PM" } },
  },
  AUTHENTICATION: { codeExpiryMins: 10, securityNote: true, buttons: [{ type: "COPY_CODE", text: "Copy code" }] },
};

export function TemplateEditor({
  id,
  initial,
  status,
  statusReason,
  businessName,
  accounts = [],
  previewFor = SAMPLE_CUSTOMER,
  personalisationOptions = DEFAULT_PERSONALISATION_OPTIONS,
}: {
  id: string | null;
  initial: TemplateDraft;
  status?: string;
  statusReason?: string | null;
  businessName: string;
  /** The client's WhatsApp Business Accounts; a new template picks one when there are several. */
  accounts?: { id: string; label: string }[];
  /** A real customer of the business to preview for (lib/preview-customer.ts). */
  previewFor?: CustomerLike;
  /** Tenant-specific customer & uploaded Excel column choices ("What fills {{n}}"). */
  personalisationOptions?: PersonalisationOption[];
}) {
  const { tr, isTa } = useTr();
  const [t, setT] = useState<TemplateDraft>(initial);
  const [pending, start] = useTransition();
  const [testPhone, setTestPhone] = useState("");
  const [testing, startTest] = useTransition();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiTip, setAiTip] = useState<string | null>(null);
  const [aiScore, setAiScore] = useState<number | null>(null);
  const [aiGenerating, startAi] = useTransition();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const router = useRouter();
  const locked = Boolean(id);
  const auth = t.category === "AUTHENTICATION";

  const set = (patch: Partial<TemplateDraft>) => setT((s) => ({ ...s, ...patch }));

  function runAiTemplate(mode: "generate" | "optimize_utility" | "translate_tamil") {
    startAi(async () => {
      const res = await generateAiTemplateAction({
        prompt: aiPrompt.trim() || t.body || "New festive collection launch",
        category: t.category === "UTILITY" ? "UTILITY" : "MARKETING",
        language: mode === "translate_tamil" ? "ta" : t.language,
        businessName,
        currentBody: t.body,
        mode,
      });
      if (res.ok && res.data) {
        const d = res.data;
        set({
          ...(locked ? {} : { name: d.name || t.name, category: d.category }),
          ...(locked ? {} : mode === "translate_tamil" ? { language: "ta" } : {}),
          headerType: t.headerType === "IMAGE" ? "IMAGE" : d.headerType,
          headerText: d.headerText ?? "",
          body: d.body,
          footer: d.footer ?? "",
          buttons: d.buttons?.length ? d.buttons : t.buttons,
          variables: d.variables ?? t.variables,
        });
        setAiTip(d.costTip);
        setAiScore(d.approvalScore);
        toastResult({ ok: true, message: "AI template applied! Review the preview on the right." });
      } else {
        toastResult({ ok: false, message: res.message ?? "AI generation failed." });
      }
    });
  }

  // Header image goes straight from the browser to Vercel Blob; its public link fills the field.
  const [uploading, setUploading] = useState(false);
  async function uploadImage(file?: File) {
    if (!file) return;
    if (!isImageFileCandidate(file)) {
      return toastResult({ ok: false, message: "Please select an image file (JPG, JPEG, PNG, WebP, GIF, etc.)." });
    }
    setUploading(true);
    const timeout = AbortSignal.timeout(60_000);
    try {
      const prepared = await shrinkImage(file, { forceMetaCompatible: true });
      if (prepared.size > MAX_UPLOAD_BYTES) {
        return toastResult({ ok: false, message: "That image is still over 4 MB after resizing. Use a smaller image." });
      }
      const res = await fetch(`/api/upload?filename=${encodeURIComponent(prepared.name)}`, {
        method: "POST",
        headers: { "Content-Type": prepared.type || "image/jpeg" },
        body: prepared,
        signal: timeout,
      });
      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !data.url) throw new Error(data.error ?? `Server returned ${res.status}`);
      set({ headerMediaUrl: data.url });
      toastResult({ ok: true, message: "Image uploaded. Save the template to keep it." });
    } catch (e) {
      console.error("Image upload failed", e);
      const message = timeout.aborted ? "Upload timed out. Try again, or paste an image link instead." : `Upload failed: ${e instanceof Error ? e.message : String(e)}`;
      toastResult({ ok: false, message });
    } finally {
      setUploading(false);
    }
  }
  const errors = useMemo(() => validateDraft(t), [t]);
  const preview = renderFor(t, previewFor);
  const bodyVars = placeholders(t.body);
  const headerVar = t.headerType === "TEXT" && placeholders(t.headerText).length > 0;

  function wrap(mark: string) {
    const el = bodyRef.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b } = el;
    const sel = t.body.slice(a, b) || "text";
    set({ body: t.body.slice(0, a) + mark + sel + mark + t.body.slice(b) });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(a + mark.length, a + mark.length + sel.length);
    });
  }

  function insertVariable() {
    const el = bodyRef.current;
    const n = (bodyVars.at(-1) ?? 0) + 1;
    const pos = el?.selectionStart ?? t.body.length;
    set({
      body: t.body.slice(0, pos) + `{{${n}}}` + t.body.slice(pos),
      variables: { ...t.variables, [String(n)]: t.variables[String(n)] ?? { source: n === 1 ? "first_name" : "static" } },
    });
  }

  function setVar(key: string, v: VarSource) {
    set({ variables: { ...t.variables, [key]: v } });
  }

  function setButton(i: number, patch: Partial<TemplateButton>) {
    set({ buttons: t.buttons.map((b, j) => (j === i ? { ...b, ...patch } : b)) });
  }

  function chooseCategory(c: Category) {
    if (locked) return;
    const pristine = !t.body.trim() || Object.values(STARTERS).some((s) => s.body === t.body);
    set({ category: c, ...(pristine ? { headerText: "", footer: "", ...STARTERS[c] } : {}) });
  }

  function save() {
    if (pending) return;
    start(async () => {
      const r = await safeAction(() => saveTemplate(id, t));
      toastResult(r);
      if (r.ok || r.id) {
        router.push(r.id && !id ? `/dashboard/templates/${r.id}` : "/dashboard/templates");
        router.refresh();
      }
    });
  }

  return (
    // Form and preview side by side only when the form still has room (with the menu open, from 1280px);
    // the form's own rows follow the form's width (container queries), not the screen's.
    <StaggerGroup className="grid items-start gap-4 sm:gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] 2xl:grid-cols-[minmax(0,1fr)_24rem]">
      <StaggerItem className="@container min-w-0 space-y-4 sm:space-y-6">
        {status && (status === "REJECTED" || statusReason) && (
          <Callout tone="danger" role="alert" icon={<TriangleAlert />} title={status === "REJECTED" ? "Meta rejected this template" : "Meta returned an error"}>
            {statusReason && <p>{statusReason}</p>}
            <p className="mt-1">{tr("Edit the content below and save to resubmit.")}</p>
          </Callout>
        )}

        <Card className="card-3d">
          <CardHeader tone="brand" icon={<Template3D />} title="Basics" description={locked ? "Meta doesn't allow the name, language or category to change after submission." : "Meta reviews every template before it can be sent."} />
          <div className="space-y-5 p-4 sm:p-5">
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium text-ink-2">{tr("Category")}</legend>
              <div role="radiogroup" aria-label={tr("Category")} className="grid gap-2 @lg:grid-cols-3">
                {(Object.keys(CATEGORY_INFO) as Category[]).map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={t.category === c}
                    disabled={locked && c !== t.category}
                    title={locked && c !== t.category ? "Meta doesn't allow the category to change after submission" : undefined}
                    onClick={() => chooseCategory(c)}
                    className={cn(
                      "rounded-control border p-3 text-left transition active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50",
                      t.category === c ? "border-brand bg-brand-soft" : "border-line-strong/50 bg-panel hover:border-line-strong",
                    )}
                  >
                    <p className={cn("text-sm font-medium", t.category === c ? "text-brand-deep" : "text-ink")}>{tr(CATEGORY_INFO[c].label)}</p>
                    <p className={cn("mt-0.5 text-xs", t.category === c ? "text-brand-deep" : "text-muted")}>{tr(CATEGORY_INFO[c].hint)}</p>
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="grid gap-4 @md:grid-cols-[minmax(0,1fr)_13rem]">
              {accounts.length > 1 && (
                <div className="sm:col-span-2">
                  <Label htmlFor="waba" hint="approved per WhatsApp account">WhatsApp account</Label>
                  <Picker
                    id="waba"
                    title="WhatsApp account"
                    value={t.businessAccountId ?? accounts[0].id}
                    disabled={locked}
                    onChange={(businessAccountId) => set({ businessAccountId })}
                    options={accounts.map((a) => ({ value: a.id, label: a.label }))}
                  />
                  <p className="mt-1.5 text-xs text-muted">
                    {isTa
                      ? "Meta ஒவ்வொரு WhatsApp account (WABA)-க்கும் தனித்தனியே approval வழங்குகிறது. ஒரே account-க்குள் உள்ள எல்லா எண்களும் இந்த டெம்ப்ளேட்டைப் பகிரலாம்."
                      : "Meta approves templates per WhatsApp account (WABA). All numbers inside the selected account automatically share this template."}
                  </p>
                </div>
              )}
              <div>
                <Label htmlFor="name" hint="lowercase_with_underscores">Template name</Label>
                <input
                  id="name"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="field font-mono"
                  value={t.name}
                  disabled={locked}
                  placeholder="weekend_offer"
                  onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[\s-]+/g, "_").replace(/[^a-z0-9_]/g, "") })}
                />
              </div>
              <div>
                <Label htmlFor="lang">Language</Label>
                <Picker
                  id="lang"
                  title="Language"
                  value={t.language}
                  disabled={locked}
                  onChange={(language) => set({ language })}
                  options={[
                    ...LANGUAGES.map((l) => ({ value: l.code, label: l.label, hint: l.code })),
                    ...(LANGUAGES.some((l) => l.code === t.language) ? [] : [{ value: t.language, label: t.language }]),
                  ]}
                />
              </div>
            </div>
          </div>
        </Card>

        {auth ? (
          <Card className="card-3d">
            <CardHeader tone="info" icon={<Send3D />} title="Passcode message" description="Meta writes the text for authentication templates. You choose these options." />
            <div className="space-y-4 p-4 sm:p-5">
              <CheckRow label={<>Add &ldquo;For your security, do not share this code.&rdquo;</>} checked={t.securityNote} onChange={(e) => set({ securityNote: e.target.checked })} />
              <div className="grid gap-4 @md:grid-cols-2">
                <Field id="exp" label="Code expires after (minutes)" hint="1–90, optional">
                  <input type="number" inputMode="numeric" min={1} max={90} className="field tabular" value={t.codeExpiryMins ?? ""} onChange={(e) => set({ codeExpiryMins: e.target.value ? Number(e.target.value) : null })} />
                </Field>
                <Field id="copy" label="Copy button label">
                  <input className="field" maxLength={25} value={t.buttons[0]?.text ?? "Copy code"} onChange={(e) => set({ buttons: [{ type: "COPY_CODE", text: e.target.value }] })} />
                </Field>
              </div>
              <p className="rounded-control bg-sunken p-3 text-xs text-muted">{tr("Authentication templates are sent by your website or app during login, so they can't be used in campaigns.")}</p>
            </div>
          </Card>
        ) : (
          <>
            <Card className="card-3d border-brand/30 bg-brand-soft/15">
              <CardHeader
                tone="brand"
                icon={<Sparkles3D />}
                title="Free AI Template Writer & Meta Cost Optimizer"
                description="Generate a high-converting template, translate to Tamil, or rewrite into a ₹0.115 Utility template (7.5× cheaper than ₹0.8631 Marketing)."
                action={
                  aiScore ? (
                    <Badge tone="green" dot>
                      {aiScore}% Meta approval score
                    </Badge>
                  ) : (
                    <Badge tone="gray">Free AI · ₹0/mo</Badge>
                  )
                }
              />
              <div className="space-y-3 p-3.5 sm:p-5">
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    className="field flex-1 text-sm"
                    placeholder={isTa ? "உங்கள் செய்தியை விவரியுங்கள் (உ.தா. தீபாவளி சலுகை, அல்லது ஆர்டர் அனுப்பப்பட்டது)…" : "Describe your message (e.g. a Deepavali offer, or an order dispatched update)…"}
                    value={aiPrompt}
                    onChange={(e) => setAiPrompt(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        runAiTemplate("generate");
                      }
                    }}
                  />
                  <Button type="button" size="md" loading={aiGenerating} onClick={() => runAiTemplate("generate")}>
                    <Sparkles aria-hidden className="size-4 shrink-0" /> Generate Draft
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={aiGenerating}
                    onClick={() => runAiTemplate("optimize_utility")}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1 text-xs font-medium text-ink transition hover:border-brand hover:text-brand-deep disabled:opacity-50 sm:min-h-7 sm:px-2.5"
                  >
                    {tr("💡 Convert to ₹0.115 Utility (Save 86%)")}
                  </button>
                  <button
                    type="button"
                    disabled={aiGenerating}
                    onClick={() => runAiTemplate("translate_tamil")}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1 text-xs font-medium text-ink transition hover:border-brand hover:text-brand-deep disabled:opacity-50 sm:min-h-7 sm:px-2.5"
                  >
                    {tr("🇮🇳 Translate to Tamil (தமிழ்)")}
                  </button>
                </div>

                {aiTip && (
                  <p className="rounded-control border border-brand/25 bg-panel/90 px-3 py-2 text-xs text-ink-2">
                    <b className="font-semibold text-brand-deep">{tr("AI Meta Compliance & Cost Tip:")}</b> {aiTip}
                  </p>
                )}
              </div>
            </Card>

            <Card className="card-3d">
              <CardHeader tone="brand" icon={<Messages3D />} title="Content" />
              <div className="space-y-5 p-4 sm:p-5">
                <div>
                  <p id="header-label" className="mb-1.5 text-sm font-medium text-ink-2">{tr("Header")}</p>
                  <Segmented
                    label="Header"
                    value={t.headerType}
                    onChange={(headerType) => set({ headerType })}
                    options={[
                      { value: "NONE", label: "None" },
                      { value: "TEXT", label: "Text" },
                      { value: "IMAGE", label: "Image" },
                    ]}
                    className="mb-3"
                  />
                  {t.headerType === "TEXT" && (
                    <input className="field" maxLength={60} value={t.headerText} placeholder={isTa ? "தலைப்பு, விருப்பமாக {{1}} உடன்" : "Headline, optionally with {{1}}"} aria-labelledby="header-label" onChange={(e) => set({ headerText: e.target.value })} />
                  )}
                  {t.headerType === "IMAGE" && (
                    <div className="space-y-2">
                      <div className="flex items-center gap-3">
                        <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-control bg-sunken ring-1 ring-line">
                          {t.headerMediaUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element -- any URL the admin enters
                            <img src={t.headerMediaUrl} alt="Header image" className="max-h-full max-w-full object-contain" />
                          ) : (
                            <ImageIcon aria-label="No image yet" className="size-5 text-muted" />
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <label className={cn(buttonClass("secondary", "sm"), "cursor-pointer has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-brand-deep", uploading && "pointer-events-none opacity-60")}>
                            {uploading ? <Spinner /> : <Upload aria-hidden className="size-4 shrink-0" />}
                            {tr(uploading ? "Uploading…" : t.headerMediaUrl ? "Replace image" : "Upload image")}
                            <input type="file" accept={ANY_IMAGE_ACCEPT} className="sr-only" onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }} />
                          </label>
                          {t.headerMediaUrl && !uploading && (
                            <button type="button" className={buttonClass("ghost", "sm")} onClick={() => set({ headerMediaUrl: "" })}>{tr("Remove")}</button>
                          )}
                        </div>
                      </div>
                      {!t.headerMediaUrl && (
                        <p className="flex items-center gap-1.5 text-xs text-warning">
                          <TriangleAlert aria-hidden className="size-3.5 shrink-0" /> {tr("Add an image: WhatsApp rejects image-header messages sent without one.")}
                        </p>
                      )}
                      <input className="field sm:text-xs" inputMode="url" value={t.headerMediaUrl} placeholder={isTa ? "…அல்லது பட இணைப்பை ஒட்டவும்: https://yourdomain.com/offer.jpg" : "…or paste an image link: https://yourdomain.com/offer.jpg"} onChange={(e) => set({ headerMediaUrl: e.target.value })} aria-label="Image link" />
                      <p className="text-xs text-muted">{tr("JPG, JPEG, PNG, WebP or any image format (auto-optimised to WhatsApp JPG/PNG up to 4 MB). A wide image (~1200×628) reads best.")}</p>
                    </div>
                  )}
                </div>

                <div>
                  <Label htmlFor="body" hint={`${t.body.length}/1024`}>Message</Label>
                  <div className="overflow-hidden rounded-control border border-line-strong focus-within:border-brand-deep focus-within:outline-2 focus-within:outline-brand-deep">
                    <div role="toolbar" aria-label={tr("Formatting")} className="flex items-center gap-0.5 border-b border-line bg-sunken px-1.5 py-1">
                      {[
                        { m: "*", I: Bold, l: "Bold" },
                        { m: "_", I: Italic, l: "Italic" },
                        { m: "~", I: Strikethrough, l: "Strikethrough" },
                      ].map(({ m, I, l }) => (
                        <button key={l} type="button" title={tr(l)} aria-label={tr(l)} onClick={() => wrap(m)} className="grid size-11 shrink-0 place-items-center rounded-control text-ink-2 transition hover:bg-panel active:bg-panel sm:size-8 sm:pointer-coarse:size-11">
                          <I aria-hidden className="size-4 shrink-0" />
                        </button>
                      ))}
                      <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-line-strong/40" />
                      <button type="button" onClick={insertVariable} className="flex h-11 shrink-0 items-center gap-1.5 rounded-control px-2.5 text-sm font-medium text-brand-deep transition hover:bg-panel active:bg-panel sm:h-8 sm:pointer-coarse:h-11">
                        <Braces aria-hidden className="size-4 shrink-0" /> {tr("Add variable")}
                      </button>
                    </div>
                    <textarea
                      id="body"
                      ref={bodyRef}
                      rows={6}
                      maxLength={1024}
                      value={t.body}
                      onChange={(e) => set({ body: e.target.value })}
                      className="block w-full resize-y bg-panel px-3.5 py-3 text-base leading-relaxed text-ink outline-none placeholder:text-muted sm:px-3 sm:py-2.5 sm:text-sm"
                      placeholder="Hi {{1}}, …"
                    />
                  </div>
                </div>

                <Field id="footer" label="Footer" hint={`${t.footer.length}/60 · ${isTa ? "விருப்பம்" : "optional"}`}>
                  <input className="field" maxLength={60} value={t.footer} placeholder="Reply STOP to unsubscribe" onChange={(e) => set({ footer: e.target.value })} />
                </Field>
              </div>
            </Card>

            {(bodyVars.length > 0 || headerVar) && (
              <Card className="card-3d">
                <CardHeader
                  tone="gold"
                  icon={<Users3D />}
                  title="Personalisation"
                  description="Fields are shown from this business's uploaded customer data and custom columns."
                />
                <div className="divide-y divide-line">
                  {[...(headerVar ? ["h1"] : []), ...bodyVars.map(String)].map((key) => {
                    const v = t.variables[key] ?? { source: "name" };
                    const currentCode = encodeVarSource(v);
                    const pickerOptions = personalisationOptions.some((o) => o.value === currentCode)
                      ? personalisationOptions
                      : [
                          ...personalisationOptions.slice(0, -1),
                          {
                            value: currentCode,
                            label: v.source === "custom" && v.key ? v.key : currentCode,
                            hint: "Saved on this template",
                          },
                          ...personalisationOptions.slice(-1),
                        ];
                    return (
                      <div key={key} className="grid items-center gap-2 px-4 py-3 @md:grid-cols-[7rem_1fr_1fr] @md:gap-3 sm:px-5">
                        <span className="font-mono text-sm font-medium text-ink-2">{key === "h1" ? (isTa ? "தலைப்பு {{1}}" : "Header {{1}}") : `{{${key}}}`}</span>
                        <Picker
                          title={isTa ? `${key === "h1" ? "தலைப்பு மாறியில்" : `{{${key}}}-ல்`} என்ன நிரப்ப வேண்டும்` : `What fills ${key === "h1" ? "the header variable" : `{{${key}}}`}`}
                          value={currentCode}
                          onChange={(nextVal) => setVar(key, decodeVarSource(nextVal, v))}
                          options={pickerOptions}
                        />
                        {v.source === "static" ? (
                          <input className="field" placeholder={tr("Text to insert")} aria-label={`Text for ${key === "h1" ? "the header variable" : `{{${key}}}`}`} value={v.value ?? ""} onChange={(e) => setVar(key, { ...v, value: e.target.value })} />
                        ) : (
                          <span className="text-xs text-muted">{isTa ? "உ.தா." : "e.g."} {preview.bodyParams[bodyVars.indexOf(Number(key))] ?? preview.headerParams[0]}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Card>
            )}

            <Card className="card-3d">
              <CardHeader
                tone="brand"
                icon={<Target3D />}
                title="Buttons"
                description="Optional. Up to 10: quick replies, 2 website links, 1 call button, or a single Catalogue / Review & pay button."
                action={
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        ["QUICK_REPLY", "Reply"],
                        ["URL", "Link"],
                        ["PHONE_NUMBER", "Call"],
                        ["CATALOG", "Catalogue"],
                        ["ORDER_DETAILS", "Review & pay"],
                      ] as const
                    ).map(([type, l]) => {
                      const hasSingleOnly = t.buttons.some((b) => b.type === "CATALOG" || b.type === "ORDER_DETAILS");
                      return (
                        <Button
                          key={type}
                          size="sm"
                          variant="secondary"
                          disabled={t.buttons.length >= 10 || hasSingleOnly}
                          title={hasSingleOnly ? "Catalogue and Review & pay buttons must be the only button on a template" : undefined}
                          onClick={() =>
                            // WhatsApp allows a catalogue button only on its own, with no header.
                            type === "CATALOG"
                              ? set({ buttons: [{ type, text: "View catalog" }], headerType: "NONE", category: "MARKETING" })
                              : type === "ORDER_DETAILS"
                                ? set({ buttons: [{ type, text: "Review and pay" }] })
                                : set({ buttons: [...t.buttons, { type, text: "" }] })
                          }
                        >
                          <Plus aria-hidden className="size-3.5 shrink-0" /> {l}
                        </Button>
                      );
                    })}
                  </div>
                }
              />
              {t.buttons.length ? (
                <div className="divide-y divide-line">
                  {t.buttons.map((b, i) => (
                    <div key={i} className="grid grid-cols-[1fr_auto] items-center gap-2 px-4 py-3 @lg:grid-cols-[6rem_1fr_1.3fr_auto] sm:px-5">
                      <Badge tone={b.type === "URL" ? "blue" : b.type === "PHONE_NUMBER" || b.type === "CATALOG" || b.type === "ORDER_DETAILS" ? "green" : "gray"}>
                        {b.type === "URL" ? "Link" : b.type === "PHONE_NUMBER" ? "Call" : b.type === "CATALOG" ? "Catalogue" : b.type === "ORDER_DETAILS" ? "Review & pay" : "Reply"}
                      </Badge>
                      <input className="field @max-lg:col-span-2" maxLength={25} placeholder={tr("Button label")} aria-label={`Button ${i + 1} label`} value={b.text} onChange={(e) => setButton(i, { text: e.target.value })} />
                      {b.type === "URL" ? (
                         <input className="field @max-lg:col-span-2" inputMode="url" placeholder="https://…" aria-label={`Button ${i + 1} link`} value={b.url ?? ""} onChange={(e) => setButton(i, { url: e.target.value })} />
                      ) : b.type === "PHONE_NUMBER" ? (
                        <input className="field @max-lg:col-span-2" type="tel" inputMode="tel" placeholder="+91 98765 43210" aria-label={`Button ${i + 1} phone number`} value={b.phone ?? ""} onChange={(e) => setButton(i, { phone: e.target.value })} />
                      ) : b.type === "CATALOG" ? (
                        <input className="field @max-lg:col-span-2 font-mono text-xs" placeholder="Thumbnail SKU (optional, e.g. SKU-006)" aria-label="Catalogue thumbnail product SKU" value={b.thumbnailProductId ?? ""} onChange={(e) => setButton(i, { thumbnailProductId: e.target.value })} />
                      ) : (
                        <span className="@max-lg:hidden" />
                      )}
                      <button type="button" title="Remove" aria-label={`Remove button ${i + 1}`} onClick={() => set({ buttons: t.buttons.filter((_, j) => j !== i) })} className="col-start-2 row-start-1 grid size-11 place-items-center justify-self-end rounded-control text-muted transition hover:bg-danger-bg hover:text-danger @lg:col-start-auto @lg:row-start-auto sm:size-8 sm:pointer-coarse:size-11">
                        <Trash2 aria-hidden className="size-4 shrink-0" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="px-4 py-4 text-sm text-muted sm:px-5">{tr("No buttons.")}</p>
              )}
            </Card>
          </>
        )}
      </StaggerItem>

      <StaggerItem as="aside" aria-label="Preview and save" className="space-y-4 xl:sticky xl:top-8">
        <div className="hidden space-y-4 lg:block">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">{tr("Live preview")}</h2>
            {status && <StatusBadge status={status} />}
          </div>
          <PhoneFrame name={businessName}>
          <WhatsAppBubble
            header={preview.header}
            headerImage={!auth && t.headerType === "IMAGE" ? t.headerMediaUrl || null : undefined}
            body={preview.body}
            footer={preview.footer}
            buttons={t.buttons}
          />
        </PhoneFrame>
          <p className="text-center text-xs text-muted">{isTa ? `${previewFor.name}-க்கான முன்னோட்டம்` : `Previewed for ${previewFor.name}`}</p>
        </div>

        {errors.length > 0 && (
          <div role="status" className="rounded-card border border-warning-border bg-warning-bg p-3 text-sm text-warning">
            <p className="mb-1 font-semibold">{tr("Fix before saving")}</p>
            <ul className="space-y-1 text-xs">
              {errors.map((e) => (
                <li key={e} className="flex gap-2">
                  <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
                  {e}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="hidden lg:block">
          <Button className="w-full" disabled={errors.length > 0} loading={pending} onClick={save}>
            {id ? "Save changes" : "Create template"}
          </Button>
        </div>

        {id && (
          <Card className="card-3d p-4">
            <Label htmlFor="test">{auth ? "Send a test OTP" : "Send a test"}</Label>
            <div className="flex gap-2">
              <input id="test" type="tel" inputMode="tel" autoComplete="tel" className="field" placeholder="+91 98765 43210" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} />
              <Button
                variant="secondary"
                icon
                aria-label="Send test"
                className="shrink-0 sm:size-10"
                disabled={!testPhone}
                loading={testing}
                onClick={() => startTest(async () => toastResult(await sendTestMessage(id, testPhone)))}
              >
                <Send aria-hidden className="size-4 shrink-0" />
              </Button>
            </div>
          </Card>
        )}
      </StaggerItem>


      {/* Phones: save and preview stay under the thumb instead of at the end of a long form. */}
      <MobileActionBar>
        <Button variant="secondary" className="flex-1" onClick={() => setPreviewOpen(true)}>
          <Eye aria-hidden className="size-4 shrink-0" /> Preview
        </Button>
        <Button className="!flex-[1.4]" disabled={errors.length > 0} loading={pending} onClick={save}>
          {errors.length ? (isTa ? `${errors.length} பிழை சரிசெய்` : `Fix ${errors.length} issue${errors.length > 1 ? "s" : ""}`) : id ? "Save changes" : "Create template"}
        </Button>
      </MobileActionBar>
      <Sheet open={previewOpen} onClose={() => setPreviewOpen(false)} title={tr("Preview")} className="bg-canvas">
        <PhoneFrame name={businessName}>
          <WhatsAppBubble
            header={preview.header}
            headerImage={!auth && t.headerType === "IMAGE" ? t.headerMediaUrl || null : undefined}
            body={preview.body}
            footer={preview.footer}
            buttons={t.buttons}
          />
        </PhoneFrame>
        <p className="mt-3 text-center text-xs text-muted">{isTa ? `${previewFor.name}-க்கான முன்னோட்டம்` : `Previewed for ${previewFor.name}`}</p>
      </Sheet>
    </StaggerGroup>
  );
}
