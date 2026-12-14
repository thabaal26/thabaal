"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { confirmAction } from "@/components/confirm";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  ImageIcon,
  RefreshCw,
  Smartphone,
  Store,
  Trash2,
  TriangleAlert,
  Upload,
  X,
} from "@/components/icons";
import { Store3D } from "@/components/icons-3d";
import { safeAction, toastResult } from "@/components/toast";
import { Badge, Button, Card, CardHeader } from "@/components/ui";
import { ANY_IMAGE_ACCEPT, isImageFileCandidate } from "@/lib/image-upload";
import { cn } from "@/lib/cn";
import { useLanguage } from "@/lib/i18n/context";
import {
  importWhatsAppDpToSidebarAction,
  removeSidebarProfilePictureAction,
  saveProfilePictureAction,
  type NumberPhotoSyncOutcome,
  type NumberProfilePhotoState,
  type ProfilePictureWorkspace,
} from "@/app/(portal)/dashboard/actions/profile-picture";
import { T } from "@/app/(portal)/dashboard/portal-ui";

const CROP_BOX = 224;
const EXPORT_SIZE = 640;
const MAX_INPUT_BYTES = 15 * 1024 * 1024; // Allow larger originals cleanly because browser exports a crisp <=1 MB 640x640 JPEG.

type FitMode = "cover" | "contain";

type CropState = {
  fitMode: FitMode;
  zoom: number;
  offsetX: number;
  offsetY: number;
};

function initialsFor(name: string): string {
  const letters = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();
  return letters || "T";
}

function clampCropOffsets(
  imgW: number,
  imgH: number,
  fitMode: FitMode,
  zoom: number,
  offsetX: number,
  offsetY: number,
): { offsetX: number; offsetY: number; maxPanX: number; maxPanY: number } {
  const baseScale =
    fitMode === "contain"
      ? Math.min(CROP_BOX / imgW, CROP_BOX / imgH)
      : Math.max(CROP_BOX / imgW, CROP_BOX / imgH);
  const scaledW = imgW * baseScale * zoom;
  const scaledH = imgH * baseScale * zoom;
  const maxPanX = Math.max(0, (scaledW - CROP_BOX) / 2);
  const maxPanY = Math.max(0, (scaledH - CROP_BOX) / 2);
  return {
    offsetX: Math.max(-maxPanX, Math.min(maxPanX, offsetX)),
    offsetY: Math.max(-maxPanY, Math.min(maxPanY, offsetY)),
    maxPanX,
    maxPanY,
  };
}

function renderCropToCanvas(
  canvas: HTMLCanvasElement,
  img: HTMLImageElement,
  crop: CropState,
  targetSize: number,
  dpr = 1,
) {
  canvas.width = Math.round(targetSize * dpr);
  canvas.height = Math.round(targetSize * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.save();
  ctx.scale(dpr, dpr);
  // White backing prevents transparent PNG corners from turning black in JPEG exports.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetSize, targetSize);

  const imgW = img.naturalWidth || 1;
  const imgH = img.naturalHeight || 1;
  const baseScale =
    crop.fitMode === "contain"
      ? Math.min(CROP_BOX / imgW, CROP_BOX / imgH)
      : Math.max(CROP_BOX / imgW, CROP_BOX / imgH);

  const drawW = imgW * baseScale * crop.zoom;
  const drawH = imgH * baseScale * crop.zoom;
  const drawX = (CROP_BOX - drawW) / 2 + crop.offsetX;
  const drawY = (CROP_BOX - drawH) / 2 + crop.offsetY;
  const ratio = targetSize / CROP_BOX;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, drawX * ratio, drawY * ratio, drawW * ratio, drawH * ratio);
  ctx.restore();
}

export function ProfilePictureCard({ data }: { data: ProfilePictureWorkspace }) {
  const router = useRouter();
  const { isTa } = useLanguage();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; baseX: number; baseY: number } | null>(null);

  const [pending, start] = useTransition();
  const [refreshing, startRefresh] = useTransition();
  const [savingCrop, setSavingCrop] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastOutcomes, setLastOutcomes] = useState<{ summary: string; ok: boolean; items: NumberPhotoSyncOutcome[] } | null>(null);

  // Loaded source image for cropper
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [sourceFileName, setSourceFileName] = useState<string>("profile-dp.jpg");
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null);
  const [crop, setCrop] = useState<CropState>({ fitMode: "cover", zoom: 1, offsetX: 0, offsetY: 0 });
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);

  // Destination checkboxes
  const [applySidebar, setApplySidebar] = useState(true);
  const connectedIds = useMemo(() => data.numbers.filter((n) => n.connected).map((n) => n.id), [data.numbers]);
  const [selectedNumberIds, setSelectedNumberIds] = useState<string[]>(connectedIds);

  useEffect(() => {
    setSelectedNumberIds((prev) => {
      const valid = prev.filter((id) => connectedIds.includes(id));
      return valid.length > 0 ? valid : connectedIds;
    });
  }, [connectedIds]);

  const closeEditor = useCallback(() => {
    setSourceUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setLoadedImg(null);
    setPreviewDataUrl(null);
    setCrop({ fitMode: "cover", zoom: 1, offsetX: 0, offsetY: 0 });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, []);

  useEffect(() => {
    return () => {
      if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    };
  }, [sourceUrl]);

  // Repaint interactive canvas & live dual preview whenever crop changes
  useEffect(() => {
    if (!loadedImg || !cropCanvasRef.current) return;
    const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    renderCropToCanvas(cropCanvasRef.current, loadedImg, crop, CROP_BOX, dpr);

    const mini = document.createElement("canvas");
    renderCropToCanvas(mini, loadedImg, crop, 160, 1);
    setPreviewDataUrl(mini.toDataURL("image/jpeg", 0.88));
  }, [loadedImg, crop]);

  const handleFileChosen = (file: File | null | undefined) => {
    setErrorMsg(null);
    setLastOutcomes(null);
    if (!file) return;
    if (!isImageFileCandidate(file)) {
      setErrorMsg(
        isTa
          ? "செல்லுபடியாகும் படக் கோப்பைத் தேர்ந்தெடுக்கவும் (JPG, PNG, WebP, GIF போன்றவை)."
          : "Please choose a valid image file (JPG, JPEG, PNG, WebP, GIF, etc.).",
      );
      return;
    }
    if (file.size > MAX_INPUT_BYTES) {
      setErrorMsg(
        isTa
          ? "படம் மிகப் பெரியதாக உள்ளது (அதிகபட்சம் 15 MB)."
          : "Selected image is too large (max 15 MB source file).",
      );
      return;
    }

    const nextUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      setSourceUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      setSourceFileName(file.name.replace(/\.[a-z0-9]+$/i, "") + ".jpg");
      setLoadedImg(img);
      const isSquare = Math.abs(img.naturalWidth - img.naturalHeight) <= Math.max(4, img.naturalWidth * 0.04);
      setCrop({
        fitMode: isSquare ? "cover" : "cover",
        zoom: 1,
        offsetX: 0,
        offsetY: 0,
      });
      setApplySidebar(true);
      setSelectedNumberIds(connectedIds);
    };
    img.onerror = () => {
      URL.revokeObjectURL(nextUrl);
      setErrorMsg(
        isTa
          ? "இந்த படத்தைத் திறக்க முடியவில்லை. வேறு JPG/PNG படத்தை முயற்சிக்கவும்."
          : "Could not read this image file. Please try another JPG or PNG.",
      );
    };
    img.src = nextUrl;
  };

  const updateCrop = useCallback(
    (updater: (prev: CropState) => CropState) => {
      if (!loadedImg) return;
      setCrop((prev) => {
        const next = updater(prev);
        const clamped = clampCropOffsets(
          loadedImg.naturalWidth,
          loadedImg.naturalHeight,
          next.fitMode,
          next.zoom,
          next.offsetX,
          next.offsetY,
        );
        return { ...next, offsetX: clamped.offsetX, offsetY: clamped.offsetY };
      });
    },
    [loadedImg],
  );

  const toggleNumber = (id: string) => {
    setSelectedNumberIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const handleSaveCroppedDp = async () => {
    if (!loadedImg || !data.canChange) return;
    if (!applySidebar && selectedNumberIds.length === 0) {
      setErrorMsg(
        isTa
          ? "சைட்பார் DP அல்லது குறைந்தபட்சம் ஒரு WhatsApp எண்ணைத் தேர்ந்தெடுக்கவும்."
          : "Select Portal Sidebar DP, at least one WhatsApp number, or both.",
      );
      return;
    }

    setErrorMsg(null);
    setSavingCrop(true);
    try {
      const exportCanvas = document.createElement("canvas");
      renderCropToCanvas(exportCanvas, loadedImg, crop, EXPORT_SIZE, 1);

      const blob = await new Promise<Blob | null>((resolve) =>
        exportCanvas.toBlob((b) => resolve(b), "image/jpeg", 0.92),
      );
      if (!blob) {
        setErrorMsg(isTa ? "படத்தைச் செயலாக்க முடியவில்லை." : "Could not export cropped image.");
        return;
      }

      const uploadParams = new URLSearchParams({
        filename: sourceFileName || "profile-dp.jpg",
        clientId: data.clientId,
      });
      const upRes = await fetch(`/api/upload?${uploadParams.toString()}`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg" },
        body: blob,
      });
      const upJson = (await upRes.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!upRes.ok || !upJson?.url) {
        setErrorMsg(upJson?.error || (isTa ? "படத்தை பதிவேற்ற முடியவில்லை." : "Could not upload cropped photo."));
        return;
      }

      const res = await safeAction(() =>
        saveProfilePictureAction({
          clientId: data.clientId,
          imageUrl: upJson.url!,
          updateSidebar: applySidebar,
          numberIds: selectedNumberIds,
        }),
      );

      toastResult(res);
      const outcomeItems = "results" in res && Array.isArray(res.results) ? res.results : [];
      setLastOutcomes({
        summary: res.message ?? (res.ok ? "Saved" : "Failed"),
        ok: res.ok,
        items: outcomeItems,
      });

      if (res.ok) {
        closeEditor();
        router.refresh();
      }
    } finally {
      setSavingCrop(false);
    }
  };

  const handleImportFromWhatsApp = (num: NumberProfilePhotoState) => {
    if (!data.canChange) return;
    setErrorMsg(null);
    start(async () => {
      const res = await safeAction(() => importWhatsAppDpToSidebarAction({ clientId: data.clientId, numberId: num.id }));
      toastResult(res);
      if (res.ok) router.refresh();
    });
  };

  const handleRemoveSidebarDp = async () => {
    if (!data.canChange || !data.logoUrl) return;
    const confirmed = await confirmAction({
      title: isTa ? "சைட்பார் DP-ஐ நீக்கவா?" : "Remove sidebar profile photo?",
      message: isTa
        ? `இடது பக்க மெனுவில் உள்ள படம் நீக்கப்பட்டு "${initialsFor(data.clientName)}" எழுத்துக்கள் காட்டப்படும். WhatsApp எண்களில் உள்ள DP மாறாது.`
        : `This removes your portal sidebar avatar and restores "${initialsFor(data.clientName)}" initials. Your WhatsApp Business numbers will keep their existing DP.`,
      confirmLabel: isTa ? "நீக்கு" : "Remove",
      danger: true,
    });
    if (!confirmed) return;

    start(async () => {
      const res = await safeAction(() => removeSidebarProfilePictureAction({ clientId: data.clientId }));
      toastResult(res);
      if (res.ok) router.refresh();
    });
  };

  const initials = initialsFor(data.clientName);
  const firstImportable = data.numbers.find((n) => n.metaProfilePictureUrl);
  const isDemo = data.workspaceMode === "DEMO";

  return (
    <Card id="profile-picture" className="card-3d" style={{ scrollMarginTop: 80 }}>
      <CardHeader
        tone="brand"
        icon={<Store3D />}
        title="Business & WhatsApp Profile Picture (DP)"
        titleTa="வணிகம் & WhatsApp சுயவிவரப் படம் (DP)"
        description="Set the profile photo shown beside your business name in the left menu and push a square 1:1 DP directly to your connected WhatsApp Cloud API numbers."
        descriptionTa="இடது பக்க மெனுவில் உங்கள் வணிகப் பெயரின் அருகில் காட்டப்படும் படத்தையும், இணைக்கப்பட்ட WhatsApp எண்களின் உண்மையான DP-யையும் இங்கிருந்து அமைக்கலாம்."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              loading={refreshing}
              onClick={() => startRefresh(() => router.refresh())}
              title={isTa ? "Meta-விலிருந்து தற்போதைய DP-ஐப் புதுப்பிக்கவும்" : "Refresh live WhatsApp profile photos from Meta"}
            >
              <RefreshCw className="size-3.5" />
              <T ta="புதுப்பி">Refresh</T>
            </Button>
            {data.canChange && !loadedImg && (
              <Button variant="primary" size="sm" onClick={() => fileInputRef.current?.click()}>
                <Upload className="size-3.5" />
                <T ta={data.logoUrl ? "புதிய DP மாற்று" : "DP பதிவேற்று"}>
                  {data.logoUrl ? "Change DP" : "Upload DP"}
                </T>
              </Button>
            )}
          </div>
        }
      />

      <input
        ref={fileInputRef}
        type="file"
        accept={ANY_IMAGE_ACCEPT}
        className="hidden"
        aria-label="Choose profile picture file"
        data-testid="dp-file-input"
        onChange={(e) => handleFileChosen(e.target.files?.[0])}
      />

      <div className="space-y-4 px-4 pb-4 pt-3 sm:px-5 sm:pb-5">
        {isDemo && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-xs text-ink-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber-500" />
            <div>
              <span className="font-semibold text-ink"><T ta="டெமோ பயன்முறை: ">Demo workspace: </T></span>
              <T ta="இடது பக்க மெனு DP உண்மையாகச் சேமிக்கப்படும்; WhatsApp எண் DP புதுப்பிப்பு டெமோவாக உருவகப்படுத்தப்படும்.">
                Portal sidebar DP saves live in your menu, while Meta WhatsApp DP syncs are safely simulated.
              </T>
            </div>
          </div>
        )}

        {errorMsg && (
          <div role="alert" className="flex items-start justify-between gap-2 rounded-xl border border-danger-border bg-danger-bg px-3.5 py-2.5 text-xs text-danger">
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
            <button type="button" onClick={() => setErrorMsg(null)} aria-label="Dismiss" className="opacity-70 hover:opacity-100">
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {lastOutcomes && (
          <div
            data-testid="dp-outcome-banner"
            className={cn(
              "rounded-xl border px-3.5 py-2.5 text-xs",
              lastOutcomes.ok
                ? "border-emerald-500/25 bg-emerald-500/10 text-ink"
                : "border-danger-border bg-danger-bg text-danger",
            )}
          >
            <div className="flex items-center justify-between gap-2 font-semibold">
              <span className="flex items-center gap-1.5">
                {lastOutcomes.ok ? <CheckCircle2 className="size-4 text-emerald-500" /> : <AlertCircle className="size-4" />}
                {lastOutcomes.summary}
              </span>
              <button type="button" onClick={() => setLastOutcomes(null)} aria-label="Close notice" className="opacity-70 hover:opacity-100">
                <X className="size-3.5" />
              </button>
            </div>
            {lastOutcomes.items.length > 0 && (
              <ul className="mt-2 space-y-1 border-t border-line/60 pt-2">
                {lastOutcomes.items.map((item) => (
                  <li key={item.numberId} className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-2">
                    <span className={cn("font-semibold", item.ok ? "text-emerald-600 dark:text-emerald-400" : "text-danger")}>
                      {item.ok ? (item.simulated ? "• Demo OK" : "• Synced") : "• Failed"}
                    </span>
                    <span className="font-medium text-ink">
                      {item.label}
                      {item.displayPhone ? ` (${item.displayPhone})` : ""}
                    </span>
                    {item.error && <span className="text-danger">— {item.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Interactive Crop & Dual Preview Studio */}
        {loadedImg && (
          <div
            data-testid="dp-crop-studio"
            className="rounded-card border border-brand/35 bg-sunken/50 p-3.5 sm:p-4"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-ink">
                  <T ta="1:1 சதுரமாகச் சரிசெய்து முன்னோட்டம் பார்க்கவும்">Adjust 1:1 Square Crop &amp; Preview</T>
                </h3>
                <p className="text-xs text-muted">
                  <T ta="படத்தை இழுத்து நகர்த்தவும், பெரிதாக்கவும் — WhatsApp வட்டத்திற்குள் முக்கிய பகுதி சரியாக உள்ளதா எனப் பார்க்கவும்.">
                    Drag image to center it. Dashed ring marks WhatsApp’s circular DP crop (exports 640×640 JPEG).
                  </T>
                </p>
              </div>
              <Button variant="ghost" size="sm" onClick={closeEditor} disabled={savingCrop}>
                <X className="size-3.5" />
                <T ta="ரத்து செய்">Cancel</T>
              </Button>
            </div>

            <div className="grid min-w-0 grid-cols-1 gap-5 md:grid-cols-[auto_minmax(0,1fr)]">
              {/* Left column: interactive 1:1 crop viewport + zoom & fit controls */}
              <div className="flex flex-col items-center gap-3">
                <div className="relative select-none overflow-hidden rounded-2xl border-2 border-brand/50 bg-panel shadow-sm" style={{ width: CROP_BOX, height: CROP_BOX }}>
                  <canvas
                    ref={cropCanvasRef}
                    style={{ width: CROP_BOX, height: CROP_BOX }}
                    className="block touch-none cursor-grab active:cursor-grabbing"
                    onPointerDown={(e) => {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      dragRef.current = {
                        pointerId: e.pointerId,
                        startX: e.clientX,
                        startY: e.clientY,
                        baseX: crop.offsetX,
                        baseY: crop.offsetY,
                      };
                    }}
                    onPointerMove={(e) => {
                      if (!dragRef.current || dragRef.current.pointerId !== e.pointerId) return;
                      const dx = e.clientX - dragRef.current.startX;
                      const dy = e.clientY - dragRef.current.startY;
                      updateCrop((prev) => ({
                        ...prev,
                        offsetX: dragRef.current!.baseX + dx,
                        offsetY: dragRef.current!.baseY + dy,
                      }));
                    }}
                    onPointerUp={(e) => {
                      if (dragRef.current?.pointerId === e.pointerId) {
                        dragRef.current = null;
                      }
                    }}
                    onPointerCancel={() => {
                      dragRef.current = null;
                    }}
                  />
                  {/* Circular safe-zone guide */}
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-full border-2 border-dashed border-white/85 shadow-[0_0_0_9999px_rgba(0,0,0,0.22)]"
                  />
                </div>

                <div className="w-full max-w-[240px] space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-muted"><T ta="அளவு (Zoom)">Zoom</T></span>
                    <span className="tabular-nums text-ink">{crop.zoom.toFixed(2)}×</span>
                  </div>
                  <input
                    type="range"
                    min={crop.fitMode === "contain" ? 0.75 : 1}
                    max={3}
                    step={0.05}
                    value={crop.zoom}
                    aria-label="Zoom profile picture"
                    className="w-full accent-brand"
                    onChange={(e) => {
                      const nextZoom = Number(e.target.value);
                      updateCrop((prev) => ({ ...prev, zoom: nextZoom }));
                    }}
                  />
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        updateCrop(() => ({ fitMode: "cover", zoom: 1, offsetX: 0, offsetY: 0 }))
                      }
                      className={cn(
                        "rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition",
                        crop.fitMode === "cover"
                          ? "border-brand bg-brand-soft text-brand-deep"
                          : "border-line bg-panel text-muted hover:text-ink",
                      )}
                    >
                      <T ta="படம் முழுமையாக">Fill square</T>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateCrop(() => ({ fitMode: "contain", zoom: 1, offsetX: 0, offsetY: 0 }))
                      }
                      className={cn(
                        "rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition",
                        crop.fitMode === "contain"
                          ? "border-brand bg-brand-soft text-brand-deep"
                          : "border-line bg-panel text-muted hover:text-ink",
                      )}
                    >
                      <T ta="முழு லோகோ பொருத்து">Fit whole logo</T>
                    </button>
                  </div>
                </div>
              </div>

              {/* Right column: dual live preview + target selectors + save button */}
              <div className="flex min-w-0 flex-col justify-between gap-4">
                <div className="space-y-3">
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted">
                    <T ta="நேரடி முன்னோட்டம்">Live Previews</T>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    {/* Sidebar Preview */}
                    <div className="rounded-xl border border-line bg-panel p-2.5">
                      <div className="mb-1.5 text-[11px] font-medium text-muted">
                        <T ta="தபால் இடது மெனு DP">Thabaal Left Sidebar</T>
                      </div>
                      <div className="flex items-center gap-2.5 rounded-lg bg-sunken px-2.5 py-2">
                        {previewDataUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- live canvas preview data URL
                          <img src={previewDataUrl} alt="" className="size-8 shrink-0 rounded-control object-cover ring-1 ring-line" />
                        ) : (
                          <span className="grid size-8 shrink-0 place-items-center rounded-control bg-brand-soft text-xs font-bold text-ink ring-1 ring-line">
                            {initials}
                          </span>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-ink">{data.clientName}</div>
                          <div className="truncate text-[10px] text-emerald-600 dark:text-emerald-400">
                            <T ta="WhatsApp இணைக்கப்பட்டுள்ளது">WhatsApp connected</T>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* WhatsApp Profile Preview */}
                    <div className="rounded-xl border border-line bg-panel p-2.5">
                      <div className="mb-1.5 text-[11px] font-medium text-muted">
                        <T ta="WhatsApp வட்ட DP">WhatsApp Business DP</T>
                      </div>
                      <div className="flex items-center gap-2.5 rounded-lg bg-[#075e54] px-2.5 py-2 text-white">
                        {previewDataUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- live canvas preview data URL
                          <img src={previewDataUrl} alt="" className="size-9 shrink-0 rounded-full object-cover ring-1 ring-white/30" />
                        ) : (
                          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-white/15 text-xs font-bold">
                            {initials}
                          </span>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold">{data.clientName}</div>
                          <div className="truncate text-[10px] text-white/75">
                            <T ta="வணிகக் கணக்கு">Business account</T>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Destination toggles */}
                  <div className="space-y-2 pt-1">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted">
                      <T ta="எங்கெல்லாம் மாற்ற வேண்டும்?">Apply this DP to</T>
                    </div>

                    <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-line bg-panel px-3 py-2 text-xs transition hover:border-line-strong">
                      <input
                        type="checkbox"
                        checked={applySidebar}
                        onChange={(e) => setApplySidebar(e.target.checked)}
                        className="size-4 accent-brand"
                      />
                      <Store className="size-4 shrink-0 text-brand-deep" />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-ink">
                          <T ta="இடது பக்க மெனு வணிகப் படம் (Sidebar DP)">Left Sidebar Business Avatar</T>
                        </div>
                        <div className="text-[11px] text-muted">
                          <T ta="இடது பக்கம் கீழே 'AM' / சுயவிவரப் படத்திற்குப் பதிலாகக் காட்டும்">Shows beside {data.clientName} at the bottom-left of Thabaal</T>
                        </div>
                      </div>
                    </label>

                    {data.numbers.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-line px-3 py-2 text-[11px] text-muted">
                        <T ta="இன்னும் WhatsApp எண் இணைக்கப்படவில்லை — தற்போது சைட்பார் DP மட்டும் சேமிக்கப்படும்.">
                          No WhatsApp Cloud API number connected yet — saving to Portal Sidebar only.
                        </T>
                      </div>
                    ) : (
                      <div className="space-y-1.5 rounded-xl border border-line bg-panel p-2.5">
                        <div className="flex items-center justify-between gap-2 px-1">
                          <span className="text-[11px] font-semibold text-ink-2">
                            <T ta="WhatsApp எண்கள்">Connected WhatsApp Numbers</T>
                          </span>
                          {connectedIds.length > 1 && (
                            <button
                              type="button"
                              className="text-[11px] font-semibold text-brand-deep hover:underline"
                              onClick={() =>
                                setSelectedNumberIds(
                                  selectedNumberIds.length === connectedIds.length ? [] : connectedIds,
                                )
                              }
                            >
                              {selectedNumberIds.length === connectedIds.length ? (
                                <T ta="அனைத்தையும் நீக்கு">Deselect all</T>
                              ) : (
                                <T ta="அனைத்தையும் தேர்ந்தெடு">Select all ({connectedIds.length})</T>
                              )}
                            </button>
                          )}
                        </div>
                        {data.numbers.map((num) => {
                          const checked = selectedNumberIds.includes(num.id);
                          return (
                            <label
                              key={num.id}
                              className={cn(
                                "flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-xs transition",
                                num.connected ? "cursor-pointer hover:bg-sunken" : "cursor-not-allowed opacity-60",
                              )}
                            >
                              <input
                                type="checkbox"
                                disabled={!num.connected}
                                checked={checked && num.connected}
                                onChange={() => toggleNumber(num.id)}
                                className="size-4 accent-brand"
                              />
                              <Smartphone className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span className="min-w-0 flex-1 truncate font-medium text-ink">
                                {num.label}
                                {num.displayPhone ? ` · ${num.displayPhone}` : ""}
                              </span>
                              {num.isDefault && <Badge tone="brand">Default</Badge>}
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                  <Button variant="secondary" size="sm" onClick={closeEditor} disabled={savingCrop}>
                    <T ta="ரத்து செய்">Cancel</T>
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    loading={savingCrop}
                    disabled={!applySidebar && selectedNumberIds.length === 0}
                    data-testid="dp-save-btn"
                    onClick={handleSaveCroppedDp}
                  >
                    <Check className="size-3.5" />
                    <T ta="DP சேமி & பொருத்து">Save &amp; Apply DP</T>
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Current Portal Sidebar Avatar + Connected WhatsApp Numbers overview */}
        <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Card 1: Portal Sidebar Business DP */}
          <div className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-line bg-sunken/40 p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                {data.logoUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element -- tenant logo/DP of any size
                  <img
                    src={data.logoUrl}
                    alt={`${data.clientName} DP`}
                    data-testid="settings-sidebar-dp-img"
                    className="size-14 shrink-0 rounded-xl object-cover ring-1 ring-line"
                  />
                ) : (
                  <span
                    data-testid="settings-sidebar-dp-initials"
                    className="grid size-14 shrink-0 place-items-center rounded-xl bg-brand-soft font-title text-lg font-bold text-ink ring-1 ring-line"
                  >
                    {initials}
                  </span>
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-semibold text-ink">
                      <T ta="இடது மெனு வணிகப் படம்">Portal Sidebar DP</T>
                    </span>
                    <Badge tone={data.logoUrl ? "green" : "gray"} dot>
                      {data.logoUrl ? (isTa ? "படம் உள்ளது" : "Custom DP") : isTa ? "எழுத்துக்கள் (Initials)" : "Initials"}
                    </Badge>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    <T ta="தபால் இடது பக்க கீழ் மெனுவில் வணிகப் பெயரின் அருகில் காட்டப்படும்.">
                      Displayed beside {data.clientName} at the bottom-left of your portal sidebar.
                    </T>
                  </p>
                </div>
              </div>
            </div>

            {data.canChange && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending || savingCrop}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImageIcon className="size-3.5" />
                  <T ta={data.logoUrl ? "படத்தை மாற்று" : "படம் பதிவேற்று"}>
                    {data.logoUrl ? "Upload new photo" : "Choose photo"}
                  </T>
                </Button>

                {!data.logoUrl && firstImportable && (
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={pending}
                    onClick={() => handleImportFromWhatsApp(firstImportable)}
                  >
                    <Download className="size-3.5" />
                    <T ta="WhatsApp DP-ஐ இங்கு பயன்படுத்து">Use WhatsApp DP</T>
                  </Button>
                )}

                {data.logoUrl && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending || savingCrop}
                    className="text-danger hover:bg-danger-bg hover:text-danger"
                    data-testid="dp-remove-sidebar-btn"
                    onClick={handleRemoveSidebarDp}
                  >
                    <Trash2 className="size-3.5" />
                    <T ta="நீக்கு">Remove</T>
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Card 2: Connected WhatsApp Numbers & Live Meta DPs */}
          <div className="flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-line bg-sunken/40 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold text-ink">
                <T ta="இணைக்கப்பட்ட WhatsApp எண் DP">WhatsApp Number Profile Photos</T>
              </span>
              <Badge tone="gray">{data.numbers.length}</Badge>
            </div>

            {data.numbers.length === 0 ? (
              <p className="text-xs text-muted">
                <T ta="WhatsApp Cloud எண் எதுவும் இன்னும் இணைக்கப்படவில்லை. 'Manage Integration' மூலம் இணைத்த பிறகு நேரடியாக இங்கிருந்து WhatsApp DP மாற்றலாம்.">
                  No WhatsApp Business number connected yet. Once connected, you can view and update each number’s official WhatsApp DP right here.
                </T>
              </p>
            ) : (
              <div className="space-y-2">
                {data.numbers.map((num) => (
                  <div
                    key={num.id}
                    data-testid={`wa-number-dp-${num.id}`}
                    className="flex min-w-0 items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2"
                  >
                    {num.metaProfilePictureUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- live Meta WhatsApp profile picture preview
                      <img
                        src={num.metaProfilePictureUrl}
                        alt={`${num.label} WhatsApp DP`}
                        className="size-10 shrink-0 rounded-full object-cover ring-1 ring-line"
                      />
                    ) : (
                      <span className="grid size-10 shrink-0 place-items-center rounded-full bg-sunken text-xs font-bold text-muted ring-1 ring-line">
                        {initialsFor(num.verifiedName || num.label || data.clientName)}
                      </span>
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-ink">
                          {num.label}
                          {num.displayPhone ? ` · ${num.displayPhone}` : ""}
                        </span>
                        {num.isDefault && <Badge tone="brand">Default</Badge>}
                        {num.metaProfilePictureUrl && (
                          <Badge tone="green" dot>{isTa ? "WhatsApp நேரடி DP" : "Live DP"}</Badge>
                        )}
                        {num.simulated && (
                          <Badge tone="gray">{isTa ? "டெமோ" : "Demo"}</Badge>
                        )}
                      </div>
                      {num.verifiedName && (
                        <div className="truncate text-[11px] text-muted">{num.verifiedName}</div>
                      )}
                      {num.metaError && (
                        <div className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
                          {num.metaError}
                        </div>
                      )}
                    </div>

                    {data.canChange && num.metaProfilePictureUrl && (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pending || savingCrop}
                        onClick={() => handleImportFromWhatsApp(num)}
                        title={isTa ? "இந்த WhatsApp DP-ஐ இடது பக்க மெனுவுக்கு காப்பி செய்" : "Copy this WhatsApp DP to Sidebar"}
                      >
                        <Download className="size-3.5" />
                        <span className="hidden sm:inline"><T ta="சைட்பாருக்கு">To Sidebar</T></span>
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
