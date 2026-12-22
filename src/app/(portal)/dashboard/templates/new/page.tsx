import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PageHeader, PickClientNotice } from "@/components/ui";
import { db } from "@/lib/db";
import { previewCustomer } from "@/lib/preview-customer";
import { clientAccounts } from "@/lib/senders";
import { getScope, owned } from "@/lib/session";
import { getTenantPersonalisationFields } from "@/lib/personalisation-fields";
import type { TemplateButton, VarMap } from "@/lib/template";
import { TemplateEditor } from "../template-editor";
import { planGate } from "@/app/dashboard/plan-lock";

export const metadata: Metadata = { title: "New template" };

export default async function NewTemplatePage({ searchParams }: PageProps<"/dashboard/templates/new">) {
  const locked = await planGate();
  if (locked) return locked;
  const scope = await getScope();
  if (!scope.canManage) redirect("/dashboard/templates");
  if (!scope.clientId) return <><PageHeader title="New template" back={{ href: "/dashboard/templates", label: "Templates" }} /><PickClientNotice what="template" /></>;
  const sp = await searchParams;
  const rawAccounts = await clientAccounts(scope.clientId);
  const accounts = rawAccounts.map((a) => ({
    id: a.businessAccountId,
    label: `${a.displayLabels.join(", ")} · account ${a.businessAccountId}`,
    display: a.displayLabels.join(", "),
  }));
  const wabaParam = typeof sp.waba === "string" ? sp.waba.trim() : "";
  const validWabaParam = wabaParam && accounts.some((a) => a.id === wabaParam) ? wabaParam : null;
  // "Duplicate" on a template card: start from a copy of that template, optionally targeted at another WABA.
  const from = sp.from;
  const src = typeof from === "string" ? await db.template.findFirst({ where: { id: from, ...owned(scope), clientId: scope.clientId } }) : null;
  const [previewFor, personalisationOptions] = await Promise.all([
    previewCustomer(scope.clientId),
    getTenantPersonalisationFields(scope.clientId, (src?.variables as VarMap | null | undefined) ?? null),
  ]);
  if (src) {
    const targetAccountId = validWabaParam ?? src.businessAccountId ?? accounts[0]?.id ?? null;
    const isCrossAccount = Boolean(validWabaParam && src.businessAccountId && validWabaParam !== src.businessAccountId);
    const targetDisplay = accounts.find((a) => a.id === targetAccountId)?.display;
    return (
      <>
        <PageHeader
          title={isCrossAccount && targetDisplay ? `Copy template to ${targetDisplay}` : "Duplicate template"}
          back={{ href: "/dashboard/templates", label: "Templates" }}
          description={
            isCrossAccount && targetDisplay
              ? `Copying "${src.name}" to ${targetDisplay} (account ${targetAccountId}). Meta approves templates per WhatsApp account — review and submit.`
              : `A copy of ${src.name}. Give it a new name, change what you need and send it to Meta.`
          }
        />
        <TemplateEditor
          id={null}
          previewFor={previewFor}
          personalisationOptions={personalisationOptions}
          businessName={scope.clientName ?? process.env.BUSINESS_NAME ?? "Your Business"}
          accounts={accounts.map(({ id, label }) => ({ id, label }))}
          initial={{
            name: isCrossAccount ? src.name.slice(0, 512) : `${src.name}_copy`.slice(0, 512),
            language: src.language,
            category: src.category,
            headerType: src.headerType,
            headerText: src.headerText ?? "",
            headerMediaUrl: src.headerMediaUrl ?? "",
            body: src.body,
            footer: src.footer ?? "",
            buttons: src.buttons as TemplateButton[],
            variables: src.variables as VarMap,
            codeExpiryMins: src.codeExpiryMins,
            securityNote: src.securityNote,
            businessAccountId: targetAccountId,
          }}
        />
      </>
    );
  }
  const initialAccountId = validWabaParam ?? accounts[0]?.id ?? null;
  const initialDisplay = accounts.find((a) => a.id === initialAccountId)?.display;
  return (
    <>
      <PageHeader
        title="New template"
        back={{ href: "/dashboard/templates", label: "Templates" }}
        description={
          accounts.length > 1 && initialDisplay
            ? `Pick the WhatsApp account (${initialDisplay} selected), write the message and preview it exactly as customers will see it.`
            : "Pick a category, write the message and preview it exactly as customers will see it."
        }
      />
      <TemplateEditor
        id={null}
        previewFor={previewFor}
        personalisationOptions={personalisationOptions}
        businessName={scope.clientName ?? process.env.BUSINESS_NAME ?? "Your Business"}
        accounts={accounts.map(({ id, label }) => ({ id, label }))}
        initial={{
          name: "",
          language: "en",
          category: "MARKETING",
          // A blank message to write (the boxes show what goes where); no made-up offer to delete first.
          headerType: "NONE",
          headerText: "",
          headerMediaUrl: "",
          body: "",
          footer: "Reply STOP to unsubscribe",
          buttons: [],
          variables: {},
          codeExpiryMins: 10,
          securityNote: true,
          businessAccountId: initialAccountId,
        }}
      />
    </>
  );
}
