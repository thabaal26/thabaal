"use server";

import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { db } from "@/lib/db";
import { normalizePhone } from "@/lib/phone";
import { mine, requireManager } from "@/lib/session";
import { deliver, getSettings, readiness, templateSendable, type Sendable } from "@/lib/provider";
import { createSentTemplateMessage } from "@/lib/whatsapp/template-dispatch";
import {
  fromMetaComponents,
  renderFor,
  toMetaComponents,
  validateDraft,
  type TemplateDraft,
  type VarMap,
} from "@/lib/template";
import { isEphemeralCdnUrl } from "@/lib/media";
import {
  NOT_CONNECTED,
  createMetaTemplate,
  deleteMetaTemplate,
  editMetaTemplate,
  listMetaTemplates,
  mapMetaStatus,
  MetaError,
  uploadHeaderSample,
  type WaConfig,
} from "@/lib/whatsapp";
import { clientAccounts, clientNumbers, senderForAccount } from "@/lib/senders";
import { markTemplateImagePublic } from "@/lib/uploaded-image";
import { revokeTokensForImage } from "@/lib/media-token";
import { explainError } from "@/lib/meta-errors";
import { syncedHeaderImage } from "@/lib/media";
import { trackPress } from "@/lib/usage";
import { planCapacityBlock } from "@/lib/subscription";

export type ActionResult = { ok: boolean; message?: string; errors?: string[]; id?: string };

const errText = (e: unknown) => (e instanceof MetaError || e instanceof Error ? e.message : "Something went wrong");

/** JSON with sorted keys, so values compare equal however the database orders them. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

function contentFields(d: TemplateDraft) {
  const auth = d.category === "AUTHENTICATION";
  return {
    headerType: auth ? "NONE" : d.headerType,
    headerText: !auth && d.headerType === "TEXT" ? d.headerText.trim() : null,
    headerMediaUrl: !auth && d.headerType === "IMAGE" ? d.headerMediaUrl.trim() : null,
    body: auth ? "" : d.body.trim(),
    footer: auth ? null : d.footer.trim() || null,
    buttons: auth ? [{ type: "COPY_CODE", text: d.buttons[0]?.text || "Copy code" }] : d.buttons,
    variables: d.variables,
    codeExpiryMins: auth ? d.codeExpiryMins : null,
    securityNote: auth ? d.securityNote : false,
  } as const;
}

async function metaComponents(cfg: WaConfig, d: TemplateDraft) {
  const handle = d.category !== "AUTHENTICATION" && d.headerType === "IMAGE" ? await uploadHeaderSample(cfg, d.headerMediaUrl) : undefined;
  return toMetaComponents(d, handle);
}

/**
 * The WhatsApp Business Account a new template goes into: the one picked in the editor,
 * else the default number's. Null means the env-configured number.
 */
async function targetAccount(clientId: string, picked?: string | null) {
  const numbers = await clientNumbers(clientId);
  if (picked && numbers.some((n) => n.businessAccountId === picked)) return picked;
  return numbers[0]?.businessAccountId ?? null;
}

export async function saveTemplate(id: string | null, draft: TemplateDraft): Promise<ActionResult> {
  trackPress("template.save");
  const s = id ? await requireManager() : await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  // An approved template can drop its own image (it then sends the default image); Meta only needs a sample
  // image when the template is created or its wording is resubmitted, which is checked further down.
  const imageRemoved = Boolean(id) && draft.headerType === "IMAGE" && !draft.headerMediaUrl.trim();
  if (draft.headerType === "IMAGE" && draft.headerMediaUrl && isEphemeralCdnUrl(draft.headerMediaUrl)) {
    return {
      ok: false,
      message: "Temporary Meta CDN preview links (scontent.whatsapp.net / fbcdn.net) expire and cannot be used as permanent template headers. Please upload an image directly.",
    };
  }
  const errors = validateDraft(imageRemoved ? { ...draft, headerMediaUrl: "https://example.com/placeholder.jpg" } : draft);
  if (errors.length) return { ok: false, errors };
  const owner = id ? await db.template.findUnique({ where: { id }, select: { clientId: true, businessAccountId: true } }) : null;
  if (id && (!owner || !mine(s, owner.clientId))) return { ok: false, message: "Template not found." };
  const clientId = owner?.clientId ?? s.clientId!;
  // A new template counts against the plan's templates.
  if (!id) {
    const block = await planCapacityBlock(clientId, "tmpl");
    if (block) return { ok: false, message: block };
  }
  const businessAccountId = owner ? owner.businessAccountId : await targetAccount(clientId, draft.businessAccountId);
  const { cfg } = await senderForAccount(clientId, businessAccountId);
  const { live } = cfg;
  const clientObj = await db.client.findUnique({ where: { id: clientId }, select: { name: true } });
  // The QA run's test business may save templates without a WhatsApp connection, only on a QA server
  // (tests/qa/serve.mjs sets THABAAL_QA); on the live site a business by that name gets no exception.
  const isTestClient = process.env.THABAAL_QA === "1" && clientObj?.name === "QA Test Shop";
  // A template made before the business connects its WhatsApp would be "approved" here but unknown to Meta.
  if (!isTestClient && cfg.notConnected && (await getSettings()).provider === "META") return { ok: false, message: NOT_CONNECTED };
  // Composite unique keys can't match a null column, so look the name up with findFirst.
  const nameTaken = () => db.template.findFirst({ where: { clientId, businessAccountId, name: draft.name, language: draft.language } });

  // Local session: no Meta review. A template Meta had approved no longer matches, so it
  // goes back to draft and is resubmitted the next time it's saved with Meta active.
  if ((await getSettings()).provider === "LOCAL") {
    if (id) {
      const existing = await db.template.findUnique({ where: { id } });
      if (!existing) return { ok: false, message: "Template not found." };
      const merged = { ...draft, name: existing.name, language: existing.language, category: existing.category };
      await db.template.update({
        where: { id },
        data: {
          ...contentFields(merged),
          ...(existing.metaId && { status: "DRAFT", statusReason: "Changed in local mode. Save it again with Meta active to resubmit." }),
        },
      });
      safeRevalidatePath("/dashboard/templates");
      return { ok: true, id, message: "Saved. The local session sends the new version from the next batch." };
    }
    if (await nameTaken()) {
      return { ok: false, errors: ["A template with this name and language already exists on this WhatsApp account."] };
    }
    const created = await db.template.create({
      data: { clientId, businessAccountId, name: draft.name, language: draft.language, category: draft.category, ...contentFields(draft), status: "DRAFT" },
    });
    safeRevalidatePath("/dashboard/templates");
    return { ok: true, id: created.id, message: "Template saved. The local session can send it right away." };
  }

  // Editing: Meta must accept the change first, so what we send always matches what Meta approved.
  if (id) {
    const existing = await db.template.findUnique({ where: { id } });
    if (!existing) return { ok: false, message: "Template not found." };
    const merged = { ...draft, name: existing.name, language: existing.language, category: existing.category };

    // The image link and which customer field fills each {{n}} are ours alone: Meta keeps its own sample
    // image and never sees the variable mapping. Saving only those (or nothing) must not resubmit.
    const { headerMediaUrl: newUrl, variables: newVars, ...newRest } = contentFields(merged);
    const { headerMediaUrl: oldUrl, variables: oldVars, ...oldRest } = existing;
    const keys = Object.keys(newRest) as (keyof typeof newRest)[];
    const sameForMeta = keys.every((k) => stable(newRest[k]) === stable(oldRest[k as keyof typeof oldRest]));
    if (sameForMeta) {
      const localChange = newUrl !== oldUrl || stable(newVars) !== stable(oldVars);
      if (localChange) {
        await db.template.update({ where: { id }, data: { headerMediaUrl: newUrl, variables: newVars } });
        // Only promote to public if template is in APPROVED status
        if (newUrl && existing.status === "APPROVED") {
          await markTemplateImagePublic(newUrl, existing.clientId);
        }
        // F-02: Revoke tokens for the replaced/removed old media image
        if (oldUrl && oldUrl !== newUrl) {
          const match = oldUrl.match(/\/api\/upload\/([a-zA-Z0-9._-]+)/);
          if (match) await revokeTokensForImage(match[1], { clientId: existing.clientId, reason: "Template header image replaced" });
        }
      }
      safeRevalidatePath("/dashboard/templates");
      return {
        ok: true,
        id,
        message: localChange ? "Saved. Meta's approval is unchanged, so sending continues." : "No changes to save.",
      };
    }

    try {
      if (imageRemoved) return { ok: false, message: "Meta needs an image to review the new wording. Add an image, then save again." };
      if (live && existing.metaId) await editMetaTemplate(cfg, existing.metaId, await metaComponents(cfg, merged));
      else if (live) {
        const res = await createMetaTemplate(cfg, { name: existing.name, language: existing.language, category: existing.category, components: await metaComponents(cfg, merged) });
        await db.template.update({ where: { id }, data: { metaId: res.id } });
      }
    } catch (e) {
      return { ok: false, message: `Meta did not accept the change: ${errText(e)}` };
    }
    await db.template.update({
      where: { id },
      data: { ...contentFields(merged), status: live ? "PENDING" : "APPROVED", statusReason: null },
    });
    safeRevalidatePath("/dashboard/templates");
    return {
      ok: true,
      id,
      message: live
        ? "Saved and sent to Meta for review. Batches pause until it's approved again, usually within minutes."
        : "Saved. Demo mode approves templates instantly.",
    };
  }

  if (await nameTaken()) {
    return { ok: false, errors: ["A template with this name and language already exists on this WhatsApp account."] };
  }
  const created = await db.template.create({
    data: { clientId, businessAccountId, name: draft.name, language: draft.language, category: draft.category, ...contentFields(draft), status: live ? "DRAFT" : "APPROVED" },
  });
  if (!live) {
    if (draft.headerMediaUrl) await markTemplateImagePublic(draft.headerMediaUrl, clientId);
    safeRevalidatePath("/dashboard/templates");
    return { ok: true, id: created.id, message: "Template created. Demo mode approves templates instantly." };
  }
  try {
    const res = await createMetaTemplate(cfg, { name: draft.name, language: draft.language, category: draft.category, components: await metaComponents(cfg, draft) });
    const mapped = mapMetaStatus(res.status);
    await db.template.update({
      where: { id: created.id },
      data: { metaId: res.id, status: mapped, category: res.category as never, lastSyncedAt: new Date() },
    });
    if (mapped === "APPROVED" && draft.headerMediaUrl) {
      await markTemplateImagePublic(draft.headerMediaUrl, clientId);
    }
  } catch (e) {
    await db.template.update({ where: { id: created.id }, data: { statusReason: errText(e) } });
    safeRevalidatePath("/dashboard/templates");
    return { ok: false, id: created.id, message: `Saved as a draft, but Meta rejected it: ${errText(e)}` };
  }
  safeRevalidatePath("/dashboard/templates");
  return { ok: true, id: created.id, message: "Submitted to Meta for approval." };
}

export async function syncTemplates(): Promise<ActionResult> {
  const s = await requireManager(true);
  if ("denied" in s) return { ok: false, message: s.denied };
  const { clientId } = s;
  const accounts = (await clientAccounts(clientId)).filter((a) => a.cfg.live);
  if (!accounts.length) return { ok: false, message: "Add a WhatsApp number for this client on the Clients page to sync templates from Meta." };

  // Each WhatsApp Business Account has its own templates, so sync them one by one.
  let total = 0;
  let imported = 0;
  const failed: string[] = [];
  for (const { businessAccountId, labels, cfg } of accounts) {
    try {
      const remote = await listMetaTemplates(cfg);
      total += remote.length;
      for (const r of remote) {
        const parsed = fromMetaComponents(r.components ?? []);
        const status = mapMetaStatus(r.status);
        const category = (["MARKETING", "UTILITY", "AUTHENTICATION"].includes(r.category) ? r.category : "UTILITY") as never;
        const local = await db.template.findFirst({
          where: { clientId, OR: [{ metaId: r.id }, { businessAccountId, name: r.name, language: r.language }] },
        });
        const content = {
          ...parsed,
          headerText: parsed.headerType === "TEXT" ? parsed.headerText : null,
          footer: parsed.footer || null,
          category,
          status,
          statusReason: r.rejected_reason && r.rejected_reason !== "NONE" ? r.rejected_reason : null,
          metaId: r.id,
          businessAccountId,
          lastSyncedAt: new Date(),
        };
        // An image template that never had a picture would send the common image; find the right one.
        // An empty link means someone removed it on purpose, so it's left alone.
        const image =
          parsed.headerType === "IMAGE" && local?.headerMediaUrl == null ? await syncedHeaderImage(r.name, r.components ?? []) : null;
        if (local) {
          const hasChanged =
            local.status !== content.status ||
            local.statusReason !== content.statusReason ||
            local.category !== content.category ||
            local.body !== content.body ||
            local.headerType !== content.headerType ||
            local.headerText !== content.headerText ||
            local.footer !== content.footer ||
            local.metaId !== content.metaId ||
            local.businessAccountId !== content.businessAccountId ||
            (image != null && local.headerMediaUrl !== image) ||
            stable(local.buttons) !== stable(content.buttons);

          if (hasChanged) {
            await db.template.update({ where: { id: local.id }, data: { ...content, ...(image && { headerMediaUrl: image }) } });
            if (image && content.status === "APPROVED") await markTemplateImagePublic(image, local.clientId);
          } else {
            await db.$executeRaw`
              UPDATE "Template"
              SET "lastSyncedAt" = ${content.lastSyncedAt}
              WHERE "id" = ${local.id}
            `;
          }
        } else {
          await db.template.create({ data: { clientId, name: r.name, language: r.language, ...content, ...(image && { headerMediaUrl: image }), variables: { "1": { source: "first_name" } } } });
          if (image && content.status === "APPROVED") await markTemplateImagePublic(image, clientId);
          imported++;
        }
      }
    } catch (e) {
      failed.push(`${labels.join(", ")}: ${errText(e)}`);
    }
  }
  safeRevalidatePath("/dashboard/templates");
  const ok = accounts.length - failed.length;
  const synced = `Synced ${total} templates from ${ok} WhatsApp account${ok === 1 ? "" : "s"}${imported ? `, ${imported} new` : ""}.`;
  if (failed.length) return { ok: ok > 0, message: `${ok ? `${synced} ` : ""}Couldn't sync ${failed.join("; ")}` };
  return { ok: true, message: synced };
}

export async function deleteTemplate(id: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const t = await db.template.findUnique({ where: { id }, include: { _count: { select: { campaigns: true } } } });
  if (!t || !mine(s, t.clientId)) return { ok: false, message: "Template not found." };
  if (t._count.campaigns) return { ok: false, message: "This template is used by a campaign. Change or delete the campaign first." };

  // Clear any client references (refill or winback template settings)
  await db.client.updateMany({ where: { id: t.clientId, refillTemplateId: id }, data: { refillTemplateId: null } });
  await db.client.updateMany({ where: { id: t.clientId, winbackTemplateId: id }, data: { winbackTemplateId: null } });

  try {
    const { cfg } = await senderForAccount(t.clientId, t.businessAccountId);
    if (cfg.live) await deleteMetaTemplate(cfg, t.name);
  } catch (e) {
    const msg = errText(e);
    // If the template was already deleted in Meta or not found, proceed with deleting from our database
    if (
      !msg.toLowerCase().includes("not found") &&
      !msg.toLowerCase().includes("does not exist") &&
      !msg.toLowerCase().includes("2593002") &&
      !msg.toLowerCase().includes("param hsm_id")
    ) {
      console.warn(`[deleteTemplate] Meta delete warning for "${t.name}":`, msg);
    }
  }
  await db.template.delete({ where: { id } });
  safeRevalidatePath("/dashboard/templates");
  return { ok: true, message: "Template deleted." };
}

export async function sendTestMessage(id: string, rawPhone: string): Promise<ActionResult> {
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { ok: false, message: "Enter a valid mobile number." };
  const t = await db.template.findUnique({ where: { id } });
  if (!t || !mine(s, t.clientId)) return { ok: false, message: "Template not found." };
  const settings = await getSettings();
  if (!templateSendable(settings, t)) return { ok: false, message: "Only templates approved by Meta can be sent." };
  // Sent from a number in the account that approved the template.
  const { number, cfg } = await senderForAccount(t.clientId, t.businessAccountId);
  const ready = await readiness(settings, cfg);
  if (!ready.ok) return { ok: false, message: ready.reason };

  if (number?.displayPhone && normalizePhone(number.displayPhone) === phone) {
    return {
      ok: false,
      message: `Meta doesn't allow sending a message to the sending number itself (${number.displayPhone}). Please enter another phone number to test.`,
    };
  }

  const customer =
    (await db.customer.findUnique({ where: { clientId_phone: { clientId: t.clientId, phone } } })) ??
    (await db.customer.create({ data: { clientId: t.clientId, phone, name: "Test recipient", tags: ["test"] } }));
  try {
    const res = await deliver(settings, t, customer, cfg);
    await createSentTemplateMessage({
      clientId: t.clientId,
      messageData: {
        customerId: customer.id,
        templateId: t.id,
        templateName: t.name,
        body: res.text,
        status: "SENT",
        waMessageId: res.id,
        simulated: res.simulated,
        provider: res.provider,
        sentAt: new Date(),
        senderId: res.provider === "META" ? (number?.id ?? null) : null,
      },
      template: t as unknown as Sendable & { id?: string; metaId?: string | null },
      customer,
      cfg,
      renderedText: res.text,
    });
    safeRevalidatePath("/dashboard/messages");
    return { ok: true, message: res.simulated ? "Simulated send logged (demo mode)." : `Test sent to +${phone}${number?.displayPhone ? ` from ${number.displayPhone}` : ""}.` };
  } catch (e) {
    const code = e instanceof MetaError ? (e.code ?? null) : null;
    const error = explainError(code, errText(e));
    const rendered = renderFor(
      { ...t, headerText: t.headerText ?? "", footer: t.footer ?? "", variables: (t.variables ?? {}) as VarMap },
      customer,
    );
    await createSentTemplateMessage({
      clientId: t.clientId,
      messageData: {
        customerId: customer.id,
        templateId: t.id,
        templateName: t.name,
        body: rendered.body,
        status: "FAILED",
        provider: settings.provider,
        errorCode: code,
        error,
        failedAt: new Date(),
        senderId: settings.provider === "META" ? (number?.id ?? null) : null,
      },
      template: t as unknown as Sendable & { id?: string; metaId?: string | null },
      customer,
      cfg,
      renderedText: rendered.body,
    });
    return { ok: false, message: error };
  }
}

/** The client's default image, used by image templates that have none of their own. Empty clears it. */
export async function setDefaultImage(url: string): Promise<ActionResult> {
  const s = await requireManager(true, { evenIfLocked: true });
  if ("denied" in s) return { ok: false, message: s.denied };
  const u = url.trim();
  if (u && !/^https:\/\/\S+$/.test(u)) return { ok: false, message: "Use a public https:// image link." };
  await db.client.update({ where: { id: s.clientId }, data: { defaultImageUrl: u || null } });
  safeRevalidatePath("/dashboard/templates");
  return { ok: true, message: u ? "Default image saved. Image templates without their own picture now use it." : "Default image removed." };
}

/**
 * Cross-WABA Template Clone Handoff (Gap 5):
 * Copies template content into a target WABA owned by the same tenant and optionally submits
 * a brand-new Meta review request. NEVER transfers approval status, `metaId`, or quality history.
 */
export async function cloneTemplateToWaba(
  sourceTemplateId: string,
  targetBusinessAccountId: string,
  submitToMeta = true,
): Promise<ActionResult & { status?: string; name?: string }> {
  trackPress("template.clone_waba");
  const s = await requireManager();
  if ("denied" in s) return { ok: false, message: s.denied };
  const src = await db.template.findUnique({ where: { id: sourceTemplateId } });
  if (!src || !mine(s, src.clientId)) return { ok: false, message: "Source template not found." };
  const clientId = src.clientId;

  const numbers = await clientNumbers(clientId);
  const targetWaba = targetBusinessAccountId.trim();
  if (!targetWaba || !numbers.some((n) => n.businessAccountId === targetWaba)) {
    return { ok: false, message: "Target WhatsApp Business Account was not found on this workspace." };
  }
  if (src.businessAccountId === targetWaba) {
    return { ok: false, message: "This template already belongs to the selected WhatsApp Business Account." };
  }

  const block = await planCapacityBlock(clientId, "tmpl");
  if (block) return { ok: false, message: block };

  // Find an unused Meta-safe template name on target WABA
  let candidateName = src.name;
  for (let suffix = 2; suffix <= 20; suffix++) {
    const taken = await db.template.findFirst({
      where: { clientId, businessAccountId: targetWaba, name: candidateName, language: src.language },
      select: { id: true },
    });
    if (!taken) break;
    candidateName = `${src.name.slice(0, 48)}_w${suffix}`;
  }

  const created = await db.template.create({
    data: {
      clientId,
      businessAccountId: targetWaba,
      name: candidateName,
      language: src.language,
      category: src.category,
      headerType: src.headerType,
      headerText: src.headerText,
      headerMediaUrl: src.headerMediaUrl,
      body: src.body,
      footer: src.footer,
      buttons: src.buttons ?? [],
      variables: src.variables ?? {},
      codeExpiryMins: src.codeExpiryMins,
      securityNote: src.securityNote,
      // Approval is ALWAYS independent per WABA — never copy source APPROVED status or metaId!
      status: "DRAFT",
      metaId: null,
      statusReason: null,
    },
  });

  if (!submitToMeta) {
    safeRevalidatePath("/dashboard/templates");
    safeRevalidatePath("/dashboard/campaigns/new");
    return {
      ok: true,
      id: created.id,
      name: created.name,
      status: "DRAFT",
      message: `Copied "${created.name}" as a Draft to the target WhatsApp account. Submit it for Meta review before sending.`,
    };
  }

  const settings = await getSettings();
  const { cfg } = await senderForAccount(clientId, targetWaba);
  if (settings.provider !== "META" || !cfg.live) {
    await db.template.update({ where: { id: created.id }, data: { status: "PENDING" } });
    safeRevalidatePath("/dashboard/templates");
    safeRevalidatePath("/dashboard/campaigns/new");
    return {
      ok: true,
      id: created.id,
      name: created.name,
      status: "PENDING",
      message: `Copied "${created.name}" to the target WhatsApp account (Pending review — approval is independent per WABA).`,
    };
  }

  try {
    const draftPayload: TemplateDraft = {
      name: created.name,
      language: created.language,
      category: created.category,
      headerType: created.headerType,
      headerText: created.headerText ?? "",
      headerMediaUrl: created.headerMediaUrl ?? "",
      body: created.body,
      footer: created.footer ?? "",
      buttons: (Array.isArray(created.buttons) ? created.buttons : []) as TemplateDraft["buttons"],
      variables: (created.variables ?? {}) as VarMap,
      codeExpiryMins: created.codeExpiryMins ?? 10,
      securityNote: created.securityNote,
      businessAccountId: targetWaba,
    };
    const res = await createMetaTemplate(cfg, {
      name: created.name,
      language: created.language,
      category: created.category,
      components: await metaComponents(cfg, draftPayload),
    });
    const mapped = mapMetaStatus(res.status);
    await db.template.update({
      where: { id: created.id },
      data: { metaId: res.id, status: mapped, category: res.category as never, lastSyncedAt: new Date() },
    });
    if (mapped === "APPROVED" && created.headerMediaUrl) {
      await markTemplateImagePublic(created.headerMediaUrl, clientId);
    }
    safeRevalidatePath("/dashboard/templates");
    safeRevalidatePath("/dashboard/campaigns/new");
    return {
      ok: true,
      id: created.id,
      name: created.name,
      status: mapped,
      message:
        mapped === "APPROVED"
          ? `Copied "${created.name}" to the target WABA and Meta approved it.`
          : `Copied "${created.name}" to the target WABA and submitted to Meta for independent review (status: ${mapped}).`,
    };
  } catch (e) {
    await db.template.update({ where: { id: created.id }, data: { statusReason: errText(e) } });
    safeRevalidatePath("/dashboard/templates");
    return {
      ok: false,
      id: created.id,
      name: created.name,
      status: "DRAFT",
      message: `Copied as a Draft on the target WABA, but Meta review submission failed: ${errText(e)}`,
    };
  }
}
