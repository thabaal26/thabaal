"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Sheet } from "@/components/sheet";
import { Badge, Button, Field } from "@/components/ui";
import {
  AlertCircle,
  Check,
  ChevronRight,
  FileUp,
  Loader2,
  RefreshCw,
  Sparkles,
  UsersRound,
  X,
} from "@/components/icons";
import { fieldKey, MAX_FIELDS } from "@/lib/custom-fields";
import { useLanguage } from "@/lib/i18n/context";
import type { ArchivedPolicy, ImportCommitSummary, ImportReconciliation } from "@/lib/import-engine";
import {
  initImportSession,
  inspectImportBatch,
  confirmMappingAndStage,
  getImportBatchProgress,
  approveAndCommitBatch,
  cancelImportBatch,
} from "../actions/import";

const CONSENT_OPTIONS = [
  "Bought from our store / gave phone number at checkout",
  "Signed up at the shop or billing counter",
  "Messaged our WhatsApp Business number first",
  "Website or online ordering form",
  "Requested customer updates over the phone",
];

export function UniversalImportModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { lang } = useLanguage();
  const ta = lang === "ta";
  const router = useRouter();

  const [step, setStep] = useState<"UPLOAD" | "MAPPING" | "STAGING" | "REVIEW" | "COMMITTING" | "DONE">("UPLOAD");
  const [file, setFile] = useState<File | null>(null);
  const [consent, setConsent] = useState(CONSENT_OPTIONS[0]);
  const [tags, setTags] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Upload Progress
  const [isUploading, setIsUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadStatus, setUploadStatus] = useState("");

  // Batch details
  const [batchId, setBatchId] = useState<string | null>(null);
  const [fileId, setFileId] = useState<string | null>(null);
  const [sheets, setSheets] = useState<any[]>([]);
  const [selectedSheetIndex, setSelectedSheetIndex] = useState(0);

  // Column Mappings
  const [mapping, setMapping] = useState<Record<string, number>>({
    phone: -1,
    name: -1,
    location: -1,
    region: -1,
    tags: -1,
    purchases: -1,
  });
  const [selectedExtraCols, setSelectedExtraCols] = useState<number[]>([]);

  // Overwrite & archived customer options
  const [overwriteNames, setOverwriteNames] = useState(false);
  const [overwriteAreas, setOverwriteAreas] = useState(false);
  const [multiPhoneChoice, setMultiPhoneChoice] = useState<"PRIMARY_ONLY" | "HOLD">("PRIMARY_ONLY");
  const [archivedPolicy, setArchivedPolicy] = useState<ArchivedPolicy>("KEEP_ARCHIVED");

  // Reconciliation Metrics & Progress
  const [metrics, setMetrics] = useState<{
    total: number;
    valid: number;
    invalid: number;
    ambiguous: number;
    intraFileDups?: number;
    committedNew?: number;
    committedUpdated?: number;
  }>({ total: 0, valid: 0, invalid: 0, ambiguous: 0 });
  const [reconciliation, setReconciliation] = useState<ImportReconciliation | null>(null);
  const [commitSummary, setCommitSummary] = useState<ImportCommitSummary | null>(null);

  const [samples, setSamples] = useState<{
    valid: any[];
    invalid: any[];
    ambiguous: any[];
  }>({ valid: [], invalid: [], ambiguous: [] });

  const [isPending, startTransition] = useTransition();

  function mappingFromSheet(sheet: {
    headers?: string[];
    suggestedMapping?: Record<string, number>;
    detectedColumns?: Record<string, number>;
  } | null | undefined): Record<string, number> {
    const detected = sheet?.suggestedMapping ?? sheet?.detectedColumns ?? {};
    return {
      phone: detected.phone ?? -1,
      name: detected.name ?? -1,
      location: detected.location ?? -1,
      region: detected.region ?? -1,
      tags: detected.tags ?? -1,
      purchases: detected.purchases ?? -1,
    };
  }

  function defaultExtraColsForSheet(
    sheet: { headers?: string[]; suggestedMapping?: Record<string, number>; detectedColumns?: Record<string, number> } | null | undefined,
    nextMap: Record<string, number>,
  ): number[] {
    const hdrs = sheet?.headers ?? [];
    const used = new Set(Object.values(nextMap).filter((n) => n >= 0));
    const out: number[] = [];
    for (let idx = 0; idx < hdrs.length; idx++) {
      if (used.has(idx)) continue;
      const label = (hdrs[idx] ?? "").trim();
      if (!label || /^Column \d+$/i.test(label) || !fieldKey(label)) continue;
      out.push(idx);
      if (out.length >= MAX_FIELDS) break;
    }
    return out;
  }

  function resetState() {
    setStep("UPLOAD");
    setFile(null);
    setError(null);
    setIsUploading(false);
    setUploadPercent(0);
    setUploadStatus("");
    setBatchId(null);
    setFileId(null);
    setSheets([]);
    setSelectedSheetIndex(0);
    setMapping({ phone: -1, name: -1, location: -1, region: -1, tags: -1, purchases: -1 });
    setSelectedExtraCols([]);
    setArchivedPolicy("KEEP_ARCHIVED");
    setMetrics({ total: 0, valid: 0, invalid: 0, ambiguous: 0 });
    setReconciliation(null);
    setCommitSummary(null);
    setSamples({ valid: [], invalid: [], ambiguous: [] });
  }

  function handleClose() {
    if (batchId && step !== "DONE") {
      cancelImportBatch(batchId).catch(() => {});
    }
    resetState();
    onClose();
  }

  // --- STEP 1: Upload via 2 MB Chunks ---
  async function handleStartUpload() {
    if (!file || isUploading) return;
    if (file.size <= 0) {
      setError(ta ? "தேர்ந்தெடுக்கப்பட்ட கோப்பு காலியாக உள்ளது." : "The selected file is empty.");
      return;
    }
    setError(null);
    setIsUploading(true);
    setUploadPercent(0);
    setUploadStatus(ta ? "கோப்பு துவங்குகிறது..." : "Initializing upload session...");

    try {
      const ext = file.name.split(".").pop() || "csv";
      const tagList = tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);

      const initRes = await initImportSession({
        files: [{ originalFileName: file.name, fileSize: file.size, fileFormat: ext }],
        optInSource: consent,
        defaultTags: tagList,
      });

      if (!initRes.ok || !initRes.data) {
        throw new Error(initRes.message || "Failed to initialize import session");
      }

      const currentBatchId = initRes.data.batchId;
      const targetFile = initRes.data.files[0];
      setBatchId(currentBatchId);
      setFileId(targetFile.id);

      const chunkSize = targetFile.chunkSize;
      const totalChunks = targetFile.totalChunks;

      for (let i = 0; i < totalChunks; i++) {
        const offset = i * chunkSize;
        const slice = file.slice(offset, Math.min(offset + chunkSize, file.size));

        setUploadStatus(
          ta
            ? `துண்டு ${i + 1}/${totalChunks} பதிவேற்றப்படுகிறது...`
            : `Uploading chunk ${i + 1} of ${totalChunks}...`
        );

        const formData = new FormData();
        formData.append("batchId", currentBatchId);
        formData.append("fileId", targetFile.id);
        formData.append("chunkIndex", String(i));
        formData.append("totalChunks", String(totalChunks));
        // Always send the fixed chunk block size so the server computes chunkIndex * chunkSize cleanly on the final chunk.
        formData.append("chunkSize", String(chunkSize));
        formData.append("chunk", slice, file.name);

        const res = await fetch("/api/import/upload/chunk", {
          method: "POST",
          body: formData,
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({ message: "Chunk upload failed" }));
          throw new Error(errData.message || errData.error || `Chunk ${i + 1} failed`);
        }

        const pct = Math.round(((i + 1) / totalChunks) * 100);
        setUploadPercent(pct);
      }

      setUploadStatus(ta ? "நெடுவரிசைகள் பகுப்பாய்வு செய்யப்படுகின்றன..." : "Analyzing spreadsheet columns...");
      const inspectRes = await inspectImportBatch(currentBatchId);

      if (!inspectRes.ok || !inspectRes.data) {
        throw new Error(inspectRes.message || "Failed to inspect spreadsheet");
      }

      if (inspectRes.data.sheets.length === 0) {
        throw new Error(ta ? "இந்தக் கோப்பில் வாசிக்கக்கூடிய தாள்கள் எதுவும் இல்லை." : "No readable worksheets were found in this file.");
      }

      setSheets(inspectRes.data.sheets);
      setSelectedSheetIndex(0);
      const firstMap = mappingFromSheet(inspectRes.data.sheets[0]);
      setMapping(firstMap);
      setSelectedExtraCols(defaultExtraColsForSheet(inspectRes.data.sheets[0], firstMap));

      setStep("MAPPING");
    } catch (err: any) {
      console.error(err);
      setUploadPercent(0);
      setUploadStatus("");
      setError(err.message || "An unexpected error occurred during upload.");
    } finally {
      setIsUploading(false);
    }
  }

  // --- STEP 2: Staging Confirmation ---
  async function handleConfirmMapping() {
    if (!batchId || !fileId) return;
    if (mapping.phone < 0) {
      setError(ta ? "தயவுசெய்து மொபைல் எண் நெடுவரிசையைத் தேர்ந்தெடுக்கவும்." : "Please select the WhatsApp/Phone column.");
      return;
    }

    setError(null);
    setStep("STAGING");

    startTransition(async () => {
      try {
        const curSheet = sheets[selectedSheetIndex] || { headerRowIndex: 0, headers: [] };
        const hdrs: string[] = curSheet.headers || [];
        const usedStandard = new Set(Object.values(mapping).filter((v) => v >= 0));
        const customColumns = selectedExtraCols
          .filter((idx) => !usedStandard.has(idx) && Boolean((hdrs[idx] ?? "").trim()))
          .map((idx) => ({
            colIndex: idx,
            key: fieldKey(hdrs[idx]),
            label: hdrs[idx].trim().slice(0, 40),
          }));
        const stageRes = await confirmMappingAndStage(
          batchId,
          fileId,
          curSheet.headerRowIndex ?? 0,
          mapping,
          { overwriteNames, overwriteAreas, selectedSheet: curSheet.name, customColumns }
        );

        if (!stageRes.ok || !stageRes.data) {
          throw new Error(stageRes.message || "Staging failed");
        }

        setMetrics({
          total: stageRes.data.total,
          valid: stageRes.data.valid,
          invalid: stageRes.data.invalid,
          ambiguous: stageRes.data.ambiguous,
        });

        // Fetch live unique-phone reconciliation & preview samples
        const progressRes = await getImportBatchProgress(batchId);
        if (!progressRes.ok || !progressRes.data) {
          throw new Error(progressRes.message || (ta ? "மறுஆய்வு விவரங்களை ஏற்ற முடியவில்லை." : "Could not load import review summary."));
        }
        setArchivedPolicy("KEEP_ARCHIVED");
        setReconciliation(progressRes.data.reconciliation);
        setSamples({
          valid: progressRes.data.sampleValid || [],
          invalid: progressRes.data.sampleInvalid || [],
          ambiguous: progressRes.data.sampleAmbiguous || [],
        });

        setStep("REVIEW");
      } catch (err: any) {
        console.error(err);
        setError(err.message || "Staging failed.");
        setStep("MAPPING");
      }
    });
  }

  // --- STEP 3: Ingestion Commit ---
  async function handleApproveCommit() {
    if (!batchId) return;
    setError(null);
    setStep("COMMITTING");

    startTransition(async () => {
      try {
        const commitRes = await approveAndCommitBatch(batchId, { archivedPolicy });
        if (!commitRes.ok || !commitRes.data) {
          throw new Error(commitRes.message || "Commit failed");
        }

        setCommitSummary(commitRes.data);
        setMetrics((prev) => ({
          ...prev,
          committedNew: commitRes.data?.committedNew ?? 0,
          committedUpdated: commitRes.data?.committedUpdated ?? 0,
        }));

        setStep("DONE");
        router.refresh();
      } catch (err: any) {
        console.error(err);
        setError(err.message || "Failed to commit customers to database.");
        setStep("REVIEW");
      }
    });
  }

  const curSheet = sheets[selectedSheetIndex];
  const colHeaders: string[] = curSheet?.headers || [];

  return (
    <Sheet
      open={open}
      onClose={handleClose}
      title={
        step === "UPLOAD"
          ? ta ? "வாடிக்கையாளர் மொத்த இறக்குமதி" : "Universal Bulk Customer Import"
          : step === "MAPPING"
          ? ta ? "நெடுவரிசை பொருத்தம் (Column Mapping)" : "Confirm Column Mapping"
          : step === "STAGING"
          ? ta ? "சரிபார்க்கப்படுகிறது..." : "Staging & Verifying Records..."
          : step === "REVIEW"
          ? ta ? "இறக்குமதி மறுஆய்வு (Reconciliation)" : "Import Reconciliation & Review"
          : step === "COMMITTING"
          ? ta ? "சேமிக்கப்படுகிறது..." : "Ingesting into Directory..."
          : ta ? "இறக்குமதி முடிந்தது" : "Import Completed Successfully"
      }
    >
      <div className="space-y-4">
        {error && (
          <div className="flex items-start gap-2.5 rounded-card border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-400">
            <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
            <div className="flex-1">
              <p className="font-semibold">{ta ? "பிழை ஏற்பட்டது" : "Action Required"}</p>
              <p>{error}</p>
            </div>
            <button type="button" onClick={() => setError(null)} className="text-muted hover:text-ink">
              <X className="size-4" />
            </button>
          </div>
        )}

        {/* STEP 1: FILE PICKER & CONSENT */}
        {step === "UPLOAD" && (
          <div className="space-y-4 text-xs">
            <label className="flex cursor-pointer flex-col items-center gap-2.5 rounded-card border-2 border-dashed border-line-strong/60 px-4 py-8 text-center transition hover:border-brand hover:bg-brand-soft/30">
              <FileUp aria-hidden className="size-8 text-brand-deep" />
              <div>
                <p className="text-sm font-semibold text-ink">
                  {file ? file.name : ta ? "எக்செல் அல்லது CSV கோப்பை தேர்ந்தெடுக்கவும்" : "Drop spreadsheet or click to browse"}
                </p>
                <p className="mt-1 text-muted">
                  {file
                    ? `${(file.size / 1024 / 1024).toFixed(2)} MB · ${file.name.split(".").pop()?.toUpperCase()}`
                    : ta
                    ? ".xlsx, .xls, .csv, .tsv, .ods, .zip (200,000 பதிவுகள் வரை ஆதரிக்கப்படுகிறது)"
                    : ".xlsx, .xls, .csv, .tsv, .ods, .zip up to 250 MB (200,000+ rows supported)"}
                </p>
              </div>
              <input
                type="file"
                className="sr-only"
                accept=".xlsx,.xls,.csv,.tsv,.ods,.xlsm,.zip,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    setFile(f);
                    setError(null);
                  }
                }}
              />
            </label>

            <Field
              id="opt-in"
              label={ta ? "வாடிக்கையாளர் ஒப்புதல் ஆதாரம் (Meta விதிமுறை)" : "Customer Opt-In Consent Source (Meta Compliance)"}
              hint={ta ? "வாட்ஸ்அப் விளம்பர விதிமுறைகளுக்கு இது கட்டாயம்" : "Required by WhatsApp Business Policy"}
              required
            >
              <input
                list="consent-choices"
                className="field text-xs"
                value={consent}
                onChange={(e) => setConsent(e.target.value)}
                placeholder="e.g. Bought from store and gave phone number"
              />
            </Field>
            <datalist id="consent-choices">
              {CONSENT_OPTIONS.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>

            <Field
              id="tags-opt"
              label={ta ? "கூடுதல் குறிச்சொற்கள் (Tags)" : "Default Campaign Tags"}
              hint={ta ? "காற்புள்ளியால் பிரிக்கவும் (விரும்பினால்)" : "Comma-separated (optional)"}
            >
              <input
                className="field text-xs"
                placeholder="e.g. retail, diwali-2026, madurai-south"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
              />
            </Field>

            {(isUploading || uploadPercent > 0) && (
              <div className="space-y-1.5 rounded-card border border-line bg-panel p-3">
                <div className="flex justify-between text-xs font-medium">
                  <span className="text-muted">{uploadStatus}</span>
                  <span className="font-mono text-brand-deep">{uploadPercent}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-sunken">
                  <div
                    className="h-full bg-brand transition-all duration-200"
                    style={{ width: `${uploadPercent}%` }}
                  />
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="ghost" onClick={handleClose}>
                {ta ? "ரத்துசெய்" : "Cancel"}
              </Button>
              <Button
                type="button"
                disabled={!file || !consent.trim() || isUploading}
                loading={isUploading}
                onClick={handleStartUpload}
              >
                <ChevronRight aria-hidden className="size-4 shrink-0" />
                {ta ? "அடுத்த கட்டம்: நெடுவரிசை சரிபார்ப்பு" : "Upload & Analyze Columns"}
              </Button>
            </div>
          </div>
        )}

        {/* STEP 2: COLUMN MAPPING & CONFLICT RULES */}
        {step === "MAPPING" && (
          <div className="space-y-4 text-xs">
            {sheets.length > 1 && (
              <Field id="sheet-picker" label={ta ? "தாள் தேர்வு (Sheet)" : "Select Sheet to Import"}>
                <select
                  className="field text-xs"
                  value={selectedSheetIndex}
                  onChange={(e) => {
                    const idx = Number(e.target.value);
                    setSelectedSheetIndex(idx);
                    const s = sheets[idx];
                    if (s) {
                      const nextMap = mappingFromSheet(s);
                      setMapping(nextMap);
                      setSelectedExtraCols(defaultExtraColsForSheet(s, nextMap));
                    }
                  }}
                >
                  {sheets.map((s, idx) => (
                    <option key={idx} value={idx}>
                      {s.name ?? s.sheetName ?? `Sheet ${idx + 1}`} ({((s.rowCountEstimate ?? s.totalRows ?? 0) as number).toLocaleString()} rows)
                    </option>
                  ))}
                </select>
              </Field>
            )}

            <div className="rounded-card border border-line bg-panel p-3.5 space-y-3">
              <p className="font-semibold text-ink flex items-center gap-1.5">
                <Sparkles className="size-4 text-brand-deep" />
                {ta ? "நெடுவரிசைகளை உறுதிப்படுத்தவும்" : "Match Columns to Customer Fields"}
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field id="map-phone" label={ta ? "வாட்ஸ்அப் எண் (Phone)" : "WhatsApp Phone"} required>
                  <select
                    className="field text-xs"
                    value={mapping.phone}
                    onChange={(e) => setMapping({ ...mapping, phone: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- நெடுவரிசையை தேர்ந்தெடுக்கவும் --" : "-- Select Column --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field id="map-name" label={ta ? "வாடிக்கையாளர் பெயர் (Name)" : "Customer Name"}>
                  <select
                    className="field text-xs"
                    value={mapping.name}
                    onChange={(e) => setMapping({ ...mapping, name: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- விரும்பினால் தேர்ந்தெடுக்கவும் --" : "-- Optional / None --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field id="map-location" label={ta ? "பகுதி / ஊர் (Area/Locality)" : "Area / Locality"}>
                  <select
                    className="field text-xs"
                    value={mapping.location}
                    onChange={(e) => setMapping({ ...mapping, location: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- விரும்பினால் தேர்ந்தெடுக்கவும் --" : "-- Optional / None --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field id="map-tags" label={ta ? "வகை / குறிச்சொல் (Category/Tags)" : "Tags / Category"}>
                  <select
                    className="field text-xs"
                    value={mapping.tags}
                    onChange={(e) => setMapping({ ...mapping, tags: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- விரும்பினால் தேர்ந்தெடுக்கவும் --" : "-- Optional / None --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field id="map-region" label={ta ? "மண்டலம் / மாவட்டம் (Region)" : "Region / District"}>
                  <select
                    className="field text-xs"
                    value={mapping.region}
                    onChange={(e) => setMapping({ ...mapping, region: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- விரும்பினால் தேர்ந்தெடுக்கவும் --" : "-- Optional / None --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field id="map-purchases" label={ta ? "வாங்கியவை / பொருட்கள் (Purchases / Items)" : "Items / Purchases"}>
                  <select
                    className="field text-xs"
                    value={mapping.purchases}
                    onChange={(e) => setMapping({ ...mapping, purchases: Number(e.target.value) })}
                  >
                    <option value={-1}>{ta ? "-- விரும்பினால் தேர்ந்தெடுக்கவும் --" : "-- Optional / None --"}</option>
                    {colHeaders.map((col, idx) => (
                      <option key={idx} value={idx}>
                        Col {idx + 1}: {col || `[Empty ${idx + 1}]`}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>

              {(() => {
                const usedIndices = new Set(Object.values(mapping).filter((v) => v >= 0));
                const extras = colHeaders
                  .map((col, idx) => ({ col: col.trim(), idx }))
                  .filter((x) => !usedIndices.has(x.idx) && x.col && !/^Column \d+$/i.test(x.col));
                if (!extras.length) return null;
                return (
                  <div className="border-t border-line pt-3">
                    <p className="mb-2 text-[11px] font-semibold text-ink-2">
                      {ta
                        ? "கூடுதல் எக்ஸ்செல் நெடுவரிசைகள் (வாடிக்கையாளர் சுயவிவரத்திலும் WhatsApp டெம்ப்ளேட்களிலும் பயன்படுத்தப்படும்):"
                        : "Extra Excel Columns (Saved on Customers & available in Template Personalisation):"}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {extras.map((ex) => {
                        const checked = selectedExtraCols.includes(ex.idx);
                        return (
                          <label
                            key={ex.idx}
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-line bg-sunken/60 px-2.5 py-1 text-[11px] font-medium text-ink transition hover:border-line-strong"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setSelectedExtraCols((prev) =>
                                  e.target.checked
                                    ? [...new Set([...prev, ex.idx])].slice(0, MAX_FIELDS)
                                    : prev.filter((i) => i !== ex.idx),
                                )
                              }
                            />
                            <span>{ex.col}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* Field Conflict Safeguards */}
            <div className="rounded-card border border-line bg-panel p-3 space-y-2 text-xs">
              <p className="font-semibold text-ink">
                {ta ? "ஏற்கனவே உள்ள வாடிக்கையாளர்கள் மீதான விதிகள்" : "Existing Customer Update Rules"}
              </p>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 rounded border-line"
                  checked={overwriteNames}
                  onChange={(e) => setOverwriteNames(e.target.checked)}
                />
                <span>
                  {ta
                    ? "கோப்பில் புதிய பெயர் இருந்தால் பழைய பெயரை மாற்றவும் (அணைக்கப்பட்டால் பழைய பெயர் பாதுகாக்கப்படும்)"
                    : "Update customer name if a different name is given in this spreadsheet (safe default: keep existing)"}
                </span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 rounded border-line"
                  checked={overwriteAreas}
                  onChange={(e) => setOverwriteAreas(e.target.checked)}
                />
                <span>
                  {ta
                    ? "கோப்பில் புதிய முகவரி/பகுதி இருந்தால் பழைய பகுதியை மாற்றவும்"
                    : "Update customer area/locality if provided in this spreadsheet"}
                </span>
              </label>
            </div>

            <div className="flex justify-between gap-2 pt-2">
              <Button type="button" variant="ghost" onClick={() => setStep("UPLOAD")}>
                {ta ? "பின்செல்" : "Back"}
              </Button>
              <Button
                type="button"
                disabled={mapping.phone < 0 || isPending}
                loading={isPending}
                onClick={handleConfirmMapping}
              >
                {ta ? "சரிபார்த்து மேடைக்கு ஏற்று (Stage Records)" : "Validate & Stage Records"}
              </Button>
            </div>
          </div>
        )}

        {/* STEP 3: STAGING SPINNER */}
        {step === "STAGING" && (
          <div className="py-12 text-center space-y-3">
            <Loader2 className="size-8 animate-spin mx-auto text-brand-deep" />
            <p className="font-semibold text-ink text-sm">
              {ta ? "பதிவுகள் சரிபார்க்கப்பட்டு மேடையில் வைக்கப்படுகின்றன..." : "Streaming, parsing and validating records..."}
            </p>
            <p className="text-xs text-muted max-w-sm mx-auto">
              {ta
                ? "தொலைபேசி எண்கள் E.164 தரநிலைக்கு மாற்றப்படுகின்றன, இரட்டை பதிவுகள் மற்றும் பிழையான எண்கள் கண்டறியப்படுகின்றன."
                : "Validating phone digits to E.164, detecting duplicate rows, and isolating invalid numbers with zero silent data loss."}
            </p>
          </div>
        )}

        {/* STEP 4: RECONCILIATION SUMMARY & ARCHIVED CUSTOMER POLICY */}
        {step === "REVIEW" && (() => {
          const rec = reconciliation;
          const totalRows = rec?.totalRows ?? metrics.total;
          const newCount = rec?.newCount ?? metrics.valid;
          const activeExisting = rec?.activeExistingCount ?? 0;
          const archivedExisting = rec?.archivedExistingCount ?? 0;
          const invalidRows = rec?.invalidRows ?? metrics.invalid;
          const ambiguousRows = rec?.ambiguousRows ?? metrics.ambiguous;
          const duplicateRows = rec?.duplicatePhoneRows ?? 0;
          const duplicateConflicts = rec?.duplicateConflictRows ?? 0;
          const actionableCount =
            newCount + activeExisting + (archivedPolicy === "SKIP_ARCHIVED" ? 0 : archivedExisting);

          const commitLabel =
            archivedExisting > 0 && archivedPolicy === "RESTORE_AND_UPDATE"
              ? ta
                ? `${archivedExisting.toLocaleString()} பேரை மீட்டெடுத்து சேமி (${actionableCount.toLocaleString()})`
                : `Restore ${archivedExisting.toLocaleString()} & Save (${actionableCount.toLocaleString()})`
              : archivedExisting > 0 && archivedPolicy === "SKIP_ARCHIVED"
              ? ta
                ? `${actionableCount.toLocaleString()} பேரைச் சேமி (${archivedExisting.toLocaleString()} காப்பகத்தைத் தவிர்)`
                : `Save ${actionableCount.toLocaleString()} (Skip ${archivedExisting.toLocaleString()} Archived)`
              : ta
              ? `${actionableCount.toLocaleString()} வாடிக்கையாளர்களை இறக்குமதி செய்`
              : `Approve & Import ${actionableCount.toLocaleString()} Customers`;

          return (
            <div className="space-y-4 text-xs">
              {/* Unique-phone review counts */}
              <div className="rounded-card border border-line bg-panel p-4 space-y-3">
                <p className="font-semibold text-ink text-sm flex flex-wrap items-center justify-between gap-2">
                  <span>{ta ? "இறக்குமதி சரிபார்ப்பு சுருக்கம்" : "Import Review Summary"}</span>
                  <Badge tone="blue">
                    {ta
                      ? `${totalRows.toLocaleString()} வரிசைகள் சரிபார்க்கப்பட்டன`
                      : `${totalRows.toLocaleString()} rows checked`}
                  </Badge>
                </p>

                <div className={ta ? "grid grid-cols-2 gap-2" : "grid grid-cols-2 sm:grid-cols-4 gap-2"}>
                  <div className="flex flex-col justify-between rounded-card border border-emerald-500/30 bg-emerald-500/10 p-2.5">
                    <p className="text-muted text-[11px] leading-tight">{ta ? "புதிய வாடிக்கையாளர்கள்" : "New"}</p>
                    <p className="mt-1 text-base font-bold text-emerald-700 dark:text-emerald-400">
                      {newCount.toLocaleString()}
                    </p>
                  </div>

                  <div className="flex flex-col justify-between rounded-card border border-sky-500/30 bg-sky-500/10 p-2.5">
                    <p className="text-muted text-[11px] leading-tight">{ta ? "செயலில் உள்ளோர்" : "Active"}</p>
                    <p className="mt-1 text-base font-bold text-sky-700 dark:text-sky-400">
                      {activeExisting.toLocaleString()}
                    </p>
                  </div>

                  <div
                    className={`flex flex-col justify-between rounded-card border p-2.5 ${
                      archivedExisting > 0
                        ? "border-amber-500/50 bg-amber-500/15"
                        : "border-line bg-sunken"
                    }`}
                  >
                    <p className="text-muted text-[11px] leading-tight">{ta ? "காப்பகத்தில்" : "Archived"}</p>
                    <p
                      className={`mt-1 text-base font-bold ${
                        archivedExisting > 0 ? "text-amber-700 dark:text-amber-300" : "text-ink"
                      }`}
                    >
                      {archivedExisting.toLocaleString()}
                    </p>
                  </div>

                  <div className="flex flex-col justify-between rounded-card border border-rose-500/30 bg-rose-500/10 p-2.5">
                    <p className="text-muted text-[11px] leading-tight">{ta ? "தவறான எண்கள்" : "Invalid"}</p>
                    <p className="mt-1 text-base font-bold text-rose-700 dark:text-rose-400">
                      {invalidRows.toLocaleString()}
                    </p>
                  </div>
                </div>

                {(duplicateRows > 0 || ambiguousRows > 0 || (rec?.activeChatArchivedCount ?? 0) > 0) && (
                  <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                    {duplicateRows > 0 && (
                      <span className="inline-flex items-center rounded-full bg-neutral-bg px-2.5 py-0.5 font-semibold text-neutral ring-1 ring-inset ring-neutral-border">
                        {ta
                          ? `${duplicateRows.toLocaleString()} இரட்டை வரிசை${duplicateRows === 1 ? "" : "கள்"} இணைக்கப்படும்${
                              duplicateConflicts > 0 ? ` (${duplicateConflicts} வேறுபாடு)` : ""
                            }`
                          : `${duplicateRows.toLocaleString()} duplicate row${duplicateRows === 1 ? "" : "s"} merged${
                              duplicateConflicts > 0 ? ` (${duplicateConflicts} with differing details)` : ""
                            }`}
                      </span>
                    )}
                    {ambiguousRows > 0 && (
                      <span className="inline-flex items-center rounded-full bg-warning-bg px-2.5 py-0.5 font-semibold text-warning ring-1 ring-inset ring-warning-border">
                        {ta
                          ? `${ambiguousRows.toLocaleString()} பல எண் வரிசைகள்`
                          : `${ambiguousRows.toLocaleString()} multi-phone row${ambiguousRows === 1 ? "" : "s"}`}
                      </span>
                    )}
                    {(rec?.activeChatArchivedCount ?? 0) > 0 && (
                      <span className="inline-flex items-center rounded-full bg-neutral-bg px-2.5 py-0.5 font-semibold text-neutral ring-1 ring-inset ring-neutral-border">
                        {ta
                          ? `${(rec?.activeChatArchivedCount ?? 0).toLocaleString()} செயலில் உள்ளோர் (சாட் காப்பகத்தில்)`
                          : `${(rec?.activeChatArchivedCount ?? 0).toLocaleString()} active with archived chat`}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Prominent Archived Customers Notice & Explicit Choice */}
              {archivedExisting > 0 && (
                <div className="rounded-card border border-amber-500/50 bg-amber-500/10 p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <div className="space-y-1">
                      <p className="font-semibold text-ink text-sm">
                        {ta
                          ? `${archivedExisting.toLocaleString()} வாடிக்கையாளர்${archivedExisting === 1 ? "" : "கள்"} தற்போது காப்பகத்தில் (Archived) உள்ள${archivedExisting === 1 ? "ார்" : "னர்"}`
                          : `${archivedExisting.toLocaleString()} customer${archivedExisting === 1 ? " is" : "s are"} currently in Archived Customers`}
                      </p>
                      <p className="text-muted">
                        {ta
                          ? "முன்பு நீக்கப்பட்ட (காப்பகப்படுத்தப்பட்ட) வாடிக்கையாளர்களை மீட்டெடுக்காத வரை, அவர்கள் உங்கள் செயலில் உள்ள பட்டியலிலோ பிரச்சார டேக்குகளிலோ காட்டமாட்டார்கள்."
                          : "These customers were previously archived. They will not appear in your active list or campaign tag filters unless you restore them."}
                      </p>
                    </div>
                  </div>

                  {((rec?.archivedOptedOutCount ?? 0) > 0 ||
                    (rec?.archivedUnreachableCount ?? 0) > 0 ||
                    (rec?.archivedChatCount ?? 0) > 0) && (
                    <div className="space-y-1">
                      <p className="text-[11px] font-medium text-muted">
                        {ta
                          ? `இந்த ${archivedExisting.toLocaleString()} காப்பகப் பதிவுகளில் (ஒன்றுடன் ஒன்று பொருந்தக்கூடும்):`
                          : `Inside these ${archivedExisting.toLocaleString()} archived records (counts may overlap):`}
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {(rec?.archivedOptedOutCount ?? 0) > 0 && (
                          <Badge tone="red">
                            {ta
                              ? `விலகியோர்: ${rec!.archivedOptedOutCount.toLocaleString()}`
                              : `Opted out: ${rec!.archivedOptedOutCount.toLocaleString()}`}
                          </Badge>
                        )}
                        {(rec?.archivedUnreachableCount ?? 0) > 0 && (
                          <Badge tone="amber">
                            {ta
                              ? `அடைய முடியாதோர்: ${rec!.archivedUnreachableCount.toLocaleString()}`
                              : `Unreachable: ${rec!.archivedUnreachableCount.toLocaleString()}`}
                          </Badge>
                        )}
                        {(rec?.archivedChatCount ?? 0) > 0 && (
                          <Badge tone="gray">
                            {ta
                              ? `சாட் காப்பகத்தில்: ${rec!.archivedChatCount.toLocaleString()}`
                              : `Chat archived: ${rec!.archivedChatCount.toLocaleString()}`}
                          </Badge>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Masked sample of archived matches */}
                  {(rec?.archivedSamples?.length ?? 0) > 0 && (
                    <div className="rounded-card border border-amber-500/30 bg-panel divide-y divide-line overflow-hidden">
                      {rec!.archivedSamples.slice(0, 5).map((sample, idx) => (
                        <div key={idx} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-[11px]">
                          <span className="font-medium text-ink">{sample.name}</span>
                          <span className="font-mono text-muted">{sample.maskedPhone}</span>
                          <div className="flex flex-wrap items-center gap-1">
                            {sample.deletedAt && (
                              <span className="text-muted">
                                {new Date(sample.deletedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
                              </span>
                            )}
                            {sample.optedOut && <Badge tone="red">{ta ? "விலகினார்" : "Opted out"}</Badge>}
                            {sample.unreachable && <Badge tone="amber">{ta ? "அடைய முடியாது" : "Unreachable"}</Badge>}
                            {sample.chatArchived && <Badge tone="gray">{ta ? "சாட் காப்பகம்" : "Chat archived"}</Badge>}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 3 explicit choices */}
                  <div className="space-y-2 pt-1">
                    <p className="font-semibold text-ink">
                      {ta ? "இவர்களை என்ன செய்ய விரும்புகிறீர்கள்?" : "How would you like to handle archived customers?"}
                    </p>

                    <label className="flex items-start gap-2.5 rounded-card border border-line bg-panel p-2.5 cursor-pointer hover:border-line-strong">
                      <input
                        type="radio"
                        className="mt-0.5"
                        name="archived-policy"
                        value="KEEP_ARCHIVED"
                        checked={archivedPolicy === "KEEP_ARCHIVED"}
                        onChange={() => setArchivedPolicy("KEEP_ARCHIVED")}
                      />
                      <div>
                        <p className="font-semibold text-ink">
                          {ta
                            ? "காப்பகத்திலேயே வைத்திருந்து தகவல்களைப் புதுப்பி (பரிந்துரைக்கப்படுகிறது)"
                            : "Keep in Archived & update details (Recommended)"}
                        </p>
                        <p className="text-muted text-[11px]">
                          {ta
                            ? "புதிய டேக்குகள் மற்றும் விவரங்கள் சேர்க்கப்படும்; வாடிக்கையாளர்கள் காப்பகப் பகுதியிலேயே பாதுகாப்பாக இருப்பார்கள்."
                            : "Safely adds new tags and details while keeping these profiles in Archived Customers."}
                        </p>
                      </div>
                    </label>

                    <label className="flex items-start gap-2.5 rounded-card border border-line bg-panel p-2.5 cursor-pointer hover:border-line-strong">
                      <input
                        type="radio"
                        className="mt-0.5"
                        name="archived-policy"
                        value="RESTORE_AND_UPDATE"
                        checked={archivedPolicy === "RESTORE_AND_UPDATE"}
                        onChange={() => setArchivedPolicy("RESTORE_AND_UPDATE")}
                      />
                      <div>
                        <p className="font-semibold text-ink">
                          {ta
                            ? "செயலில் உள்ள பட்டியலுக்கு மீட்டெடுத்து புதுப்பி"
                            : "Restore to Active & update"}
                        </p>
                        <p className="text-muted text-[11px]">
                          {ta
                            ? "இவர்களை மீண்டும் செயலில் உள்ள வாடிக்கையாளர் பட்டியலுக்குக் கொண்டுவந்து, வடிகட்டிகள் மற்றும் பிரச்சார டேக்குகளில் காட்டும்."
                            : "Moves these customers back to your active list so they appear in filters and campaign tag audiences."}
                        </p>
                      </div>
                    </label>

                    <label className="flex items-start gap-2.5 rounded-card border border-line bg-panel p-2.5 cursor-pointer hover:border-line-strong">
                      <input
                        type="radio"
                        className="mt-0.5"
                        name="archived-policy"
                        value="SKIP_ARCHIVED"
                        checked={archivedPolicy === "SKIP_ARCHIVED"}
                        onChange={() => setArchivedPolicy("SKIP_ARCHIVED")}
                      />
                      <div>
                        <p className="font-semibold text-ink">
                          {ta
                            ? "காப்பக வாடிக்கையாளர்களைத் தவிர்"
                            : "Skip archived customers"}
                        </p>
                        <p className="text-muted text-[11px]">
                          {ta
                            ? "காப்பகப் பதிவுகளில் எந்த மாற்றமும் செய்யப்படாது. புதிய மற்றும் செயலில் உள்ளோர் மட்டுமே புதுப்பிக்கப்படுவர்."
                            : "Leaves archived records completely untouched. Only new and active customers will be saved."}
                        </p>
                      </div>
                    </label>
                  </div>

                  <p className="rounded-card border border-line bg-panel/70 px-2.5 py-2 text-[11px] text-muted">
                    {ta
                      ? "பாதுகாப்புக் குறிப்பு: வாடிக்கையாளரை மீட்டெடுத்தாலும், விலகிய (Opted-out) அல்லது அடைய முடியாத எண்கள் மீண்டும் சந்தாவில் சேர்க்கப்பட மாட்டா. அவர்களின் ஒப்புதல் நிலை எப்போதும் பாதுகாக்கப்படும்."
                      : "Safety note: Restoring a customer does NOT re-subscribe opted-out or unreachable numbers. Existing consent and opt-out settings are always protected."}
                  </p>
                </div>
              )}

              {/* Ambiguous Multi-Phone Handling Choice */}
              {ambiguousRows > 0 && (
                <div className="rounded-card border border-amber-500/35 bg-amber-500/10 p-3 space-y-2">
                  <p className="font-semibold text-ink flex items-center gap-1.5">
                    <AlertCircle className="size-4 text-amber-600 shrink-0" />
                    {ta
                      ? `${ambiguousRows} வரிசைகளில் ஒன்றுக்கு மேற்பட்ட எண்கள் உள்ளன ("98653 10945 / 90805 53061")`
                      : `${ambiguousRows} rows contain multiple phone numbers in a single cell`}
                  </p>
                  <p className="text-muted">
                    {ta
                      ? "இவற்றை எவ்வாறு கையாள விரும்புகிறீர்கள்?"
                      : "How would you like to process these multi-phone records?"}
                  </p>
                  <div className="space-y-1.5">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="multiphone-choice"
                        checked={multiPhoneChoice === "PRIMARY_ONLY"}
                        onChange={() => setMultiPhoneChoice("PRIMARY_ONLY")}
                      />
                      <span>
                        {ta
                          ? "முதல் சரியான எண்ணை முதன்மை வாடிக்கையாளராக சேர்க்கவும் (பாதுகாப்பானது)"
                          : "Ingest the first valid number as the customer's active WhatsApp phone"}
                      </span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="multiphone-choice"
                        checked={multiPhoneChoice === "HOLD"}
                        onChange={() => setMultiPhoneChoice("HOLD")}
                      />
                      <span>
                        {ta
                          ? "நிலுவையில் வைத்து பின்னர் ஒருவரேவா அல்லது இருவரா என உறுதிப்படுத்தவும்"
                          : "Hold in Pending Customers list for manual verification"}
                      </span>
                    </label>
                  </div>
                </div>
              )}

              {/* Sample Preview Tables */}
              {samples.valid.length > 0 && (
                <div className="space-y-1.5">
                  <p className="font-semibold text-[11px] text-muted">
                    {ta ? "செல்லுபடியாகும் பதிவுகளின் மாதிரி:" : "Sample Valid Records:"}
                  </p>
                  <div className="rounded-card border border-line divide-y divide-line overflow-hidden">
                    {samples.valid.slice(0, 3).map((r, i) => (
                      <div key={i} className="flex justify-between p-2 bg-panel">
                        <span className="font-medium text-ink">{r.name || "(No Name)"}</span>
                        <span className="font-mono text-muted">+{r.normalizedPhone}</span>
                        <span className="text-muted">{r.location || "—"}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {actionableCount === 0 && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  {ta
                    ? "இறக்குமதி செய்ய எந்தப் பதிவும் தேர்ந்தெடுக்கப்படவில்லை. காப்பக வாடிக்கையாளர்களை மீட்டெடுக்க அல்லது புதுப்பிக்க மேலே வேறு விருப்பத்தைத் தேர்வு செய்யவும்."
                    : "No records remain to import with the current choice. Pick Keep in Archived or Restore to Active above to continue."}
                </p>
              )}

              <div className="flex flex-wrap justify-between gap-2 pt-2">
                <Button type="button" variant="ghost" onClick={handleClose}>
                  {ta ? "ரத்துசெய்" : "Cancel"}
                </Button>
                <Button
                  type="button"
                  disabled={actionableCount === 0 || isPending}
                  loading={isPending}
                  onClick={handleApproveCommit}
                >
                  <Check aria-hidden className="size-4 shrink-0" />
                  {commitLabel}
                </Button>
              </div>
            </div>
          );
        })()}

        {/* STEP 5: COMMITTING SPINNER */}
        {step === "COMMITTING" && (
          <div className="py-12 text-center space-y-3">
            <Loader2 className="size-8 animate-spin mx-auto text-brand-deep" />
            <p className="font-semibold text-ink text-sm">
              {ta ? "வாடிக்கையாளர் பட்டியலில் இணைக்கப்படுகிறது..." : "Saving to your Customer directory..."}
            </p>
            <p className="text-xs text-muted max-w-sm mx-auto">
              {ta
                ? "பதிவுகள் பாதுகாப்பாகச் சேமிக்கப்படுகின்றன. விலகிய வாடிக்கையாளர்கள் மற்றும் ஒப்புதல் நிலைகள் மாற்றப்படாமல் பாதுகாக்கப்படுகின்றன."
                : "Updating records safely. Opt-out preferences, consent history, and existing tags are protected."}
            </p>
          </div>
        )}

        {/* STEP 6: DONE CONFIRMATION */}
        {step === "DONE" && (() => {
          const sum = commitSummary;
          const firstTag = tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)[0];
          const customersHref = firstTag
            ? `/dashboard/customers?tag=${encodeURIComponent(firstTag)}`
            : "/dashboard/customers";
          const hasArchivedLeft = (sum?.keptArchivedCount ?? 0) > 0 || (sum?.skippedArchivedCount ?? 0) > 0;
          const navigateAfterClose = (href: string) => {
            resetState();
            onClose();
            router.push(href);
          };

          return (
            <div className="py-6 text-center space-y-4 text-xs">
              <div className="size-12 rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 mx-auto flex items-center justify-center">
                <Check className="size-6" />
              </div>
              <div>
                <p className="font-bold text-ink text-base">
                  {ta ? "இறக்குமதி வெற்றிகரமாக முடிந்தது!" : "Import Completed Successfully!"}
                </p>
                <p className="text-muted mt-1">
                  {(() => {
                    const nNew = sum?.committedNew ?? metrics.committedNew ?? 0;
                    const nUpd = sum?.committedUpdated ?? metrics.committedUpdated ?? 0;
                    return ta
                      ? `${nNew.toLocaleString()} புதிய வாடிக்கையாளர்${nNew === 1 ? "" : "கள்"} சேர்க்கப்பட்ட${nNew === 1 ? "ார்" : "னர்"}. ${nUpd.toLocaleString()} பதிவு${nUpd === 1 ? "" : "கள்"} புதுப்பிக்கப்பட்ட${nUpd === 1 ? "து" : "ன"}.`
                      : `${nNew.toLocaleString()} new customer${nNew === 1 ? "" : "s"} added. ${nUpd.toLocaleString()} existing record${nUpd === 1 ? "" : "s"} updated.`;
                  })()}
                </p>
              </div>

              {sum && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-left">
                  <div className="flex flex-col justify-between rounded-card border border-line bg-panel p-2.5">
                    <p className="text-[11px] text-muted leading-tight">{ta ? "புதிதாகச் சேர்க்கப்பட்டோர்" : "New Added"}</p>
                    <p className="mt-1 text-sm font-bold text-emerald-700 dark:text-emerald-400">{sum.committedNew.toLocaleString()}</p>
                  </div>
                  <div className="flex flex-col justify-between rounded-card border border-line bg-panel p-2.5">
                    <p className="text-[11px] text-muted leading-tight">{ta ? "செயலில் புதுப்பிக்கப்பட்டோர்" : "Active Updated"}</p>
                    <p className="mt-1 text-sm font-bold text-sky-700 dark:text-sky-400">{sum.activeUpdatedCount.toLocaleString()}</p>
                  </div>
                  <div className="flex flex-col justify-between rounded-card border border-line bg-panel p-2.5">
                    <p className="text-[11px] text-muted leading-tight">{ta ? "மீட்டெடுக்கப்பட்டோர்" : "Restored"}</p>
                    <p className="mt-1 text-sm font-bold text-ink">{sum.restoredCount.toLocaleString()}</p>
                  </div>
                  {sum.keptArchivedCount > 0 && (
                    <div className="flex flex-col justify-between rounded-card border border-amber-500/40 bg-amber-500/10 p-2.5">
                      <p className="text-[11px] text-muted leading-tight">{ta ? "காப்பகத்திலேயே உள்ளோர்" : "Kept in Archived"}</p>
                      <p className="mt-1 text-sm font-bold text-amber-700 dark:text-amber-300">{sum.keptArchivedCount.toLocaleString()}</p>
                    </div>
                  )}
                  {sum.skippedArchivedCount > 0 && (
                    <div className="flex flex-col justify-between rounded-card border border-amber-500/40 bg-amber-500/10 p-2.5">
                      <p className="text-[11px] text-muted leading-tight">{ta ? "தவிர்க்கப்பட்ட காப்பகம்" : "Skipped Archived"}</p>
                      <p className="mt-1 text-sm font-bold text-amber-700 dark:text-amber-300">{sum.skippedArchivedCount.toLocaleString()}</p>
                    </div>
                  )}
                  {(sum.optedOutPreservedCount > 0 || sum.unreachablePreservedCount > 0) && (
                    <div className="col-span-2 sm:col-span-3 rounded-card border border-line bg-panel p-2.5">
                      <p className="text-[11px] font-medium text-muted">
                        {ta ? "பாதுகாக்கப்பட்ட கட்டுப்பாடுகள் (ஒன்றுடன் ஒன்று பொருந்தக்கூடும்):" : "Restrictions Preserved (counts may overlap):"}
                      </p>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {sum.optedOutPreservedCount > 0 && (
                          <Badge tone="red">
                            {ta
                              ? `விலகியோர்: ${sum.optedOutPreservedCount.toLocaleString()}`
                              : `Opted-Out Protected: ${sum.optedOutPreservedCount.toLocaleString()}`}
                          </Badge>
                        )}
                        {sum.unreachablePreservedCount > 0 && (
                          <Badge tone="amber">
                            {ta
                              ? `அடைய முடியாதோர்: ${sum.unreachablePreservedCount.toLocaleString()}`
                              : `Unreachable Protected: ${sum.unreachablePreservedCount.toLocaleString()}`}
                          </Badge>
                        )}
                      </div>
                    </div>
                  )}
                  {sum.duplicatePhoneRows > 0 && (
                    <div className="flex flex-col justify-between rounded-card border border-line bg-panel p-2.5">
                      <p className="text-[11px] text-muted leading-tight">{ta ? "இணைக்கப்பட்ட இரட்டைகள்" : "Duplicates Merged"}</p>
                      <p className="mt-1 text-sm font-bold text-ink">{sum.duplicatePhoneRows.toLocaleString()}</p>
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap justify-center gap-2 pt-2">
                {hasArchivedLeft && (
                  <Button type="button" variant="secondary" onClick={() => navigateAfterClose("/dashboard/customers?tab=archived")}>
                    <RefreshCw aria-hidden className="size-3.5 shrink-0" />
                    {ta ? "காப்பக வாடிக்கையாளர்களைப் பார்" : "View Archived Customers"}
                  </Button>
                )}
                <Button type="button" variant="secondary" onClick={() => navigateAfterClose(customersHref)}>
                  <UsersRound aria-hidden className="size-3.5 shrink-0" />
                  {ta ? "வாடிக்கையாளர்களைப் பார்" : "View Imported Customers"}
                </Button>
                <Button type="button" variant="secondary" onClick={() => navigateAfterClose("/dashboard/campaigns/new")}>
                  {ta ? "பிரச்சாரம் தொடங்கு" : "Create Campaign"}
                </Button>
                <Button type="button" onClick={handleClose}>
                  {ta ? "முடிந்தது" : "Done"}
                </Button>
              </div>
            </div>
          );
        })()}
      </div>
    </Sheet>
  );
}
