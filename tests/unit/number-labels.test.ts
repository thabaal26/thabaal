import test from "node:test";
import assert from "node:assert/strict";
import { formatNumberWithPhone, normalizeNumberName, ordinalNumberLabel } from "@/lib/number-labels";

test("ordinalNumberLabel generates clean Main/Secondary/Third/Fourth/Fifth labels", () => {
  assert.equal(ordinalNumberLabel(0), "Main Number");
  assert.equal(ordinalNumberLabel(1), "Secondary Number");
  assert.equal(ordinalNumberLabel(2), "Third Number");
  assert.equal(ordinalNumberLabel(3), "Fourth Number");
  assert.equal(ordinalNumberLabel(4), "Fifth Number");
  assert.equal(ordinalNumberLabel(5), "Sixth Number");
  assert.equal(ordinalNumberLabel(6), "Number 7");
  assert.equal(ordinalNumberLabel(-2), "Main Number");
});

test("normalizeNumberName converts legacy generic, store, and branch labels into clean number names", () => {
  assert.equal(normalizeNumberName("Main", { index: 0, isDefault: true }), "Main Number");
  assert.equal(normalizeNumberName("Main Store", { index: 0, isDefault: true }), "Main Number");
  assert.equal(normalizeNumberName("Main Branch", { index: 0, isDefault: true }), "Main Number");
  assert.equal(normalizeNumberName("Owner - Main account", { index: 0, isDefault: true }), "Main Number");
  assert.equal(normalizeNumberName("Secondary", { index: 1, isDefault: false }), "Secondary Number");
  assert.equal(normalizeNumberName("Secondary Branch", { index: 1, isDefault: false }), "Secondary Number");
  assert.equal(normalizeNumberName("Third Branch", { index: 2, isDefault: false }), "Third Number");
  assert.equal(normalizeNumberName("Fourth Store", { index: 3, isDefault: false }), "Fourth Number");

  // Non-default 2nd/3rd number accidentally saved as "Main" resolves to its true ordinal!
  assert.equal(normalizeNumberName("Main", { index: 1, isDefault: false }), "Secondary Number");
  assert.equal(normalizeNumberName("Main", { index: 2, isDefault: false }), "Third Number");
  assert.equal(normalizeNumberName("", { index: 3, isDefault: false }), "Fourth Number");
});

test("normalizeNumberName & formatNumberWithPhone preserve distinct custom labels and avoid duplicating phone numbers", () => {
  assert.equal(normalizeNumberName("Wholesale", { index: 1, isDefault: false }), "Wholesale");
  assert.equal(normalizeNumberName("Finforte - +91 89251 91399", { index: 0, isDefault: true }), "Finforte - +91 89251 91399");

  assert.equal(
    formatNumberWithPhone({ label: "Main", displayPhone: "+91 96294 41333", isDefault: true }, 0),
    "Main Number · +91 96294 41333",
  );
  assert.equal(
    formatNumberWithPhone({ label: "Secondary", displayPhone: "+91 96294 48333", isDefault: false }, 1),
    "Secondary Number · +91 96294 48333",
  );
  assert.equal(
    formatNumberWithPhone({ label: "Finforte - +91 89251 91399", displayPhone: "+91 89251 91399", isDefault: true }, 0),
    "Finforte - +91 89251 91399",
  );
});
