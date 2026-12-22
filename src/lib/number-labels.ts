/**
 * Standard, consistent WhatsApp number naming across Thabaal.
 *
 * Uses simple, client-friendly ordinal labels:
 *   1st -> "Main Number"
 *   2nd -> "Secondary Number"
 *   3rd -> "Third Number"
 *   4th -> "Fourth Number"
 *   5th -> "Fifth Number"
 *   6th -> "Sixth Number"
 *   N+  -> "Number N"
 *
 * Safe to import from both Server and Client components (no server-only dependency).
 */

const ORDINAL_NAMES = [
  "Main Number",
  "Secondary Number",
  "Third Number",
  "Fourth Number",
  "Fifth Number",
  "Sixth Number",
] as const;

/** Default ordinal label for a 0-based number index (0 = Main Number, 1 = Secondary Number, ...). */
export function ordinalNumberLabel(index: number): string {
  const safe = Number.isFinite(index) && index >= 0 ? Math.floor(index) : 0;
  return ORDINAL_NAMES[safe] ?? `Number ${safe + 1}`;
}

const GENERIC_MAIN_RE = /^(?:owner\s*[-–—]\s*)?(?:main|primary|default)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_SECONDARY_RE = /^(?:secondary|second|2nd|backup)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_THIRD_RE = /^(?:third|3rd)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_FOURTH_RE = /^(?:fourth|4th)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_FIFTH_RE = /^(?:fifth|5th)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_SIXTH_RE = /^(?:sixth|6th)(?:\s+(?:account|store|branch|number|line))?$/i;
const GENERIC_WA_RE = /^whatsapp(?:\s+number)?$/i;

/**
 * Normalizes generic/branch/store number labels (e.g., "Main", "Main Store", "Secondary Branch",
 * "Owner - Main account", or a non-default 2nd number accidentally labeled "Main") into clean
 * ordinal labels ("Main Number", "Secondary Number", "Third Number", "Fourth Number", ...),
 * while preserving any distinct custom business label.
 */
export function normalizeNumberName(
  rawLabel: string | null | undefined,
  opts?: { index?: number; isDefault?: boolean },
): string {
  const trimmed = (rawLabel ?? "").trim();
  const hasIndex = typeof opts?.index === "number" && Number.isFinite(opts.index) && opts.index >= 0;
  const idx = hasIndex ? Math.floor(opts!.index!) : 0;

  if (!trimmed || GENERIC_WA_RE.test(trimmed)) {
    return opts?.isDefault ? "Main Number" : ordinalNumberLabel(idx);
  }

  if (GENERIC_MAIN_RE.test(trimmed)) {
    // If a non-default 2nd/3rd/4th number was accidentally saved as "Main", show its true ordinal ("Secondary Number", etc.)
    if (opts?.isDefault === false && hasIndex && idx > 0) {
      return ordinalNumberLabel(idx);
    }
    return "Main Number";
  }

  if (GENERIC_SECONDARY_RE.test(trimmed)) {
    return hasIndex && idx >= 2 ? ordinalNumberLabel(idx) : "Secondary Number";
  }
  if (GENERIC_THIRD_RE.test(trimmed)) return "Third Number";
  if (GENERIC_FOURTH_RE.test(trimmed)) return "Fourth Number";
  if (GENERIC_FIFTH_RE.test(trimmed)) return "Fifth Number";
  if (GENERIC_SIXTH_RE.test(trimmed)) return "Sixth Number";

  return trimmed;
}

/** Formats a number for selectors and lists: "Main Number · +91 96294 41333" (without duplicating the phone). */
export function formatNumberWithPhone(
  n: { label: string; displayPhone: string | null; isDefault?: boolean },
  index?: number,
): string {
  const name = normalizeNumberName(n.label, { index, isDefault: n.isDefault });
  const phone = n.displayPhone?.trim() || "";
  if (!phone) return name;
  return name.includes(phone) ? name : `${name} · ${phone}`;
}
