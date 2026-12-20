"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { cleanValues, readFields } from "@/lib/custom-fields";
import { atomicMergeCustomerExtraInTx, atomicResolveAutomationCapture } from "@/lib/customer-extra-store";
import { kickSheetSync } from "@/lib/gsheet/sync";
import { formatPhone, MAX_NUMBERS, readPhones } from "@/lib/phone";
import { numbersNote, otherNumbers, setOtherNumbers } from "@/lib/linked-numbers";
import { defaultRegion, homeCityOf, regionsFor } from "@/lib/regions";
import { getScope, owned, PLAN_LOCKED_MESSAGE } from "@/lib/session";
import { mergeChatCustomerTags } from "@/lib/conversation/normalize";

export type UpdateChatCustomerProfileInput = {
  customerId: string;
  expectedUpdatedAt?: string;
  profile?: {
    name?: string;
    location?: string | null;
    region?: string | null;
    purchases?: string | null;
    tags?: string[];
    extra?: Record<string, string>;
  };
  identity?: {
    phone?: string;
    otherPhones?: string;
  };
  consent?: {
    optedOut: boolean;
    optInSource?: string;
  };
  archive?: {
    action: "ARCHIVE" | "RESTORE";
    reason?: string;
  };
};

export type UpdateChatCustomerProfileResult = {
  ok: boolean;
  message: string;
  updatedAt?: string;
  fieldErrors?: Record<string, string>;
};

/**
 * Updates customer details from the Chats Contact Info panel with split RBAC:
 * - STAFF (`canOperate`): edit conversational profile (`name`, `location`, `region`, `purchases` notes,
 *   user `tags`, tenant `customFields`) AND mark `optedOut = true` when a customer asks to stop offers.
 * - MANAGER / ADMIN (`canManage`): modify primary/linked phone numbers, re-enable marketing opt-in
 *   (requiring opt-in source evidence), or archive/restore customer profiles.
 */
export async function updateChatCustomerProfile(
  input: UpdateChatCustomerProfileInput,
): Promise<UpdateChatCustomerProfileResult> {
  const scope = await getScope();
  if (scope.planLocked) return { ok: false, message: PLAN_LOCKED_MESSAGE };
  if (!scope.canOperate) {
    return { ok: false, message: "Your login can view chats but cannot update customer details." };
  }

  const existing = await db.customer.findFirst({
    where: { id: input.customerId, ...owned(scope) },
    include: {
      client: { select: { name: true, homeCity: true, customFields: true } },
    },
  });
  if (!existing) {
    return { ok: false, message: "Customer not found." };
  }

  // Enforce optimistic concurrency when provided
  if (input.expectedUpdatedAt && existing.updatedAt.toISOString() !== input.expectedUpdatedAt) {
    return {
      ok: false,
      message: "This profile was updated just now in another tab. Refresh to load the latest details before saving.",
    };
  }

  // Enforce strict RBAC on identity, opt-in re-enable, and archive/restore operations
  if (input.identity && !scope.canManage) {
    return { ok: false, message: "Only managers or administrators can change customer phone numbers." };
  }
  if (input.archive && !scope.canManage) {
    return { ok: false, message: "Only managers or administrators can archive or restore customers." };
  }
  if (input.consent && input.consent.optedOut === false && !scope.canManage) {
    return { ok: false, message: "Only managers or administrators can opt a customer back into messages." };
  }

  const updateData: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};
  let pendingExtraPatch: { definedFieldKeys: string[]; flatPatch: Record<string, string> } | null = null;

  if (input.profile) {
    if (input.profile.name !== undefined) {
      const cleanName = input.profile.name.trim();
      if (!cleanName || cleanName.length > 120) {
        fieldErrors.name = "Enter a customer name (1–120 characters).";
      } else {
        updateData.name = cleanName;
      }
    }

    if (input.profile.location !== undefined) {
      const cleanLoc = input.profile.location?.trim() || null;
      updateData.location = cleanLoc;
      if (input.profile.region === undefined && cleanLoc && !existing.region) {
        updateData.region = defaultRegion(homeCityOf(existing.client));
      }
    }

    if (input.profile.region !== undefined) {
      const city = homeCityOf(existing.client);
      const allowedRegions = regionsFor(city);
      const picked = input.profile.region?.trim() || null;
      if (picked && !allowedRegions.includes(picked)) {
        fieldErrors.region = `Pick a valid delivery region (${allowedRegions.join(", ")}).`;
      } else {
        updateData.region = picked;
      }
    }

    if (input.profile.purchases !== undefined) {
      updateData.purchases = input.profile.purchases?.trim().slice(0, 1000) || null;
    }

    if (input.profile.tags !== undefined) {
      updateData.tags = mergeChatCustomerTags(existing.tags, input.profile.tags, existing.client.name);
    }

    if (input.profile.extra !== undefined) {
      const fields = readFields(existing.client.customFields, "customer");
      const checked = cleanValues(fields, input.profile.extra);
      if ("error" in checked) {
        fieldErrors.extra = checked.error;
      } else {
        pendingExtraPatch = {
          definedFieldKeys: fields.map((f) => f.key),
          flatPatch: checked.values,
        };
      }
    }
  }

  let linkedOthers: string[] | null = null;
  if (input.identity && (input.identity.phone !== undefined || input.identity.otherPhones !== undefined)) {
    const currentOther = (await otherNumbers(existing.clientId, existing)).map((o) => o.phone);
    const main = readPhones(input.identity.phone ?? existing.phone);
    const more = readPhones(input.identity.otherPhones);
    const bad = [...main.bad, ...more.bad];
    if (bad.length) {
      fieldErrors.phone = `Couldn't read ${bad.map((b) => `"${b}"`).join(", ")} as a mobile number.`;
    } else {
      const phone = main.phones[0];
      if (!phone) {
        fieldErrors.phone = "Enter a valid mobile number with country code.";
      } else {
        const clash = await db.customer.findUnique({
          where: { clientId_phone: { clientId: existing.clientId, phone } },
          select: { id: true, name: true },
        });
        if (clash && clash.id !== existing.id) {
          fieldErrors.phone = `+${phone} already belongs to ${clash.name}.`;
        } else {
          const others = [
            ...new Set([
              ...(input.identity.otherPhones === undefined ? currentOther : []),
              ...main.phones.slice(1),
              ...more.phones,
            ]),
          ].filter((p) => p !== phone);
          if (others.length + 1 > MAX_NUMBERS) {
            fieldErrors.phone = `One customer can have up to ${MAX_NUMBERS} numbers.`;
          } else {
            updateData.phone = phone;
            if (input.identity.otherPhones !== undefined || main.phones.length > 1) {
              linkedOthers = others;
            }
          }
        }
      }
    }
  }

  if (input.consent) {
    if (input.consent.optedOut) {
      updateData.optedOut = true;
      updateData.optInAt = null;
      updateData.optInSource = null;
    } else {
      const source = input.consent.optInSource?.trim();
      if (!source || source.length < 3) {
        fieldErrors.consent = "Record how the customer re-agreed to WhatsApp messages (required for compliance).";
      } else {
        updateData.optedOut = false;
        updateData.optInSource = source.slice(0, 200);
        updateData.optInAt = new Date();
      }
    }
  }

  if (input.archive) {
    if (input.archive.action === "ARCHIVE") {
      updateData.deletedAt = new Date();
      updateData.deleteReason = input.archive.reason?.trim().slice(0, 200) || "Archived from Chats";
    } else {
      updateData.deletedAt = null;
      updateData.deletedBy = null;
      updateData.deleteReason = null;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstErr = Object.values(fieldErrors)[0] || "Check the highlighted details.";
    return { ok: false, message: firstErr, fieldErrors };
  }

  if (Object.keys(updateData).length === 0 && !pendingExtraPatch && linkedOthers === null) {
    return { ok: true, message: "No changes to save.", updatedAt: existing.updatedAt.toISOString() };
  }

  const saved = await db.$transaction(async (tx) => {
    if (pendingExtraPatch) {
      const merged = await atomicMergeCustomerExtraInTx(tx, {
        clientId: existing.clientId,
        customerId: existing.id,
        definedFieldKeys: pendingExtraPatch.definedFieldKeys,
        flatPatch: pendingExtraPatch.flatPatch,
        removeUnsetDefinedKeys: true,
        expectedUpdatedAt: input.expectedUpdatedAt ? new Date(input.expectedUpdatedAt) : null,
        extraScalarUpdates: updateData,
      });
      if (!merged.ok) {
        throw new Error("CONCURRENT_UPDATE");
      }
      return { id: existing.id, updatedAt: merged.updatedAt };
    }

    // Re-check ownership & concurrency atomically inside the transaction
    const guard = await tx.customer.updateMany({
      where: {
        id: existing.id,
        clientId: existing.clientId,
        ...(input.expectedUpdatedAt ? { updatedAt: new Date(input.expectedUpdatedAt) } : {}),
      },
      data: updateData,
    });
    if (guard.count !== 1) {
      throw new Error("CONCURRENT_UPDATE");
    }
    return tx.customer.findUniqueOrThrow({
      where: { id: existing.id },
      select: { id: true, updatedAt: true },
    });
  }).catch((err: unknown) => {
    if (err instanceof Error && err.message === "CONCURRENT_UPDATE") return null;
    throw err;
  });

  if (!saved) {
    return {
      ok: false,
      message: "This profile was updated elsewhere just now. Refresh and try again.",
    };
  }

  const linkNote = linkedOthers ? numbersNote(await setOtherNumbers(existing.clientId, existing.id, linkedOthers), formatPhone) : "";
  try {
    revalidatePath("/dashboard/replies");
    revalidatePath("/dashboard/customers");
    revalidatePath(`/dashboard/customers/${existing.id}`);
  } catch {
    // Non-request execution (e.g. direct unit/integration tests) has no Next static generation store.
  }
  kickSheetSync(existing.clientId);

  return {
    ok: true,
    message: `Saved profile updates.${linkNote}`,
    updatedAt: saved.updatedAt.toISOString(),
  };
}

/** Resolves a chatbot-captured field or conflict inside Customer.extra.automation with CAS & row locking. */
export async function resolveAutomationCaptureAction(input: {
  customerId: string;
  fieldKey: string;
  decision: "CONFIRM_PENDING" | "KEEP_EXISTING" | "DISMISS_PENDING" | "MARK_VERIFIED";
  expectedPendingValue?: string | null;
  expectedValue?: string | null;
}): Promise<UpdateChatCustomerProfileResult> {
  const scope = await getScope();
  if (scope.planLocked) return { ok: false, message: PLAN_LOCKED_MESSAGE };
  if (!scope.canOperate) {
    return { ok: false, message: "Your login can view chats but cannot verify customer fields." };
  }

  const customer = await db.customer.findFirst({
    where: { id: input.customerId, ...owned(scope) },
    select: { id: true, clientId: true, client: { select: { customFields: true } } },
  });
  if (!customer) return { ok: false, message: "Customer not found." };

  const res = await atomicResolveAutomationCapture({
    clientId: customer.clientId,
    customerId: customer.id,
    fieldKey: input.fieldKey,
    decision: input.decision,
    expectedPendingValue: input.expectedPendingValue,
    expectedValue: input.expectedValue,
    tenantCustomFields: readFields(customer.client.customFields, "customer"),
  });

  if (!res.ok) {
    return {
      ok: false,
      message:
        res.reason === "STALE_CONFLICT"
          ? "This captured value was updated elsewhere just now. Refresh to view the latest details."
          : "Captured field record not found.",
    };
  }

  try {
    revalidatePath("/dashboard/replies");
    revalidatePath("/dashboard/customers");
    revalidatePath(`/dashboard/customers/${customer.id}`);
  } catch {}
  kickSheetSync(customer.clientId);

  return {
    ok: true,
    message:
      input.decision === "CONFIRM_PENDING"
        ? "Confirmed updated value from chatbot."
        : input.decision === "MARK_VERIFIED"
          ? "Marked chatbot detail verified."
          : "Kept existing CRM detail and cleared pending alert.",
    updatedAt: res.updatedAt,
  };
}
