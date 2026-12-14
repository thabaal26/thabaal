import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
if (!React.createContext) {
  (React as unknown as { createContext: () => { Provider: () => null; Consumer: () => null } }).createContext = () => ({
    Provider: () => null,
    Consumer: () => null,
  });
}
import { after, before, describe, test } from "node:test";
import { db } from "../../src/lib/db";
import { commitImportBatch, stageImportFile } from "../../src/lib/import-engine";
import { getTenantPersonalisationFields } from "../../src/lib/personalisation-fields";
import {
  decodeVarSource,
  encodeVarSource,
  renderFor,
  resolveTemplateWithAudit,
  resolveVar,
} from "../../src/lib/template";

describe("Tenant-Aware Personalisation Fields & Excel Custom Column Pipeline", () => {
  const suffix = Date.now().toString(36);
  let medClientId = "";
  let oilClientId = "";
  let freshClientId = "";
  let medUserId = "";
  let tmpCsv = "";

  before(async () => {
    const [med, oil, fresh] = await Promise.all([
      db.client.create({
        data: {
          name: `Medical Clinic ${suffix}`,
          customFields: [{ key: "ward", label: "Ward", type: "text", on: "customer" }],
        },
      }),
      db.client.create({
        data: {
          name: `Oil Store ${suffix}`,
          customFields: [{ key: "oil_grade", label: "Oil Grade", type: "text", on: "customer" }],
        },
      }),
      db.client.create({
        data: {
          name: `Fresh Empty ${suffix}`,
        },
      }),
    ]);

    medClientId = med.id;
    oilClientId = oil.id;
    freshClientId = fresh.id;

    const u = await db.user.create({
      data: {
        email: `med-owner-${suffix}@test.local`,
        name: "Med Owner",
        passwordHash: "x",
        role: "CLIENT",
        access: "MANAGER",
        clientId: medClientId,
      },
    });
    medUserId = u.id;

    await db.customer.create({
      data: {
        clientId: medClientId,
        name: "Kanchana Devi",
        phone: "919791247371",
        location: "Anna Nagar",
        region: "Madurai city",
        purchases: null,
        extra: { ward: "Ward 4", visit_date: "2026-12-20" },
      },
    });

    await db.customer.create({
      data: {
        clientId: oilClientId,
        name: "Selvam Kumar",
        phone: "919842676800",
        location: null,
        region: null,
        purchases: "Groundnut oil 5L",
        extra: { oil_grade: "Wood Pressed" },
      },
    });
  });

  after(async () => {
    if (tmpCsv && fs.existsSync(tmpCsv)) fs.rmSync(tmpCsv, { force: true });
    await db.importStagingRecord.deleteMany({ where: { clientId: { in: [medClientId, oilClientId, freshClientId] } } });
    await db.importBatch.deleteMany({ where: { clientId: { in: [medClientId, oilClientId, freshClientId] } } });
    await db.customer.deleteMany({ where: { clientId: { in: [medClientId, oilClientId, freshClientId] } } });
    await db.user.deleteMany({ where: { clientId: { in: [medClientId, oilClientId, freshClientId] } } });
    await db.client.deleteMany({ where: { id: { in: [medClientId, oilClientId, freshClientId] } } });
  });

  test("1. Shows ONLY columns this tenant actually uses, strictly isolated across tenants", async () => {
    const medOpts = await getTenantPersonalisationFields(medClientId);
    const medValues = medOpts.map((o) => o.value);
    assert.ok(medValues.includes("name"));
    assert.ok(medValues.includes("first_name"));
    assert.ok(medValues.includes("phone"));
    assert.ok(medValues.includes("location"));
    assert.ok(medValues.includes("region"));
    assert.ok(medValues.includes("custom:ward"));
    assert.ok(medValues.includes("custom:visit_date"));
    assert.ok(medValues.includes("static"));
    // Medical shop has 0 purchases -> must NOT see Oil shop's "What they bought" or Oil Grade!
    assert.equal(medValues.includes("purchases"), false);
    assert.equal(medValues.includes("custom:oil_grade"), false);

    const oilOpts = await getTenantPersonalisationFields(oilClientId);
    const oilValues = oilOpts.map((o) => o.value);
    assert.ok(oilValues.includes("purchases"));
    assert.ok(oilValues.includes("custom:oil_grade"));
    assert.equal(oilValues.includes("location"), false);
    assert.equal(oilValues.includes("custom:ward"), false);

    const freshOpts = await getTenantPersonalisationFields(freshClientId);
    assert.deepEqual(
      freshOpts.map((o) => o.value),
      ["name", "first_name", "phone", "static"],
    );
  });

  test("2. Preserves previously saved template variables even if field isn't populated yet", async () => {
    const opts = await getTenantPersonalisationFields(freshClientId, {
      "1": { source: "location" },
      "2": { source: "custom", key: "prescription_id" },
    });
    const values = opts.map((o) => o.value);
    assert.ok(values.includes("location"));
    assert.ok(values.includes("custom:prescription_id"));
  });

  test("3. resolveVar, encodeVarSource/decodeVarSource, and renderFor resolve custom columns & regions per customer", () => {
    const encoded = encodeVarSource({ source: "custom", key: "ward" });
    assert.equal(encoded, "custom:ward");
    assert.deepEqual(decodeVarSource("custom:ward"), { source: "custom", key: "ward" });
    assert.deepEqual(decodeVarSource("region"), { source: "region" });

    const customer = {
      name: "Kanchana Devi",
      phone: "919791247371",
      location: "Anna Nagar",
      region: "Madurai city",
      purchases: null,
      extra: { ward: "Ward 4", visit_date: "2026-12-20" },
    };

    assert.equal(resolveVar({ source: "region" }, customer), "Madurai city");
    assert.equal(resolveVar({ source: "custom", key: "ward" }, customer), "Ward 4");
    assert.match(resolveVar({ source: "custom", key: "visit_date" }, customer), /Dec\s+2026/);
    assert.equal(resolveVar({ source: "custom", key: "missing", value: "General" }, customer), "General");

    const audit = resolveTemplateWithAudit(
      {
        category: "MARKETING",
        headerType: "NONE",
        headerText: "",
        body: "Hi {{1}}, your counter is {{2}} in {{3}}.",
        footer: "",
        codeExpiryMins: null,
        securityNote: false,
        variables: {
          "1": { source: "first_name" },
          "2": { source: "custom", key: "ward" },
          "3": { source: "region" },
        },
      },
      customer,
    );
    assert.deepEqual(audit.bodyParams, ["Kanchana", "Ward 4", "Madurai city"]);
    assert.equal(audit.unresolved.length, 0);
  });

  test("4. Uploaded CSV/Excel extra columns + purchases import into Customer and immediately appear in Templates", async () => {
    tmpCsv = path.join(os.tmpdir(), `thabaal-custom-cols-${suffix}.csv`);
    fs.writeFileSync(
      tmpCsv,
      [
        "Phone,Name,Area,Region,Items,Doctor,Bed Number",
        "919876543211,Aravind S,Sellur,Madurai city,Vitamin D3,Dr. Meena,B-12",
      ].join("\n"),
      "utf8",
    );

    const batch = await db.importBatch.create({
      data: {
        clientId: medClientId,
        userId: medUserId,
        idempotencyKey: `imp-${suffix}`,
        optInSource: "In-Store Counter",
        status: "UPLOADING",
        files: {
          create: {
            clientId: medClientId,
            originalFileName: "patients.csv",
            safeStoredFileName: "patients.csv",
            fileFormat: "CSV",
            fileSize: 200,
            checksum: "abc",
            storagePath: tmpCsv,
            columnMapping: {
              phone: 0,
              name: 1,
              location: 2,
              region: 3,
              purchases: 4,
              customColumns: [
                { colIndex: 5, key: "doctor", label: "Doctor" },
                { colIndex: 6, key: "bed_number", label: "Bed Number" },
              ],
            },
          },
        },
      },
      include: { files: true },
    });

    const stageRes = await stageImportFile(
      batch.id,
      batch.files[0].id,
      medClientId,
      tmpCsv,
      "CSV",
      0,
      { phone: 0, name: 1, location: 2, region: 3, purchases: 4 },
      ["imported"],
      null,
      [
        { colIndex: 5, key: "doctor", label: "Doctor" },
        { colIndex: 6, key: "bed_number", label: "Bed Number" },
      ],
    );
    assert.equal(stageRes.valid, 1);

    const committed = await commitImportBatch(batch.id, medClientId);
    assert.equal(committed.committedNew, 1);

    const createdCust = await db.customer.findUniqueOrThrow({
      where: { clientId_phone: { clientId: medClientId, phone: "919876543211" } },
    });
    assert.equal(createdCust.location, "Sellur");
    assert.equal(createdCust.region, "Madurai city");
    assert.equal(createdCust.purchases, "Vitamin D3");
    assert.deepEqual(createdCust.extra, { doctor: "Dr. Meena", bed_number: "B-12" });

    // Now tenant personalisation dropdown reflects newly uploaded columns!
    const refreshedOpts = await getTenantPersonalisationFields(medClientId);
    const mapByValue = new Map(refreshedOpts.map((o) => [o.value, o]));
    assert.equal(mapByValue.get("custom:doctor")?.label, "Doctor");
    assert.equal(mapByValue.get("custom:bed_number")?.label, "Bed Number");
    assert.ok(mapByValue.has("purchases"));

    // Template rendered specifically for that customer matches exact customer values!
    const rendered = renderFor(
      {
        category: "UTILITY",
        headerType: "NONE",
        headerText: "",
        body: "Hello {{1}}, {{2}} assigned bed {{3}} ({{4}}).",
        footer: "",
        codeExpiryMins: null,
        securityNote: false,
        variables: {
          "1": { source: "first_name" },
          "2": { source: "custom", key: "doctor" },
          "3": { source: "custom", key: "bed_number" },
          "4": { source: "location" },
        },
      },
      createdCust,
    );
    assert.deepEqual(rendered.bodyParams, ["Aravind", "Dr. Meena", "B-12", "Sellur"]);
  });
});
