import "server-only";
import { readFields } from "./custom-fields";
import { db } from "./db";
import type { PersonalisationOption, VarMap } from "./template";

function humanizeColumnKey(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Resolves the template personalisation choices ("What fills {{1}}") strictly from what THIS tenant
 * actually uploaded / configured on their Customers, rather than showing fixed fields for every business.
 * Strictly isolated to `clientId` (`Customer` + `Client.customFields`).
 */
export async function getTenantPersonalisationFields(
  clientId: string | null | undefined,
  existingVars?: VarMap | null,
): Promise<PersonalisationOption[]> {
  if (!clientId) {
    return [
      { value: "name", label: "Customer full name" },
      { value: "first_name", label: "Customer first name" },
      { value: "phone", label: "Customer phone" },
      { value: "static", label: "Fixed text" },
    ];
  }

  const mappedSources = new Set<string>();
  const mappedCustomKeys = new Set<string>();
  if (existingVars && typeof existingVars === "object") {
    for (const v of Object.values(existingVars)) {
      if (!v?.source) continue;
      mappedSources.add(v.source);
      if (v.source === "custom" && v.key) mappedCustomKeys.add(v.key);
    }
  }

  const [client, presenceRows, extraKeyRows] = await Promise.all([
    db.client.findUnique({
      where: { id: clientId },
      select: { customFields: true },
    }),
    db.$queryRaw<
      {
        hasLocation: boolean;
        sampleLocation: string | null;
        hasRegion: boolean;
        sampleRegion: string | null;
        hasPurchases: boolean;
        samplePurchases: string | null;
      }[]
    >`
      SELECT
        EXISTS(
          SELECT 1 FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("location"), '') IS NOT NULL
        ) AS "hasLocation",
        (
          SELECT NULLIF(BTRIM("location"), '') FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("location"), '') IS NOT NULL
          ORDER BY "updatedAt" DESC LIMIT 1
        ) AS "sampleLocation",
        EXISTS(
          SELECT 1 FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("region"), '') IS NOT NULL
        ) AS "hasRegion",
        (
          SELECT NULLIF(BTRIM("region"), '') FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("region"), '') IS NOT NULL
          ORDER BY "updatedAt" DESC LIMIT 1
        ) AS "sampleRegion",
        EXISTS(
          SELECT 1 FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("purchases"), '') IS NOT NULL
        ) AS "hasPurchases",
        (
          SELECT NULLIF(BTRIM("purchases"), '') FROM "Customer"
          WHERE "clientId" = ${clientId} AND "deletedAt" IS NULL AND NULLIF(BTRIM("purchases"), '') IS NOT NULL
          ORDER BY "updatedAt" DESC LIMIT 1
        ) AS "samplePurchases"
    `,
    db.$queryRaw<{ key: string }[]>`
      SELECT DISTINCT k AS key
      FROM (
        SELECT "extra"
        FROM "Customer"
        WHERE "clientId" = ${clientId}
          AND "deletedAt" IS NULL
          AND "extra" IS NOT NULL
          AND jsonb_typeof("extra") = 'object'
          AND "extra"::text <> '{}'
        ORDER BY "updatedAt" DESC
        LIMIT 200
      ) recent
      CROSS JOIN LATERAL jsonb_object_keys(recent."extra") AS k
      WHERE NULLIF(BTRIM(recent."extra"->>k), '') IS NOT NULL
      ORDER BY k ASC
      LIMIT 30
    `,
  ]);

  const stats = presenceRows[0] ?? {
    hasLocation: false,
    sampleLocation: null,
    hasRegion: false,
    sampleRegion: null,
    hasPurchases: false,
    samplePurchases: null,
  };

  const options: PersonalisationOption[] = [
    { value: "name", label: "Customer full name" },
    { value: "first_name", label: "Customer first name" },
    { value: "phone", label: "Customer phone" },
  ];

  if (stats.hasLocation || mappedSources.has("location")) {
    options.push({
      value: "location",
      label: "Customer area / location",
      hint: stats.sampleLocation ? `e.g. ${stats.sampleLocation}` : "Not uploaded yet",
    });
  }

  if (stats.hasRegion || mappedSources.has("region")) {
    options.push({
      value: "region",
      label: "Customer region",
      hint: stats.sampleRegion ? `e.g. ${stats.sampleRegion}` : "Not uploaded yet",
    });
  }

  if (stats.hasPurchases || mappedSources.has("purchases")) {
    options.push({
      value: "purchases",
      label: "What they bought",
      hint: stats.samplePurchases ? `e.g. ${stats.samplePurchases.slice(0, 48)}` : "Not uploaded yet",
    });
  }

  const definedCustom = readFields(client?.customFields, "customer");
  const seenCustom = new Set<string>();
  for (const field of definedCustom) {
    seenCustom.add(field.key);
    options.push({
      value: `custom:${field.key}`,
      label: field.label,
      hint: "Custom column",
    });
  }

  for (const row of extraKeyRows) {
    if (!row.key || seenCustom.has(row.key)) continue;
    seenCustom.add(row.key);
    options.push({
      value: `custom:${row.key}`,
      label: humanizeColumnKey(row.key),
      hint: "Uploaded column",
    });
  }

  for (const key of mappedCustomKeys) {
    if (!key || seenCustom.has(key)) continue;
    seenCustom.add(key);
    options.push({
      value: `custom:${key}`,
      label: humanizeColumnKey(key),
      hint: "Saved column",
    });
  }

  options.push({ value: "static", label: "Fixed text", hint: "Same text sent to every customer" });
  return options;
}
