"use client";

import { ExternalLink, FileText, ImageOff, Mic, Play, X } from "@/components/icons";
import { useEffect, useState } from "react";

/**
 * A photo, voice note, video or document a customer sent, loaded through tenant-authorized `/api/media/[id]`.
 * Includes click-to-zoom lightbox for images and graceful fallback when Meta expires older media (~30 days).
 */
export function ReplyMedia({
  id,
  type,
  filename,
  onOpenLightbox,
}: {
  id: string;
  type: string | null;
  filename?: string | null;
  onOpenLightbox?: (src: string, alt: string) => void;
}) {
  const [gone, setGone] = useState(false);
  const src = `/api/media/${id}`;
  if (gone) {
    return (
      <p className="mt-1.5 inline-flex items-center gap-1.5 rounded-control bg-black/[0.05] dark:bg-white/[0.08] px-2.5 py-1.5 text-xs text-muted">
        <ImageOff aria-hidden className="size-3.5 shrink-0" />{" "}
        {type === "audio"
          ? "Voice note"
          : type === "video"
            ? "Video"
            : type === "document"
              ? "Document"
              : "Photo"}{" "}
        no longer available from WhatsApp
      </p>
    );
  }
  if (type === "image" || type === "sticker") {
    return (
      <div className="wa-media-frame">
        {onOpenLightbox ? (
          <button
            type="button"
            onClick={() => onOpenLightbox(src, type === "sticker" ? "Sticker" : "Photo from customer")}
            className="wa-img block w-full text-left border-0 bg-transparent p-0 cursor-zoom-in"
            aria-label="Enlarge image"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- streamed from Meta, not optimisable */}
            <img
              src={src}
              alt={type === "sticker" ? "WhatsApp sticker" : "Photo from customer"}
              loading="lazy"
              onError={() => setGone(true)}
              className={type === "sticker" ? "max-h-36 w-auto" : undefined}
            />
          </button>
        ) : (
          <a href={src} target="_blank" rel="noreferrer" className="wa-img block w-fit">
            {/* eslint-disable-next-line @next/next/no-img-element -- streamed from Meta, not optimisable */}
            <img src={src} alt="Photo from the customer" loading="lazy" onError={() => setGone(true)} />
          </a>
        )}
      </div>
    );
  }
  if (type === "audio") {
    return (
      <div className="wa-audio-card">
        <span className="wa-audio-icon" aria-hidden>
          <Mic className="size-4" />
        </span>
        <audio controls preload="none" src={src} onError={() => setGone(true)} className="wa-audio-el" />
      </div>
    );
  }
  if (type === "video") {
    return (
      <div className="wa-video-frame">
        <video controls preload="none" src={src} onError={() => setGone(true)} className="wa-video-el" />
        <span className="wa-video-badge" aria-hidden>
          <Play className="size-3" /> Video
        </span>
      </div>
    );
  }
  return (
    <a href={src} target="_blank" rel="noreferrer" className="wa-file">
      <FileText aria-hidden className="size-4 shrink-0 text-[#00a884]" />
      <span className="min-w-0 flex-1 truncate">{filename || "Document attachment"}</span>
      <ExternalLink aria-hidden className="size-3.5 shrink-0 opacity-65" />
    </a>
  );
}

/** Shared lightbox modal for viewing inbound/outbound images at full resolution inside Chats. */
export function MediaLightbox({
  src,
  alt,
  onClose,
}: {
  src: string | null;
  alt?: string;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [src, onClose]);

  if (!src) return null;
  return (
    <div
      className="wa-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || "Image preview"}
      onClick={onClose}
    >
      <div className="wa-lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <a href={src} target="_blank" rel="noreferrer" className="wa-lightbox-btn" title="Open original">
          <ExternalLink className="size-4" /> Open original
        </a>
        <button type="button" onClick={onClose} className="wa-lightbox-btn" aria-label="Close preview">
          <X className="size-5" />
        </button>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt || "Preview"} className="wa-lightbox-img" onClick={(e) => e.stopPropagation()} />
    </div>
  );
}
