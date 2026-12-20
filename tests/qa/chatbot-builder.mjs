// Browser QA for Guided Chatbot Builder & Live Simulator (/dashboard/automations) against tests/qa/serve.mjs:
// 1) Page loads cleanly (desktop + mobile, light + dark) with zero page errors and zero horizontal overflow
// 2) Switches Business Vertical, seeds Pharmacy Starter Blueprint as Draft (never live), tests multi-page upload in Live Simulator
// 3) Attaches PDF FAQ item, publishes snapshot (DRAFT -> PUBLISHED v2), verifies Activity Log & cleans up QA rows.
//   node tests/qa/chatbot-builder.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { PrismaClient } from "@prisma/client";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PW_CORE ?? "C:/Users/step1/pwtmp/node_modules/playwright-core");
const S = JSON.parse(fs.readFileSync(".git/qa-state.json", "utf8"));
if (!/localhost/.test(S.base) || !/localhost|127\.0\.0\.1/.test(S.dbUrl)) throw new Error("QA only");

const BASE = S.base;
const SHOT_DIR = process.env.QA_SHOT_DIR ? path.resolve(process.env.QA_SHOT_DIR) : path.resolve(".git");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const db = new PrismaClient({ datasources: { db: { url: S.dbUrl } } });
const results = [];
const expect = (c, m) => {
  if (!c) throw new Error(m);
};

async function check(no, name, fn) {
  console.log(`RUN  [${no}] ${name}...`);
  try {
    const detail = (await fn()) ?? "";
    results.push({ no, name, pass: true, detail });
    console.log(`PASS [${no}] ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    const errMsg = String(e.message || e.stack || e).split("\n")[0].slice(0, 300);
    results.push({ no, name, pass: false, detail: errMsg });
    console.log(`FAIL [${no}] ${name} — ${errMsg}`);
  }
}

const origClient = await db.client.findUniqueOrThrow({
  where: { id: S.shopId },
  select: {
    businessType: true,
    automationMode: true,
    automationLocale: true,
    countryCode: true,
    defaultLocale: true,
    defaultCurrency: true,
    timezone: true,
    enabledLocales: true,
  },
});

const cleanup = async () => {
  await db.botSandboxToken.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.botNodeMetric.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.botFlowVersion.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.engineDecision.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.conversation.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.reply.deleteMany({ where: { customer: { clientId: S.shopId, phone: "919999888877" } } }).catch(() => {});
  await db.customer.deleteMany({ where: { clientId: S.shopId, phone: "919999888877" } }).catch(() => {});
  await db.botFlow.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.botKnowledgeItem.deleteMany({ where: { clientId: S.shopId } }).catch(() => {});
  await db.client.update({
    where: { id: S.shopId },
    data: {
      businessType: origClient.businessType,
      automationMode: origClient.automationMode,
      automationLocale: origClient.automationLocale,
      countryCode: origClient.countryCode,
      defaultLocale: origClient.defaultLocale,
      defaultCurrency: origClient.defaultCurrency,
      timezone: origClient.timezone,
      enabledLocales: origClient.enabledLocales,
    },
  }).catch(() => {});
};

await cleanup();

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];

async function openAuthed({ width = 1366, height = 860, theme = null, mobile = false } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: mobile ? 2 : 1,
  });
  await ctx.addCookies([{ name: "wp_session", value: S.tokens.manager, url: BASE }]);
  if (theme) {
    await ctx.addInitScript((t) => {
      try {
        localStorage.setItem("theme", t);
        if (t === "dark") document.documentElement.classList.add("dark");
      } catch {}
    }, theme);
  }
  const page = await ctx.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (e) => errors.push(e.message));
  return { ctx, page };
}

try {
  const { ctx, page } = await openAuthed();

  await check(1, "Load /dashboard/automations & verify Campaign Automations CTA link", async () => {
    await page.goto(`${BASE}/dashboard/campaigns#auto`, { waitUntil: "domcontentloaded" });
    const autoTab = page.getByRole("tab", { name: /Automations/i });
    await autoTab.waitFor({ state: "visible", timeout: 12_000 });
    await autoTab.click();
    const cta = page.getByRole("link", { name: /Open Builder/i });
    await cta.waitFor({ state: "visible", timeout: 12_000 });
    await cta.click();
    await page.waitForURL("**/dashboard/automations", { timeout: 12_000 });
    await page.getByRole("heading", { name: /Chatbot Builder/i }).waitFor({ state: "visible", timeout: 12_000 });
    const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(noOverflow, "Desktop layout overflowed horizontally");
    return "Navigated cleanly from Campaign Automations";
  });

  await check(2, "Switch Business Vertical to pharmacy & create DRAFT Starter Blueprint", async () => {
    await page.selectOption("#ws-biz", "pharmacy");
    await page.getByRole("button", { name: /Save Workspace Settings/i }).click();
    await page.getByText(/Chatbot workspace settings updated/i).waitFor({ state: "visible", timeout: 12_000 });
    await page.getByText(/Pharmacy Welcome & Prescription Collector/i).waitFor({ state: "visible", timeout: 12_000 });

    await page.getByRole("button", { name: /Add as Draft/i }).first().click();
    await page.getByText(/Ready to Publish/i).waitFor({ state: "visible", timeout: 12_000 });

    const createdFlow = await db.botFlow.findFirst({ where: { clientId: S.shopId } });
    expect(createdFlow?.status === "DRAFT" && createdFlow.publishedGraph === null, "Seeded blueprint must stay strictly DRAFT");
    return `Seeded flow ${createdFlow?.name}`;
  });

  await check(3, "Live Simulator: Tamil greeting -> button tap -> multi-page Photo+PDF -> Done handoff", async () => {
    await page.getByRole("button", { name: "வணக்கம்", exact: true }).click();
    const rxBtn = page.getByRole("button", { name: "Send Prescription", exact: true });
    await rxBtn.waitFor({ state: "visible", timeout: 12_000 });
    await rxBtn.click();

    await page.getByRole("button", { name: "Photo", exact: true }).click();
    await page.getByRole("button", { name: "PDF", exact: true }).click();
    const doneBtn = page.getByRole("button", { name: "Done, Submit", exact: true }).last();
    await doneBtn.waitFor({ state: "visible", timeout: 12_000 });
    await doneBtn.click();

    await page.getByText(/received 2 file\(s\)/i).waitFor({ state: "visible", timeout: 12_000 });
    await page.getByText(/Human handoff/i).waitFor({ state: "visible", timeout: 12_000 });
    await page.screenshot({ path: path.join(SHOT_DIR, "shots-chatbot-desktop-light.png"), fullPage: true });
    return "Multi-turn simulator completed with 2 files & staff handoff";
  });

  await check(4, "Publish Draft Snapshot (DRAFT -> PUBLISHED v2)", async () => {
    await page.getByRole("button", { name: /Publish Snapshot/i }).click();
    await page.getByText(/PUBLISHED · v2/i).waitFor({ state: "visible", timeout: 12_000 });
    const row = await db.botFlow.findFirst({ where: { clientId: S.shopId } });
    expect(row?.status === "PUBLISHED" && row.version === 2 && Boolean(row.publishedGraph), "Expected PUBLISHED v2 snapshot");
    return "Promoted to PUBLISHED v2 cleanly";
  });

  await check(5, "FAQs & Brochures: load starter drafts, attach PDF brochure, save active FAQ", async () => {
    await page.getByRole("tab", { name: /FAQs & Brochures/i }).click();
    await page.getByRole("button", { name: /Load Starter FAQs/i }).click();
    await page.getByText(/How do I order prescription medicines\?/i).waitFor({ state: "visible", timeout: 12_000 });

    await page.fill("#faq-q", "Store brochure request");
    await page.fill("#faq-kw", "brochure, catalog pdf");
    await page.fill("#faq-ans", "Here is our complete pharmacy & wellness guide PDF.");

    const pdfPath = path.join(SHOT_DIR, "qa-sample-brochure.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n");
    await page.locator('input[type="file"]').first().setInputFiles(pdfPath);
    await page.getByText(/Attached \(/i).waitFor({ state: "visible", timeout: 12_000 });

    await page.getByRole("button", { name: /Save FAQ/i }).click();
    await page.getByText(/Store brochure request/i).waitFor({ state: "visible", timeout: 12_000 });
    fs.unlinkSync(pdfPath);
    return "Uploaded PDF brochure and saved FAQ item";
  });

  await check(6, "V2: Quick Setup Wizard + Clickable SVG FlowMap + cta_url & push_sheet controls", async () => {
    await page.getByRole("tab", { name: /Flows & Simulator/i }).click();
    const wizTab = page.getByRole("button", { name: /Quick Setup/i });
    await wizTab.waitFor({ state: "visible", timeout: 12_000 });
    await wizTab.click();

    await page.getByRole("button", { name: /Generate Draft Flow/i }).click();
    await page.getByRole("heading", { name: /Quick Setup Welcome Flow/i }).waitFor({ state: "visible", timeout: 12_000 });

    const svgMap = page.getByRole("img", { name: /Interactive chatbot flow map/i });
    await svgMap.waitFor({ state: "visible", timeout: 12_000 });
    const jumpNode = page.locator('[aria-label^="Jump to step "]').first();
    await jumpNode.click();

    const addUrlBtn = page.getByRole("button", { name: /\+ Website \/ Order Link/i });
    await addUrlBtn.waitFor({ state: "visible", timeout: 12_000 });
    await addUrlBtn.click();
    await page.getByText(/Approved domains:/i).waitFor({ state: "visible", timeout: 12_000 });

    await page.screenshot({ path: path.join(SHOT_DIR, "shots-chatbot-v2-studio.png"), fullPage: true });
    return "Quick Setup compiled draft flow & interactive SVG FlowMap + cta_url verified";
  });

  await check(7, "V2: Chats Bot Handoff Context Banner + Guarded Resume Bot", async () => {
    const custH = await db.customer.upsert({
      where: { clientId_phone: { clientId: S.shopId, phone: "919999888877" } },
      update: { name: "QA Handoff Customer", optedOut: false },
      create: { clientId: S.shopId, phone: "919999888877", name: "QA Handoff Customer" },
    });
    const handoffReply = await db.reply.create({
      data: {
        customerId: custH.id,
        waMessageId: `qa_wamid_handoff_${Date.now()}`,
        text: "Need delivery info",
        kind: "text",
        receivedAt: new Date(),
      },
    });
    await db.conversation.upsert({
      where: { customerId: custH.id },
      update: {
        clientId: S.shopId,
        activeFlowId: null,
        activeNodeId: null,
        pausedUntil: new Date(Date.now() + 3600_000),
        pausedBy: "Chatbot handoff",
        flowState: {
          handoffContext: {
            flowId: "qa_handoff_flow",
            flowVersion: 1,
            flowName: "QA Prescription Flow",
            lastNodeId: "h1",
            reason: "DOCUMENT_COLLECTION_COMPLETE",
            summaryText: "Captured Delivery Pincode: 600040",
            collectedFields: {
              delivery_pincode: { label: "Delivery Pincode", value: "600040", type: "PINCODE" },
            },
            attachmentCount: 2,
            handedOffAt: new Date().toISOString(),
            handedOffBy: "BOT",
            resumable: true,
          },
        },
      },
      create: {
        clientId: S.shopId,
        customerId: custH.id,
        pausedUntil: new Date(Date.now() + 3600_000),
        pausedBy: "Chatbot handoff",
        flowState: {
          handoffContext: {
            flowId: "qa_handoff_flow",
            flowVersion: 1,
            flowName: "QA Prescription Flow",
            lastNodeId: "h1",
            reason: "DOCUMENT_COLLECTION_COMPLETE",
            summaryText: "Captured Delivery Pincode: 600040",
            collectedFields: {
              delivery_pincode: { label: "Delivery Pincode", value: "600040", type: "PINCODE" },
            },
            attachmentCount: 2,
            handedOffAt: new Date().toISOString(),
            handedOffBy: "BOT",
            resumable: true,
          },
        },
      },
    });

    await page.goto(`${BASE}/dashboard/replies?r=${custH.id}`, { waitUntil: "domcontentloaded" });
    await page.getByText(/Bot handed off/i).waitFor({ state: "visible", timeout: 12_000 });
    await page.getByText(/600040/).first().waitFor({ state: "visible", timeout: 12_000 });
    await page.screenshot({ path: path.join(SHOT_DIR, "shots-chats-v2-handoff.png"), fullPage: true });
    const resumeBtn = page.getByRole("button", { name: /Resume Bot/i });
    await resumeBtn.click();
    await page.getByText(/Bot handed off/i).waitFor({ state: "hidden", timeout: 12_000 }).catch(() => {});

    let conv = await db.conversation.findUnique({ where: { customerId: custH.id } });
    for (let i = 0; i < 20 && conv?.pausedUntil !== null; i++) {
      await new Promise((r) => setTimeout(r, 200));
      conv = await db.conversation.findUnique({ where: { customerId: custH.id } });
    }
    expect(conv?.pausedUntil === null, "Expected Resume Bot to clear pausedUntil");
    await db.conversation.deleteMany({ where: { customerId: custH.id } }).catch(() => {});
    await db.reply.deleteMany({ where: { id: handoffReply.id } }).catch(() => {});
    await db.customer.deleteMany({ where: { id: custH.id } }).catch(() => {});
    return "Handoff Context Banner visible & Resume Bot cleared pausedUntil cleanly";
  });

  await check(8, "V3: See How It Works guide, Global Country/Timezone/Currency, Version History & Draft Sandbox TRY Code", async () => {
    await page.goto(`${BASE}/dashboard/automations`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /See How It Works/i }).click();
    await page.getByText(/Matches Hello, Keyword, Photo, or Ad/i).waitFor({ state: "visible", timeout: 12_000 });

    // Switch Global Country Preset -> US (USD / America/New_York) and save, then verify persisted DB
    await page.selectOption("#ws-country", "US");
    await page.getByRole("button", { name: /Save Workspace Settings/i }).click();
    await page.getByText(/Chatbot workspace settings updated/i).waitFor({ state: "visible", timeout: 12_000 });
    const cAfter = await db.client.findUniqueOrThrow({
      where: { id: S.shopId },
      select: { countryCode: true, defaultCurrency: true, timezone: true },
    });
    expect(cAfter.countryCode === "US" && cAfter.defaultCurrency === "USD", `Expected US/USD, got ${cAfter.countryCode}/${cAfter.defaultCurrency}`);

    // Switch to the published Pharmacy flow to inspect its immutable Version History (v2)
    await page.getByRole("button", { name: /Pharmacy Welcome/i }).first().click();
    await page.getByText(/Version History:/i).waitFor({ state: "visible", timeout: 12_000 });

    // Verify Draft Sandbox TRY code generation
    await page.getByLabel("Sandbox tester WhatsApp number").fill("4155551234");
    await page.getByRole("button", { name: /Get TRY Code/i }).click();
    await page.getByText(/TRY-[A-Z0-9]{8}/).first().waitFor({ state: "visible", timeout: 12_000 });
    await page.screenshot({ path: path.join(SHOT_DIR, "shots-chatbot-v3-global.png"), fullPage: true });
    return "How It Works guide, Global Country/Currency/TZ, Version History & Sandbox TRY verified";
  });

  await check(9, "Desktop Dark Theme & Mobile (390px) responsiveness with zero horizontal overflow", async () => {
    const dark = await openAuthed({ width: 1366, height: 860, theme: "dark" });
    await dark.page.goto(`${BASE}/dashboard/automations`, { waitUntil: "domcontentloaded" });
    await dark.page.getByText(/Live Chat Simulator/i).waitFor({ state: "visible", timeout: 12_000 });
    await dark.page.screenshot({ path: path.join(SHOT_DIR, "shots-chatbot-desktop-dark.png"), fullPage: true });
    await dark.ctx.close();

    const mob = await openAuthed({ width: 390, height: 844, mobile: true });
    await mob.page.goto(`${BASE}/dashboard/automations`, { waitUntil: "domcontentloaded" });
    await mob.page.getByRole("heading", { name: "Chatbot Builder", exact: true }).waitFor({ state: "visible", timeout: 12_000 });
    const mobOk = await mob.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    expect(mobOk, "Mobile 390px viewport overflowed horizontally");
    await mob.page.screenshot({ path: path.join(SHOT_DIR, "shots-chatbot-mobile.png"), fullPage: true });
    await mob.ctx.close();
    return "Light, Dark & Mobile 390px verified cleanly";
  });

  await ctx.close();
} finally {
  await cleanup();
  await browser.close();
  await db.$disconnect();
}

expect(errors.length === 0, `Page errors occurred: ${errors.join("; ")}`);
for (const r of results) {
  console.log(`${r.pass ? "PASS" : "FAIL"} [${r.no}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
if (results.some((r) => !r.pass)) process.exit(1);
