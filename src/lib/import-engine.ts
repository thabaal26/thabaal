import "server-only";
import fs from "node:fs";
import { parse } from "csv-parse";
import Excel from "exceljs";
import { fieldKey, MAX_FIELDS, RESERVED_FIELD_KEYS, readFields, type CustomField } from "./custom-fields";
import { db } from "./db";
import { normalizePhone, readPhones } from "./phone";
import { getSpoolFilePath } from "./import-storage";

// ==========================================
// BILINGUAL TAMIL & ENGLISH COLUMN MATCHER
// ==========================================

export type TargetField = "phone" | "name" | "location" | "region" | "tags" | "purchases";

const FIELD_PATTERNS: Record<TargetField, RegExp> = {
  phone: /^(phone|mobile|cell|whatsapp|contact|number|ph|mob|தொலைபேசி|கைபேசி|வாட்ஸ்அப்|எண்|செல்\s*எண்)$/i,
  name: /^(name|customer|client|party|buyer|person|full\s*name|பெயர்|வாடிக்கையாளர்\s*பெயர்|நபர்|பார்ட்டி\s*பெயர்)$/i,
  location: /^(area|location|place|town|city|village|street|suburb|address|ஊர்|பகுதி|இடம்|நகரம்|கிராமம்|முகவரி)$/i,
  region: /^(region|zone|district|state|route|division|மாவட்டம்|மண்டலம்|பிரிவு)$/i,
  tags: /^(tag|tags|group|category|segment|type|label|குழு|வகை)$/i,
  purchases: /^(items|products|orders|purchases|goods|oil\s*type|பொருட்கள்|வாங்கியவை|எண்ணெய்\s*வகை)$/i,
};

/** Normalizes header string for dictionary comparison */
export function normalizeHeader(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[_\-./\\()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Scores a column header against standard fields (0.0 to 1.0) */
export function matchHeaderToField(header: string): { field: TargetField | null; score: number } {
  const norm = normalizeHeader(header);
  if (!norm) return { field: null, score: 0 };

  for (const [field, regex] of Object.entries(FIELD_PATTERNS) as [TargetField, RegExp][]) {
    if (regex.test(norm)) return { field, score: 1.0 };
    // Partial substring match
    if (norm.split(" ").some((word) => regex.test(word))) {
      return { field, score: 0.85 };
    }
  }
  return { field: null, score: 0 };
}

/**
 * Sanitizes potential CSV/Excel formula injection (CWE-1236 / DDE Injection).
 * If a string begins with dangerous prefix characters (=, +, -, @, \t, \r),
 * prepend a single quote (') to neutralize execution when opened in Excel/Sheets.
 */
export function sanitizeFormulaInjection(val: string): string {
  if (!val || val.length === 0) return "";
  const raw = String(val);
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const dangerousChars = ["=", "+", "-", "@", "\t", "\r"];
  const startsWithDangerous = dangerousChars.includes(raw[0]) || dangerousChars.includes(trimmed[0]);

  if (startsWithDangerous) {
    // If it's a valid international phone number (e.g. +91 98888 12345 or +123456789), leave as is
    if (/^\+[\d\s\-()]{7,20}$/.test(trimmed)) {
      return trimmed;
    }
    // If it's a valid decimal or integer number (e.g. -15 or -0.5), leave as is
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return trimmed;
    }
    return `'${trimmed}`;
  }
  return trimmed;
}

/** Formats a potentially scientific notation phone number or Excel float, and prevents formula injection */
export function cleanRawCellValue(cell: any): string {
  if (cell === null || cell === undefined) return "";
  let str = "";
  if (typeof cell === "number") {
    // Check if integer or scientific notation
    str = Number.isFinite(cell) ? Math.floor(cell).toFixed(0) : String(cell);
  } else if (typeof cell === "object") {
    // ExcelJS formula or rich text
    if (cell.result !== undefined && cell.result !== null) {
      str = cleanRawCellValue(cell.result);
    } else if (cell.richText && Array.isArray(cell.richText)) {
      str = cell.richText.map((t: any) => t.text || "").join("");
    } else if (cell.text !== undefined) {
      str = String(cell.text);
    } else {
      str = String(cell);
    }
  } else {
    str = String(cell);
  }

  return sanitizeFormulaInjection(str);
}

// ==========================================
// FILE INSPECTION (SHEETS & HEADERS)
// ==========================================

export type DetectedSheet = {
  name: string;
  rowCountEstimate: number;
  headerRowIndex: number; // 0-indexed
  headers: string[];
  suggestedMapping: Record<TargetField, number>; // field -> colIndex
  sampleRows: string[][];
};

export async function inspectFileStructure(filePath: string, format: string): Promise<DetectedSheet[]> {
  const upperFormat = format.toUpperCase();

  if (upperFormat === "CSV" || upperFormat === "TSV" || upperFormat === "TXT") {
    return inspectCsvFile(filePath);
  }
  if (upperFormat === "XLSX" || upperFormat === "XLSM") {
    return inspectXlsxFile(filePath);
  }
  throw new Error(`Unsupported format for inspection: ${format}`);
}

async function inspectCsvFile(filePath: string): Promise<DetectedSheet[]> {
  const sampleLines: string[][] = [];
  const stream = fs.createReadStream(filePath);
  const parser = stream.pipe(
    parse({
      relax_quotes: true,
      relax_column_count: true,
      skip_empty_lines: false,
      to_line: 30, // inspect first 30 lines
    })
  );

  for await (const row of parser) {
    sampleLines.push(row.map((c: any) => cleanRawCellValue(c)));
  }

  const { headerRowIndex, headers } = findBestHeaderRow(sampleLines);
  const suggestedMapping = suggestColumnMapping(headers);

  return [
    {
      name: "Sheet1",
      rowCountEstimate: Math.max(1, sampleLines.length - headerRowIndex - 1),
      headerRowIndex,
      headers,
      suggestedMapping,
      sampleRows: sampleLines.slice(headerRowIndex + 1, headerRowIndex + 11),
    },
  ];
}

async function inspectXlsxFile(filePath: string): Promise<DetectedSheet[]> {
  const workbook = new Excel.Workbook();
  // Using workbook reader for metadata
  await workbook.xlsx.readFile(filePath);
  const results: DetectedSheet[] = [];

  for (const sheet of workbook.worksheets) {
    const rows: string[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber <= 30) {
        const rowVals: string[] = [];
        row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          rowVals[colNumber - 1] = cleanRawCellValue(cell.value);
        });
        rows.push(rowVals);
      }
    });

    const { headerRowIndex, headers } = findBestHeaderRow(rows);
    const suggestedMapping = suggestColumnMapping(headers);

    results.push({
      name: sheet.name,
      rowCountEstimate: Math.max(0, sheet.rowCount - headerRowIndex - 1),
      headerRowIndex,
      headers,
      suggestedMapping,
      sampleRows: rows.slice(headerRowIndex + 1, headerRowIndex + 11),
    });
  }
  return results;
}

/** Heuristic Header Row Hunting across first 25 rows */
function findBestHeaderRow(rows: string[][]): { headerRowIndex: number; headers: string[] } {
  let bestRow = 0;
  let bestScore = -1;

  for (let r = 0; r < Math.min(25, rows.length); r++) {
    const row = rows[r] || [];
    if (!row.length) continue;

    let textCells = 0;
    let matchHits = 0;
    let totalNonEmpty = 0;

    for (const cell of row) {
      const text = cell.trim();
      if (!text) continue;
      totalNonEmpty++;
      if (isNaN(Number(text))) textCells++;
      if (matchHeaderToField(text).score > 0.7) matchHits++;
    }

    if (totalNonEmpty === 0) continue;
    const score = (matchHits / totalNonEmpty) * 0.6 + (textCells / totalNonEmpty) * 0.4;
    if (score > bestScore) {
      bestScore = score;
      bestRow = r;
    }
  }

  const rawHeaders = rows[bestRow] || [];
  const headers = rawHeaders.map((h, i) => (h && h.trim() ? h.trim() : `Column ${i + 1}`));
  return { headerRowIndex: bestRow, headers };
}

function suggestColumnMapping(headers: string[]): Record<TargetField, number> {
  const mapping = {} as Record<TargetField, number>;
  const assigned = new Set<number>();

  for (const field of ["phone", "name", "location", "region", "tags", "purchases"] as TargetField[]) {
    let bestIndex = -1;
    let bestScore = 0;

    headers.forEach((h, idx) => {
      if (assigned.has(idx)) return;
      const { field: matchedField, score } = matchHeaderToField(h);
      if (matchedField === field && score > bestScore) {
        bestScore = score;
        bestIndex = idx;
      }
    });

    if (bestIndex >= 0) {
      mapping[field] = bestIndex;
      assigned.add(bestIndex);
    }
  }
  return mapping;
}

// ==========================================
// STAGING ENGINE (STREAMING & ROW CLASSIFIER)
// ==========================================

export const MAX_IMPORT_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
export const MAX_IMPORT_ROWS = 50_000; // 50,000 rows

export type CustomColumnMapping = { colIndex: number; key: string; label: string };

export async function stageImportFile(
  batchId: string,
  fileId: string,
  clientId: string,
  filePath: string,
  format: string,
  headerRowIndex: number,
  mapping: Record<string, number>,
  defaultTags: string[] = [],
  selectedSheet?: string | null,
  customColumns: CustomColumnMapping[] = []
): Promise<{ total: number; valid: number; invalid: number; ambiguous: number }> {
  if (fs.existsSync(filePath)) {
    const fileStat = fs.statSync(filePath);
    if (fileStat.size > MAX_IMPORT_FILE_SIZE) {
      throw new Error(`File size (${(fileStat.size / 1024 / 1024).toFixed(1)} MB) exceeds maximum supported limit of 50 MB.`);
    }
  }

  const phoneIdx = mapping.phone ?? -1;
  const nameIdx = mapping.name ?? -1;
  const locationIdx = mapping.location ?? -1;
  const regionIdx = mapping.region ?? -1;
  const tagIdx = mapping.tags ?? -1;
  const purchasesIdx = mapping.purchases ?? -1;

  const cleanCustomCols: CustomColumnMapping[] = [];
  const seenCustomKeys = new Set<string>();
  for (const col of customColumns) {
    if (!col || typeof col.colIndex !== "number" || col.colIndex < 0) continue;
    const key = fieldKey(col.key || col.label || "");
    const label = (col.label || "").trim().slice(0, 40);
    if (!key || !label || seenCustomKeys.has(key)) continue;
    seenCustomKeys.add(key);
    cleanCustomCols.push({ colIndex: col.colIndex, key, label });
    if (cleanCustomCols.length >= MAX_FIELDS) break;
  }

  if (phoneIdx < 0) throw new Error("A phone column mapping is required.");

  let sourceRowNumber = 0;
  let currentSheetName = "Sheet1";
  let stagedCount = 0;
  let validCount = 0;
  let invalidCount = 0;
  let ambiguousCount = 0;
  let duplicateCount = 0;

  const seenPhonesInFile = new Set<string>();
  const chunk: any[] = [];
  const CHUNK_SIZE = 1000;

  const flushChunk = async () => {
    if (!chunk.length) return;
    await db.importStagingRecord.createMany({ data: chunk });
    chunk.length = 0;
    // Yield event loop
    await new Promise((r) => setImmediate(r));
  };

  const processRow = async (
    cells: string[],
    activeHeaderRow: number = headerRowIndex,
    pIdx: number = phoneIdx,
    nIdx: number = nameIdx,
    lIdx: number = locationIdx,
    rIdx: number = regionIdx,
    tIdx: number = tagIdx,
    purIdx: number = purchasesIdx,
    activeCustomCols: CustomColumnMapping[] = cleanCustomCols
  ) => {
    sourceRowNumber++;
    // Skip header and above
    if (sourceRowNumber <= activeHeaderRow + 1) return;

    const isEmpty = cells.every((c) => !c || !c.trim());
    if (isEmpty) return;

    if (stagedCount >= MAX_IMPORT_ROWS) {
      throw new Error(`Import row count exceeded maximum supported limit of ${MAX_IMPORT_ROWS.toLocaleString()} rows. Please split file into smaller batches.`);
    }

    const rawPhone = (cells[pIdx] ?? "").trim();
    const rawName = (nIdx >= 0 ? cells[nIdx] ?? "" : "").trim();
    const rawLocation = (lIdx >= 0 ? cells[lIdx] ?? "" : "").trim();
    const rawRegion = (rIdx >= 0 ? cells[rIdx] ?? "" : "").trim();
    const rawTags = (tIdx >= 0 ? cells[tIdx] ?? "" : "").trim();
    const rawPurchases = (purIdx >= 0 ? cells[purIdx] ?? "" : "").trim();

    // Parse phone candidates
    const { phones, bad } = readPhones(rawPhone);

    let classification: any = "VALID_SINGLE_NEW";
    let normalizedPhone: string | null = null;
    let candidatePhones: string[] = [];
    const validationErrors: string[] = [];

    if (phones.length === 0) {
      classification = "INVALID_RECORD";
      invalidCount++;
      validationErrors.push(bad.length ? `Unparseable phone value: "${bad.join(", ")}"` : "Missing phone number");
    } else if (phones.length > 1) {
      // PRIMARY_ACTIVE_ONLY policy: Select first phone as primary active recipient, retain candidates for audit
      normalizedPhone = phones[0];
      candidatePhones = phones;
      if (seenPhonesInFile.has(normalizedPhone)) {
        classification = "INTRA_FILE_DUPLICATE";
        duplicateCount++;
      } else {
        seenPhonesInFile.add(normalizedPhone);
        classification = "VALID_SINGLE_NEW";
        validCount++;
      }
    } else {
      normalizedPhone = phones[0];
      if (seenPhonesInFile.has(normalizedPhone)) {
        classification = "INTRA_FILE_DUPLICATE";
        duplicateCount++;
      } else {
        seenPhonesInFile.add(normalizedPhone);
        validCount++;
      }
    }

    const rowTags = [...new Set([...(rawTags ? rawTags.split(/[,;|]/).map((t) => t.trim()).filter(Boolean) : []), ...defaultTags])];

    let rowExtra: Record<string, string> | undefined;
    if (activeCustomCols.length > 0) {
      const built: Record<string, string> = {};
      for (const col of activeCustomCols) {
        if (RESERVED_FIELD_KEYS.has(col.key.toLowerCase())) continue;
        const val = (cells[col.colIndex] ?? "").trim().slice(0, 200);
        if (val) built[col.key] = val;
      }
      if (Object.keys(built).length > 0) rowExtra = built;
    }

    chunk.push({
      batchId,
      fileId,
      clientId,
      sourceRowNumber,
      sourceIdentity: `${fileId}:${currentSheetName}:${sourceRowNumber}`,
      rawRowData: {
        name: rawName,
        phone: rawPhone,
        location: rawLocation,
        tags: rawTags,
        purchases: rawPurchases,
        ...(rowExtra ? { extra: rowExtra } : {}),
      },
      normalizedData: { name: rawName || "Customer", phone: normalizedPhone, location: rawLocation || null },
      normalizedPhone,
      candidatePhones,
      name: rawName || "Customer",
      location: rawLocation || null,
      region: rawRegion || null,
      tags: rowTags,
      ...(rowExtra ? { extra: rowExtra } : {}),
      classification,
      validationErrors,
      reviewStatus: classification === "AMBIGUOUS_MULTI_PHONE" ? "PENDING" : "APPROVED",
    });

    stagedCount++;
    if (chunk.length >= CHUNK_SIZE) {
      await flushChunk();
    }
  };

  // Stream according to format
  const upperFormat = format.toUpperCase();
  if (upperFormat === "CSV" || upperFormat === "TSV" || upperFormat === "TXT") {
    currentSheetName = "Sheet1";
    const stream = fs.createReadStream(filePath);
    const parser = stream.pipe(parse({ relax_quotes: true, relax_column_count: true, skip_empty_lines: true }));
    for await (const row of parser) {
      await processRow(row.map((c: any) => cleanRawCellValue(c)));
    }
  } else {
    const workbook = new Excel.Workbook();
    await workbook.xlsx.readFile(filePath);

    let targetSheets: Excel.Worksheet[] = [];
    if (selectedSheet === "ALL" || selectedSheet === "*") {
      targetSheets = workbook.worksheets;
    } else if (selectedSheet && selectedSheet.trim()) {
      const match = workbook.getWorksheet(selectedSheet.trim());
      if (!match) {
        const available = workbook.worksheets.map((w) => `"${w.name}"`).join(", ");
        throw new Error(`Worksheet "${selectedSheet}" not found in workbook. Available worksheets: ${available}`);
      }
      targetSheets = [match];
    } else {
      targetSheets = workbook.worksheets.length > 0 ? [workbook.worksheets[0]] : [];
    }

    for (const sheet of targetSheets) {
      if (!sheet) continue;
      currentSheetName = sheet.name;
      sourceRowNumber = 0; // Header offset applies per sheet

      // Multi-sheet per-sheet layout validation & independent mapping resolution (Section 5.2)
      let activePhoneIdx = phoneIdx;
      let activeNameIdx = nameIdx;
      let activeLocationIdx = locationIdx;
      let activeRegionIdx = regionIdx;
      let activeTagIdx = tagIdx;
      let activePurchasesIdx = purchasesIdx;
      let activeHeaderRowIndex = headerRowIndex;
      let activeSheetCustomCols = cleanCustomCols;

      if (targetSheets.length > 1) {
        // Collect first 25 rows to inspect this specific sheet's headers
        const sampleRows: string[][] = [];
        sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
          if (rowNumber <= 25) {
            const rowVals: string[] = [];
            row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
              rowVals[colNumber - 1] = cleanRawCellValue(cell.value);
            });
            sampleRows.push(rowVals);
          }
        });

        const { headerRowIndex: sheetHeaderRow, headers: sheetHeaders } = findBestHeaderRow(sampleRows);
        const mappedHeader = sheetHeaders[phoneIdx] || "";
        const isBaseMappingCompatible = matchHeaderToField(mappedHeader).field === "phone";

        if (!isBaseMappingCompatible) {
          // Layout differs from the primary sheet: auto-detect column mapping specifically for this worksheet
          const sheetAutoMapping = suggestColumnMapping(sheetHeaders);
          if (sheetAutoMapping.phone !== undefined && sheetAutoMapping.phone >= 0) {
            activePhoneIdx = sheetAutoMapping.phone;
            activeNameIdx = sheetAutoMapping.name ?? -1;
            activeLocationIdx = sheetAutoMapping.location ?? -1;
            activeRegionIdx = sheetAutoMapping.region ?? -1;
            activeTagIdx = sheetAutoMapping.tags ?? -1;
            activePurchasesIdx = sheetAutoMapping.purchases ?? -1;
            activeHeaderRowIndex = sheetHeaderRow;
            activeSheetCustomCols = cleanCustomCols
              .map((cc) => {
                const idx = sheetHeaders.findIndex((h) => normalizeHeader(h) === normalizeHeader(cc.label));
                return idx >= 0 ? { ...cc, colIndex: idx } : null;
              })
              .filter((x): x is CustomColumnMapping => Boolean(x));
          } else {
            throw new Error(`Worksheet "${sheet.name}" has an incompatible column layout with no valid phone column detected. Please import "${sheet.name}" individually with its own column mapping.`);
          }
        }
      }

      for (let r = 1; r <= sheet.rowCount; r++) {
        const row = sheet.getRow(r);
        const cells: string[] = [];
        row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          cells[colNumber - 1] = cleanRawCellValue(cell.value);
        });
        await processRow(
          cells,
          activeHeaderRowIndex,
          activePhoneIdx,
          activeNameIdx,
          activeLocationIdx,
          activeRegionIdx,
          activeTagIdx,
          activePurchasesIdx,
          activeSheetCustomCols
        );
      }
    }
  }

  await flushChunk();

  // Reconcile with existing database records for this tenant
  await db.$executeRaw`
    UPDATE "ImportStagingRecord" s
    SET "classification" = 'VALID_SINGLE_EXISTING'
    FROM "Customer" c
    WHERE s."batchId" = ${batchId}
      AND s."clientId" = ${clientId}
      AND s."classification" = 'VALID_SINGLE_NEW'
      AND s."normalizedPhone" IS NOT NULL
      AND c."clientId" = ${clientId}
      AND c."phone" = s."normalizedPhone"
  `;

  // Update batch metrics
  const existCount = await db.importStagingRecord.count({
    where: { batchId, classification: "VALID_SINGLE_EXISTING" },
  });

  await db.importBatch.update({
    where: { id: batchId },
    data: {
      totalSourceRows: sourceRowNumber,
      validSingleNew: validCount - existCount,
      validSingleExist: existCount,
      invalidRows: invalidCount,
      ambiguousRows: ambiguousCount,
      intraFileDups: duplicateCount,
      status: "STAGED",
    },
  });

  return { total: stagedCount, valid: validCount, invalid: invalidCount, ambiguous: ambiguousCount };
}

// ==========================================
// ARCHIVED POLICY, RECONCILIATION & COMMIT
// ==========================================

export type ArchivedPolicy = "KEEP_ARCHIVED" | "RESTORE_AND_UPDATE" | "SKIP_ARCHIVED";

export const DEFAULT_ARCHIVED_POLICY: ArchivedPolicy = "KEEP_ARCHIVED";

export const VALID_ARCHIVED_POLICIES: readonly ArchivedPolicy[] = [
  "KEEP_ARCHIVED",
  "RESTORE_AND_UPDATE",
  "SKIP_ARCHIVED",
];

/** Validates an archived-customer policy string. Empty/omitted falls back to KEEP_ARCHIVED; invalid values return null. */
export function normalizeArchivedPolicy(raw: unknown): ArchivedPolicy | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_ARCHIVED_POLICY;
  if (typeof raw !== "string") return null;
  return (VALID_ARCHIVED_POLICIES as readonly string[]).includes(raw) ? (raw as ArchivedPolicy) : null;
}

const RESERVED_EXTRA_KEYS = Array.from(RESERVED_FIELD_KEYS);

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "••••";
  const tail = digits.slice(-4);
  if (digits.startsWith("91") && digits.length === 12) return `+91 ••••••${tail}`;
  return `+${"•".repeat(Math.max(4, digits.length - 4))}${tail}`;
}

export type ArchivedSampleRow = {
  name: string;
  maskedPhone: string;
  deletedAt: string | null;
  optedOut: boolean;
  unreachable: boolean;
  chatArchived: boolean;
};

export type ImportReconciliation = {
  totalRows: number;
  uniqueValidPhones: number;
  newCount: number;
  activeExistingCount: number;
  archivedExistingCount: number;
  invalidRows: number;
  ambiguousRows: number;
  duplicatePhoneRows: number;
  duplicateConflictRows: number;
  // Overlapping subsets inside archived/active counts (must NOT be summed with archivedExistingCount)
  archivedOptedOutCount: number;
  archivedUnreachableCount: number;
  archivedChatCount: number;
  activeChatArchivedCount: number;
  archivedSamples: ArchivedSampleRow[];
};

export type RestoredRecordAudit = {
  customerId: string;
  previousDeletedAt: string | null;
  previousDeletedBy: string | null;
  previousDeleteReason: string | null;
  preservedOptedOut: boolean;
  preservedUnreachable: boolean;
  preservedChatArchived: boolean;
};

const MAX_INLINE_RESTORED_AUDIT = 2000;

export type ImportCommitSummary = {
  committedNew: number;
  committedUpdated: number;
  archivedPolicy: ArchivedPolicy;
  activeUpdatedCount: number;
  restoredCount: number;
  keptArchivedCount: number;
  skippedArchivedCount: number;
  optedOutPreservedCount: number;
  unreachablePreservedCount: number;
  duplicatePhoneRows: number;
  actorUserId: string | null;
  completedAt: string;
  restoredRecords?: RestoredRecordAudit[];
  restoredRecordsTruncated?: boolean;
  idempotentReplay?: boolean;
};

/** Computes unique-phone reconciliation metrics directly against live Customer records for the tenant. */
export async function getImportBatchReconciliation(batchId: string, clientId: string): Promise<ImportReconciliation> {
  const [countsRow] = await db.$queryRaw<
    Array<{
      totalRows: number;
      totalValidRows: number;
      invalidRows: number;
      ambiguousRows: number;
      uniqueValidPhones: number;
      newCount: number;
      activeExistingCount: number;
      archivedExistingCount: number;
      archivedOptedOutCount: number;
      archivedUnreachableCount: number;
      archivedChatCount: number;
      activeChatArchivedCount: number;
      duplicateConflictRows: number;
    }>
  >`
    WITH batch_stats AS (
      SELECT
        COUNT(*)::int AS "totalRows",
        COUNT(*) FILTER (WHERE "classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE') AND "normalizedPhone" IS NOT NULL)::int AS "totalValidRows",
        COUNT(*) FILTER (WHERE "classification" = 'INVALID_RECORD')::int AS "invalidRows",
        COUNT(*) FILTER (WHERE "classification" = 'AMBIGUOUS_MULTI_PHONE')::int AS "ambiguousRows"
      FROM "ImportStagingRecord"
      WHERE "batchId" = ${batchId} AND "clientId" = ${clientId}
    ),
    grouped_phones AS (
      SELECT
        s."normalizedPhone" AS "phone",
        COUNT(*)::int AS "rowCount",
        COUNT(DISTINCT NULLIF(BTRIM(s."name"), '')) FILTER (WHERE NULLIF(BTRIM(s."name"), '') IS NOT NULL AND BTRIM(s."name") <> 'Customer')::int AS "distinctNames",
        COUNT(DISTINCT NULLIF(BTRIM(s."location"), ''))::int AS "distinctLocations",
        COUNT(DISTINCT NULLIF(BTRIM(s."region"), ''))::int AS "distinctRegions"
      FROM "ImportStagingRecord" s
      WHERE s."batchId" = ${batchId}
        AND s."clientId" = ${clientId}
        AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
        AND s."normalizedPhone" IS NOT NULL
      GROUP BY s."normalizedPhone"
    ),
    matched AS (
      SELECT
        COUNT(*)::int AS "uniqueValidPhones",
        COUNT(*) FILTER (WHERE c."id" IS NULL)::int AS "newCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NULL)::int AS "activeExistingCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NOT NULL)::int AS "archivedExistingCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NOT NULL AND c."optedOut" = true)::int AS "archivedOptedOutCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NOT NULL AND c."unreachable" = true)::int AS "archivedUnreachableCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NOT NULL AND c."chatArchivedAt" IS NOT NULL)::int AS "archivedChatCount",
        COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NULL AND c."chatArchivedAt" IS NOT NULL)::int AS "activeChatArchivedCount",
        COUNT(*) FILTER (WHERE gp."rowCount" > 1 AND (gp."distinctNames" > 1 OR gp."distinctLocations" > 1 OR gp."distinctRegions" > 1))::int AS "duplicateConflictRows"
      FROM grouped_phones gp
      LEFT JOIN "Customer" c ON c."clientId" = ${clientId} AND c."phone" = gp."phone"
    )
    SELECT
      bs."totalRows",
      bs."totalValidRows",
      bs."invalidRows",
      bs."ambiguousRows",
      m."uniqueValidPhones",
      m."newCount",
      m."activeExistingCount",
      m."archivedExistingCount",
      m."archivedOptedOutCount",
      m."archivedUnreachableCount",
      m."archivedChatCount",
      m."activeChatArchivedCount",
      m."duplicateConflictRows"
    FROM batch_stats bs CROSS JOIN matched m
  `;

  const archivedSampleRows = await db.$queryRaw<
    Array<{
      name: string;
      phone: string;
      deletedAt: Date | null;
      optedOut: boolean;
      unreachable: boolean;
      chatArchivedAt: Date | null;
    }>
  >`
    SELECT c."name", c."phone", c."deletedAt", c."optedOut", c."unreachable", c."chatArchivedAt"
    FROM "Customer" c
    WHERE c."clientId" = ${clientId}
      AND c."deletedAt" IS NOT NULL
      AND c."phone" IN (
        SELECT DISTINCT s."normalizedPhone"
        FROM "ImportStagingRecord" s
        WHERE s."batchId" = ${batchId}
          AND s."clientId" = ${clientId}
          AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
          AND s."normalizedPhone" IS NOT NULL
      )
    ORDER BY c."deletedAt" DESC NULLS LAST, c."id" ASC
    LIMIT 5
  `;

  const r = countsRow ?? {
    totalRows: 0,
    totalValidRows: 0,
    invalidRows: 0,
    ambiguousRows: 0,
    uniqueValidPhones: 0,
    newCount: 0,
    activeExistingCount: 0,
    archivedExistingCount: 0,
    archivedOptedOutCount: 0,
    archivedUnreachableCount: 0,
    archivedChatCount: 0,
    activeChatArchivedCount: 0,
    duplicateConflictRows: 0,
  };

  return {
    totalRows: Number(r.totalRows),
    uniqueValidPhones: Number(r.uniqueValidPhones),
    newCount: Number(r.newCount),
    activeExistingCount: Number(r.activeExistingCount),
    archivedExistingCount: Number(r.archivedExistingCount),
    invalidRows: Number(r.invalidRows),
    ambiguousRows: Number(r.ambiguousRows),
    duplicatePhoneRows: Math.max(0, Number(r.totalValidRows) - Number(r.uniqueValidPhones)),
    duplicateConflictRows: Number(r.duplicateConflictRows),
    archivedOptedOutCount: Number(r.archivedOptedOutCount),
    archivedUnreachableCount: Number(r.archivedUnreachableCount),
    archivedChatCount: Number(r.archivedChatCount),
    activeChatArchivedCount: Number(r.activeChatArchivedCount),
    archivedSamples: archivedSampleRows.map((row) => ({
      name: row.name || "Customer",
      maskedPhone: maskPhone(row.phone),
      deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : null,
      optedOut: Boolean(row.optedOut),
      unreachable: Boolean(row.unreachable),
      chatArchived: Boolean(row.chatArchivedAt),
    })),
  };
}

// ==========================================
// SET-BASED SQL INGESTION COMMITTER
// ==========================================

function readStoredCommitSummary(
  batch: {
    committedNew: number;
    committedUpdated: number;
    archivedPolicy: string | null;
    commitSummary: unknown;
    completedAt: Date | null;
    intraFileDups: number;
  },
  fallbackPolicy: ArchivedPolicy
): ImportCommitSummary {
  const raw = batch.commitSummary as Partial<ImportCommitSummary> | null;
  if (raw && typeof raw.committedNew === "number" && typeof raw.committedUpdated === "number") {
    return {
      committedNew: raw.committedNew,
      committedUpdated: raw.committedUpdated,
      archivedPolicy: normalizeArchivedPolicy(raw.archivedPolicy) ?? fallbackPolicy,
      activeUpdatedCount: Number(raw.activeUpdatedCount ?? 0),
      restoredCount: Number(raw.restoredCount ?? 0),
      keptArchivedCount: Number(raw.keptArchivedCount ?? 0),
      skippedArchivedCount: Number(raw.skippedArchivedCount ?? 0),
      optedOutPreservedCount: Number(raw.optedOutPreservedCount ?? 0),
      unreachablePreservedCount: Number(raw.unreachablePreservedCount ?? 0),
      duplicatePhoneRows: Number(raw.duplicatePhoneRows ?? batch.intraFileDups ?? 0),
      actorUserId: typeof raw.actorUserId === "string" ? raw.actorUserId : null,
      completedAt: typeof raw.completedAt === "string" ? raw.completedAt : (batch.completedAt ?? new Date()).toISOString(),
      ...(Array.isArray(raw.restoredRecords) ? { restoredRecords: raw.restoredRecords as RestoredRecordAudit[] } : {}),
      ...(raw.restoredRecordsTruncated ? { restoredRecordsTruncated: true } : {}),
      idempotentReplay: true,
    };
  }
  return {
    committedNew: batch.committedNew,
    committedUpdated: batch.committedUpdated,
    archivedPolicy: normalizeArchivedPolicy(batch.archivedPolicy) ?? fallbackPolicy,
    activeUpdatedCount: batch.committedUpdated,
    restoredCount: 0,
    keptArchivedCount: 0,
    skippedArchivedCount: 0,
    optedOutPreservedCount: 0,
    unreachablePreservedCount: 0,
    duplicatePhoneRows: batch.intraFileDups ?? 0,
    actorUserId: null,
    completedAt: (batch.completedAt ?? new Date()).toISOString(),
    idempotentReplay: true,
  };
}

export async function commitImportBatch(
  batchId: string,
  clientId: string,
  options?: { archivedPolicy?: ArchivedPolicy; actorUserId?: string | null }
): Promise<ImportCommitSummary> {
  const archivedPolicy = normalizeArchivedPolicy(options?.archivedPolicy);
  if (!archivedPolicy) {
    throw new Error(`Invalid archivedPolicy: ${String(options?.archivedPolicy)}`);
  }
  const actorUserId = options?.actorUserId ?? null;

  const summary = await db.$transaction(
    async (tx) => {
      const batch = await tx.importBatch.findFirst({
        where: { id: batchId, clientId },
        include: { files: { select: { columnMapping: true } } },
      });
      if (!batch) throw new Error("Batch not found or unauthorized");

      if (batch.status === "COMPLETED") {
        return readStoredCommitSummary(batch, archivedPolicy);
      }

      // Atomic conditional claim serializes concurrent double-commits on the batch row.
      const claimed = await tx.importBatch.updateMany({
        where: { id: batchId, clientId, status: "STAGED" },
        data: { status: "COMMITTING", archivedPolicy },
      });
      if (claimed.count === 0) {
        const latest = await tx.importBatch.findFirst({ where: { id: batchId, clientId } });
        if (!latest) throw new Error("Batch not found or unauthorized");
        if (latest.status === "COMPLETED") {
          return readStoredCommitSummary(latest, archivedPolicy);
        }
        throw new Error(`Import batch is not ready to commit (status: ${latest.status}).`);
      }

      // Per-tenant transaction advisory lock (zero DDL) serializes concurrent commits
      // for the same tenant so two batches introducing the same brand-new phone never race
      // past INSERT and drop the second batch's tags/fields. Different tenants run in parallel.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`import_commit:${clientId}`}, 0))`;

      // Lock all matching tenant Customer rows in deterministic order to avoid deadlocks
      // and ensure commit-time archive/consent checks use live DB truth.
      await tx.$queryRaw`
        SELECT c."id", c."phone"
        FROM "Customer" c
        WHERE c."clientId" = ${clientId}
          AND c."phone" IN (
            SELECT DISTINCT s."normalizedPhone"
            FROM "ImportStagingRecord" s
            WHERE s."batchId" = ${batchId}
              AND s."clientId" = ${clientId}
              AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
              AND s."normalizedPhone" IS NOT NULL
          )
        ORDER BY c."phone" ASC, c."id" ASC
        FOR UPDATE
      `;

      // Recompute counts against live locked rows inside this transaction.
      const [liveStats] = await tx.$queryRaw<
        Array<{
          totalValidRows: number;
          uniqueValidPhones: number;
          activeExistingCount: number;
          archivedExistingCount: number;
          existingOptedOutTotal: number;
          existingUnreachableTotal: number;
        }>
      >`
        WITH valid_rows AS (
          SELECT s."normalizedPhone"
          FROM "ImportStagingRecord" s
          WHERE s."batchId" = ${batchId}
            AND s."clientId" = ${clientId}
            AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
            AND s."normalizedPhone" IS NOT NULL
        ),
        unique_phones AS (
          SELECT DISTINCT "normalizedPhone" AS "phone" FROM valid_rows
        )
        SELECT
          (SELECT COUNT(*)::int FROM valid_rows) AS "totalValidRows",
          COUNT(*)::int AS "uniqueValidPhones",
          COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NULL)::int AS "activeExistingCount",
          COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."deletedAt" IS NOT NULL)::int AS "archivedExistingCount",
          COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."optedOut" = true)::int AS "existingOptedOutTotal",
          COUNT(*) FILTER (WHERE c."id" IS NOT NULL AND c."unreachable" = true)::int AS "existingUnreachableTotal"
        FROM unique_phones up
        LEFT JOIN "Customer" c ON c."clientId" = ${clientId} AND c."phone" = up."phone"
      `;

      const duplicatePhoneRows = Math.max(
        0,
        Number(liveStats?.totalValidRows ?? 0) - Number(liveStats?.uniqueValidPhones ?? 0)
      );
      const activeExistingCount = Number(liveStats?.activeExistingCount ?? 0);
      const archivedExistingCount = Number(liveStats?.archivedExistingCount ?? 0);
      const optedOutPreservedCount = Number(liveStats?.existingOptedOutTotal ?? 0);
      const unreachablePreservedCount = Number(liveStats?.existingUnreachableTotal ?? 0);

      // Capture pre-restore archive metadata (opaque customerId only — no phone/name PII)
      // BEFORE clearing deletedAt/deletedBy/deleteReason so restoration provenance survives permanently.
      let restoredRecords: RestoredRecordAudit[] = [];
      let restoredRecordsTruncated = false;
      if (archivedPolicy === "RESTORE_AND_UPDATE" && archivedExistingCount > 0) {
        const preRestoreRows = await tx.$queryRaw<
          Array<{
            id: string;
            deletedAt: Date | null;
            deletedBy: string | null;
            deleteReason: string | null;
            optedOut: boolean;
            unreachable: boolean;
            chatArchivedAt: Date | null;
          }>
        >`
          SELECT c."id", c."deletedAt", c."deletedBy", c."deleteReason", c."optedOut", c."unreachable", c."chatArchivedAt"
          FROM "Customer" c
          WHERE c."clientId" = ${clientId}
            AND c."deletedAt" IS NOT NULL
            AND c."phone" IN (
              SELECT DISTINCT s."normalizedPhone"
              FROM "ImportStagingRecord" s
              WHERE s."batchId" = ${batchId}
                AND s."clientId" = ${clientId}
                AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
                AND s."normalizedPhone" IS NOT NULL
            )
          ORDER BY c."id" ASC
          LIMIT ${MAX_INLINE_RESTORED_AUDIT + 1}
        `;
        if (preRestoreRows.length > MAX_INLINE_RESTORED_AUDIT) {
          restoredRecordsTruncated = true;
        }
        restoredRecords = preRestoreRows.slice(0, MAX_INLINE_RESTORED_AUDIT).map((r) => ({
          customerId: r.id,
          previousDeletedAt: r.deletedAt ? new Date(r.deletedAt).toISOString() : null,
          previousDeletedBy: r.deletedBy ?? null,
          previousDeleteReason: r.deleteReason ?? null,
          preservedOptedOut: Boolean(r.optedOut),
          preservedUnreachable: Boolean(r.unreachable),
          preservedChatArchived: Boolean(r.chatArchivedAt),
        }));
      }

      // Step 1: Deterministic set-based update of PRE-EXISTING customers BEFORE inserting new rows,
      // so newly inserted rows are never immediately re-updated or double-counted in committedUpdated.
      // Consent & reachability (optedOut, optInSource, optInAt, unreachable, chatArchived*) are NEVER modified.
      // Only RESTORE_AND_UPDATE clears deletedAt/deletedBy/deleteReason.
      let updateResult = 0;
      if (archivedPolicy === "RESTORE_AND_UPDATE") {
        updateResult = await tx.$executeRaw`
          WITH valid_staging AS (
            SELECT *
            FROM "ImportStagingRecord" s
            WHERE s."batchId" = ${batchId}
              AND s."clientId" = ${clientId}
              AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
              AND s."normalizedPhone" IS NOT NULL
          ),
          merged_fields AS (
            SELECT
              vs."normalizedPhone",
              (ARRAY_AGG(NULLIF(BTRIM(vs."name"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."name"), '') IS NOT NULL AND BTRIM(vs."name") <> 'Customer'))[1] AS "name",
              (ARRAY_AGG(NULLIF(BTRIM(vs."location"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."location"), '') IS NOT NULL))[1] AS "location",
              (ARRAY_AGG(NULLIF(BTRIM(vs."region"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."region"), '') IS NOT NULL))[1] AS "region",
              (ARRAY_AGG(NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') IS NOT NULL))[1] AS "purchases"
            FROM valid_staging vs
            GROUP BY vs."normalizedPhone"
          ),
          merged_tags AS (
            SELECT
              vs."normalizedPhone",
              ARRAY_AGG(DISTINCT BTRIM(t) ORDER BY BTRIM(t)) AS "tags"
            FROM valid_staging vs
            CROSS JOIN LATERAL unnest(COALESCE(vs."tags", ARRAY[]::text[])) AS t
            WHERE BTRIM(t) <> ''
            GROUP BY vs."normalizedPhone"
          ),
          merged_extra_kv AS (
            SELECT
              vs."normalizedPhone",
              e.key,
              (ARRAY_AGG(e.value ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE e.value IS NOT NULL AND e.value <> 'null'::jsonb AND BTRIM(e.value #>> '{}') <> ''))[1] AS "val"
            FROM valid_staging vs
            CROSS JOIN LATERAL jsonb_each(COALESCE(vs."extra", '{}'::jsonb) - ${RESERVED_EXTRA_KEYS}::text[]) AS e(key, value)
            GROUP BY vs."normalizedPhone", e.key
          ),
          merged_extra AS (
            SELECT
              "normalizedPhone",
              jsonb_object_agg(key, "val") FILTER (WHERE "val" IS NOT NULL) AS "extra"
            FROM merged_extra_kv
            GROUP BY "normalizedPhone"
          )
          UPDATE "Customer" c
          SET
            "tags" = ARRAY(SELECT DISTINCT t FROM unnest(c."tags" || COALESCE(mt."tags", ARRAY[]::text[])) AS t WHERE t IS NOT NULL AND BTRIM(t) <> '' ORDER BY t),
            "location" = CASE
              WHEN ${batch.overwriteAreas} THEN COALESCE(mf."location", c."location")
              ELSE COALESCE(c."location", mf."location")
            END,
            "region" = COALESCE(mf."region", c."region"),
            "purchases" = COALESCE(mf."purchases", c."purchases"),
            "extra" = CASE
              WHEN me."extra" IS NOT NULL AND me."extra" <> '{}'::jsonb THEN
                CASE
                  WHEN COALESCE(c."extra", '{}'::jsonb) ? 'automation' THEN
                    jsonb_set(COALESCE(c."extra", '{}'::jsonb) || me."extra", '{automation}', c."extra"->'automation', true)
                  ELSE COALESCE(c."extra", '{}'::jsonb) || me."extra"
                END
              ELSE c."extra"
            END,
            "name" = CASE
              WHEN ${batch.overwriteNames} AND mf."name" IS NOT NULL THEN mf."name"
              WHEN c."name" = 'Customer' OR c."name" IS NULL OR c."name" = '' THEN COALESCE(mf."name", c."name")
              ELSE c."name"
            END,
            "deletedAt" = NULL,
            "deletedBy" = NULL,
            "deleteReason" = NULL,
            "updatedAt" = NOW()
          FROM merged_fields mf
          LEFT JOIN merged_tags mt ON mt."normalizedPhone" = mf."normalizedPhone"
          LEFT JOIN merged_extra me ON me."normalizedPhone" = mf."normalizedPhone"
          WHERE c."clientId" = ${clientId}
            AND c."phone" = mf."normalizedPhone"
        `;
      } else if (archivedPolicy === "SKIP_ARCHIVED") {
        updateResult = await tx.$executeRaw`
          WITH valid_staging AS (
            SELECT *
            FROM "ImportStagingRecord" s
            WHERE s."batchId" = ${batchId}
              AND s."clientId" = ${clientId}
              AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
              AND s."normalizedPhone" IS NOT NULL
          ),
          merged_fields AS (
            SELECT
              vs."normalizedPhone",
              (ARRAY_AGG(NULLIF(BTRIM(vs."name"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."name"), '') IS NOT NULL AND BTRIM(vs."name") <> 'Customer'))[1] AS "name",
              (ARRAY_AGG(NULLIF(BTRIM(vs."location"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."location"), '') IS NOT NULL))[1] AS "location",
              (ARRAY_AGG(NULLIF(BTRIM(vs."region"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."region"), '') IS NOT NULL))[1] AS "region",
              (ARRAY_AGG(NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') IS NOT NULL))[1] AS "purchases"
            FROM valid_staging vs
            GROUP BY vs."normalizedPhone"
          ),
          merged_tags AS (
            SELECT
              vs."normalizedPhone",
              ARRAY_AGG(DISTINCT BTRIM(t) ORDER BY BTRIM(t)) AS "tags"
            FROM valid_staging vs
            CROSS JOIN LATERAL unnest(COALESCE(vs."tags", ARRAY[]::text[])) AS t
            WHERE BTRIM(t) <> ''
            GROUP BY vs."normalizedPhone"
          ),
          merged_extra_kv AS (
            SELECT
              vs."normalizedPhone",
              e.key,
              (ARRAY_AGG(e.value ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE e.value IS NOT NULL AND e.value <> 'null'::jsonb AND BTRIM(e.value #>> '{}') <> ''))[1] AS "val"
            FROM valid_staging vs
            CROSS JOIN LATERAL jsonb_each(COALESCE(vs."extra", '{}'::jsonb) - ${RESERVED_EXTRA_KEYS}::text[]) AS e(key, value)
            GROUP BY vs."normalizedPhone", e.key
          ),
          merged_extra AS (
            SELECT
              "normalizedPhone",
              jsonb_object_agg(key, "val") FILTER (WHERE "val" IS NOT NULL) AS "extra"
            FROM merged_extra_kv
            GROUP BY "normalizedPhone"
          )
          UPDATE "Customer" c
          SET
            "tags" = ARRAY(SELECT DISTINCT t FROM unnest(c."tags" || COALESCE(mt."tags", ARRAY[]::text[])) AS t WHERE t IS NOT NULL AND BTRIM(t) <> '' ORDER BY t),
            "location" = CASE
              WHEN ${batch.overwriteAreas} THEN COALESCE(mf."location", c."location")
              ELSE COALESCE(c."location", mf."location")
            END,
            "region" = COALESCE(mf."region", c."region"),
            "purchases" = COALESCE(mf."purchases", c."purchases"),
            "extra" = CASE
              WHEN me."extra" IS NOT NULL AND me."extra" <> '{}'::jsonb THEN
                CASE
                  WHEN COALESCE(c."extra", '{}'::jsonb) ? 'automation' THEN
                    jsonb_set(COALESCE(c."extra", '{}'::jsonb) || me."extra", '{automation}', c."extra"->'automation', true)
                  ELSE COALESCE(c."extra", '{}'::jsonb) || me."extra"
                END
              ELSE c."extra"
            END,
            "name" = CASE
              WHEN ${batch.overwriteNames} AND mf."name" IS NOT NULL THEN mf."name"
              WHEN c."name" = 'Customer' OR c."name" IS NULL OR c."name" = '' THEN COALESCE(mf."name", c."name")
              ELSE c."name"
            END,
            "updatedAt" = NOW()
          FROM merged_fields mf
          LEFT JOIN merged_tags mt ON mt."normalizedPhone" = mf."normalizedPhone"
          LEFT JOIN merged_extra me ON me."normalizedPhone" = mf."normalizedPhone"
          WHERE c."clientId" = ${clientId}
            AND c."phone" = mf."normalizedPhone"
            AND c."deletedAt" IS NULL
        `;
      } else {
        // KEEP_ARCHIVED (safe default): update tags/fields on active & archived rows while keeping deletedAt untouched.
        updateResult = await tx.$executeRaw`
          WITH valid_staging AS (
            SELECT *
            FROM "ImportStagingRecord" s
            WHERE s."batchId" = ${batchId}
              AND s."clientId" = ${clientId}
              AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
              AND s."normalizedPhone" IS NOT NULL
          ),
          merged_fields AS (
            SELECT
              vs."normalizedPhone",
              (ARRAY_AGG(NULLIF(BTRIM(vs."name"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."name"), '') IS NOT NULL AND BTRIM(vs."name") <> 'Customer'))[1] AS "name",
              (ARRAY_AGG(NULLIF(BTRIM(vs."location"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."location"), '') IS NOT NULL))[1] AS "location",
              (ARRAY_AGG(NULLIF(BTRIM(vs."region"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(vs."region"), '') IS NOT NULL))[1] AS "region",
              (ARRAY_AGG(NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') IS NOT NULL))[1] AS "purchases"
            FROM valid_staging vs
            GROUP BY vs."normalizedPhone"
          ),
          merged_tags AS (
            SELECT
              vs."normalizedPhone",
              ARRAY_AGG(DISTINCT BTRIM(t) ORDER BY BTRIM(t)) AS "tags"
            FROM valid_staging vs
            CROSS JOIN LATERAL unnest(COALESCE(vs."tags", ARRAY[]::text[])) AS t
            WHERE BTRIM(t) <> ''
            GROUP BY vs."normalizedPhone"
          ),
          merged_extra_kv AS (
            SELECT
              vs."normalizedPhone",
              e.key,
              (ARRAY_AGG(e.value ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
                FILTER (WHERE e.value IS NOT NULL AND e.value <> 'null'::jsonb AND BTRIM(e.value #>> '{}') <> ''))[1] AS "val"
            FROM valid_staging vs
            CROSS JOIN LATERAL jsonb_each(COALESCE(vs."extra", '{}'::jsonb) - ${RESERVED_EXTRA_KEYS}::text[]) AS e(key, value)
            GROUP BY vs."normalizedPhone", e.key
          ),
          merged_extra AS (
            SELECT
              "normalizedPhone",
              jsonb_object_agg(key, "val") FILTER (WHERE "val" IS NOT NULL) AS "extra"
            FROM merged_extra_kv
            GROUP BY "normalizedPhone"
          )
          UPDATE "Customer" c
          SET
            "tags" = ARRAY(SELECT DISTINCT t FROM unnest(c."tags" || COALESCE(mt."tags", ARRAY[]::text[])) AS t WHERE t IS NOT NULL AND BTRIM(t) <> '' ORDER BY t),
            "location" = CASE
              WHEN ${batch.overwriteAreas} THEN COALESCE(mf."location", c."location")
              ELSE COALESCE(c."location", mf."location")
            END,
            "region" = COALESCE(mf."region", c."region"),
            "purchases" = COALESCE(mf."purchases", c."purchases"),
            "extra" = CASE
              WHEN me."extra" IS NOT NULL AND me."extra" <> '{}'::jsonb THEN
                CASE
                  WHEN COALESCE(c."extra", '{}'::jsonb) ? 'automation' THEN
                    jsonb_set(COALESCE(c."extra", '{}'::jsonb) || me."extra", '{automation}', c."extra"->'automation', true)
                  ELSE COALESCE(c."extra", '{}'::jsonb) || me."extra"
                END
              ELSE c."extra"
            END,
            "name" = CASE
              WHEN ${batch.overwriteNames} AND mf."name" IS NOT NULL THEN mf."name"
              WHEN c."name" = 'Customer' OR c."name" IS NULL OR c."name" = '' THEN COALESCE(mf."name", c."name")
              ELSE c."name"
            END,
            "updatedAt" = NOW()
          FROM merged_fields mf
          LEFT JOIN merged_tags mt ON mt."normalizedPhone" = mf."normalizedPhone"
          LEFT JOIN merged_extra me ON me."normalizedPhone" = mf."normalizedPhone"
          WHERE c."clientId" = ${clientId}
            AND c."phone" = mf."normalizedPhone"
        `;
      }

      // Step 2: Deterministic set-based bulk insert of fresh customers (1 row per unique phone)
      const insertResult = await tx.$executeRaw`
        WITH valid_staging AS (
          SELECT *
          FROM "ImportStagingRecord" s
          WHERE s."batchId" = ${batchId}
            AND s."clientId" = ${clientId}
            AND s."classification" IN ('VALID_SINGLE_NEW', 'VALID_SINGLE_EXISTING', 'INTRA_FILE_DUPLICATE')
            AND s."normalizedPhone" IS NOT NULL
        ),
        merged_fields AS (
          SELECT
            vs."normalizedPhone",
            (ARRAY_AGG(NULLIF(BTRIM(vs."name"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
              FILTER (WHERE NULLIF(BTRIM(vs."name"), '') IS NOT NULL AND BTRIM(vs."name") <> 'Customer'))[1] AS "name",
            (ARRAY_AGG(NULLIF(BTRIM(vs."location"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
              FILTER (WHERE NULLIF(BTRIM(vs."location"), '') IS NOT NULL))[1] AS "location",
            (ARRAY_AGG(NULLIF(BTRIM(vs."region"), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
              FILTER (WHERE NULLIF(BTRIM(vs."region"), '') IS NOT NULL))[1] AS "region",
            (ARRAY_AGG(NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
              FILTER (WHERE NULLIF(BTRIM(COALESCE(vs."rawRowData"->>'purchases', '')), '') IS NOT NULL))[1] AS "purchases"
          FROM valid_staging vs
          GROUP BY vs."normalizedPhone"
        ),
        merged_tags AS (
          SELECT
            vs."normalizedPhone",
            ARRAY_AGG(DISTINCT BTRIM(t) ORDER BY BTRIM(t)) AS "tags"
          FROM valid_staging vs
          CROSS JOIN LATERAL unnest(COALESCE(vs."tags", ARRAY[]::text[])) AS t
          WHERE BTRIM(t) <> ''
          GROUP BY vs."normalizedPhone"
        ),
        merged_extra_kv AS (
          SELECT
            vs."normalizedPhone",
            e.key,
            (ARRAY_AGG(e.value ORDER BY vs."sourceRowNumber" ASC, vs."id" ASC)
              FILTER (WHERE e.value IS NOT NULL AND e.value <> 'null'::jsonb AND BTRIM(e.value #>> '{}') <> ''))[1] AS "val"
          FROM valid_staging vs
          CROSS JOIN LATERAL jsonb_each(COALESCE(vs."extra", '{}'::jsonb) - ${RESERVED_EXTRA_KEYS}::text[]) AS e(key, value)
          GROUP BY vs."normalizedPhone", e.key
        ),
        merged_extra AS (
          SELECT
            "normalizedPhone",
            jsonb_object_agg(key, "val") FILTER (WHERE "val" IS NOT NULL) AS "extra"
          FROM merged_extra_kv
          GROUP BY "normalizedPhone"
        )
        INSERT INTO "Customer" (
          "id", "clientId", "name", "phone", "location", "region", "purchases", "tags", "extra", "optInSource", "optInAt", "createdAt", "updatedAt"
        )
        SELECT
          gen_random_uuid(),
          ${clientId},
          COALESCE(mf."name", 'Customer'),
          mf."normalizedPhone",
          mf."location",
          mf."region",
          mf."purchases",
          COALESCE(mt."tags", ARRAY[]::text[]),
          NULLIF(me."extra", '{}'::jsonb),
          ${batch.optInSource},
          NOW(),
          NOW(),
          NOW()
        FROM merged_fields mf
        LEFT JOIN merged_tags mt ON mt."normalizedPhone" = mf."normalizedPhone"
        LEFT JOIN merged_extra me ON me."normalizedPhone" = mf."normalizedPhone"
        WHERE NOT EXISTS (
          SELECT 1 FROM "Customer" existing
          WHERE existing."clientId" = ${clientId} AND existing."phone" = mf."normalizedPhone"
        )
        ON CONFLICT ("clientId", "phone") DO NOTHING
      `;

      const committedNew = Number(insertResult);
      const committedUpdated = Number(updateResult);

      // Register newly imported extra Excel columns atomically ONLY if at least one row was actually inserted/updated
      // (avoids mutating tenant CRM config on an all-skipped SKIP_ARCHIVED batch).
      if (committedNew > 0 || committedUpdated > 0) {
        const customColsToRegister: CustomColumnMapping[] = [];
        for (const f of batch.files) {
          const cm = f.columnMapping as { customColumns?: CustomColumnMapping[] } | null;
          if (Array.isArray(cm?.customColumns)) customColsToRegister.push(...cm.customColumns);
        }
        if (customColsToRegister.length > 0) {
          const clientRow = await tx.client.findUnique({ where: { id: clientId }, select: { customFields: true } });
          const existingFields = readFields(clientRow?.customFields);
          const merged: CustomField[] = [...existingFields];
          const haveCustomerKeys = new Set(existingFields.filter((f) => f.on === "customer").map((f) => f.key));
          let added = false;
          for (const col of customColsToRegister) {
            const k = fieldKey(col.key || col.label);
            const lbl = (col.label || "").trim().slice(0, 40);
            if (!k || !lbl || RESERVED_FIELD_KEYS.has(k.toLowerCase()) || haveCustomerKeys.has(k)) continue;
            if (merged.filter((f) => f.on === "customer").length >= MAX_FIELDS) break;
            haveCustomerKeys.add(k);
            merged.push({ key: k, label: lbl, type: "text", on: "customer" });
            added = true;
          }
          if (added) {
            await tx.client.update({ where: { id: clientId }, data: { customFields: merged } });
          }
        }
      }

      const completedAtDate = new Date();
      const restoredCount = archivedPolicy === "RESTORE_AND_UPDATE" ? archivedExistingCount : 0;
      const keptArchivedCount = archivedPolicy === "KEEP_ARCHIVED" ? archivedExistingCount : 0;
      const skippedArchivedCount = archivedPolicy === "SKIP_ARCHIVED" ? archivedExistingCount : 0;

      const auditSummary: ImportCommitSummary = {
        committedNew,
        committedUpdated,
        archivedPolicy,
        activeUpdatedCount: activeExistingCount,
        restoredCount,
        keptArchivedCount,
        skippedArchivedCount,
        optedOutPreservedCount,
        unreachablePreservedCount,
        duplicatePhoneRows,
        actorUserId,
        completedAt: completedAtDate.toISOString(),
        ...(restoredRecords.length > 0 ? { restoredRecords } : {}),
        ...(restoredRecordsTruncated ? { restoredRecordsTruncated: true } : {}),
      };

      await tx.importBatch.update({
        where: { id: batchId },
        data: {
          status: "COMPLETED",
          archivedPolicy,
          intraFileDups: duplicatePhoneRows,
          committedNew,
          committedUpdated,
          commitSummary: auditSummary,
          completedAt: completedAtDate,
        },
      });

      return auditSummary;
    },
    { maxWait: 10_000, timeout: 60_000 }
  );

  if (!summary.idempotentReplay) {
    console.info(
      "[IMPORT_AUDIT]",
      JSON.stringify({
        batchId,
        clientId,
        actorUserId: summary.actorUserId,
        archivedPolicy: summary.archivedPolicy,
        committedNew: summary.committedNew,
        committedUpdated: summary.committedUpdated,
        activeUpdatedCount: summary.activeUpdatedCount,
        restoredCount: summary.restoredCount,
        keptArchivedCount: summary.keptArchivedCount,
        skippedArchivedCount: summary.skippedArchivedCount,
        optedOutPreservedCount: summary.optedOutPreservedCount,
        unreachablePreservedCount: summary.unreachablePreservedCount,
        restoredCustomerIdsSample: (summary.restoredRecords ?? []).slice(0, 50).map((r) => r.customerId),
        restoredRecordsTruncated: Boolean(summary.restoredRecordsTruncated),
        duplicatePhoneRows: summary.duplicatePhoneRows,
        completedAt: summary.completedAt,
      })
    );
  }

  return summary;
}
