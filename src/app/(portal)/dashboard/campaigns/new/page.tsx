import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { PageHeader, PickClientNotice } from "@/components/ui";
import { daysAgo } from "@/lib/format";
import { getScope } from "@/lib/session";
import { CampaignForm } from "../campaign-form";
import { campaignFormData } from "../form-data";
import { planGate } from "@/app/dashboard/plan-lock";
import type { PreviousCampaignStrategy } from "@/lib/previous-campaign-planner-shared";

export const metadata: Metadata = { title: "New campaign" };
export const dynamic = "force-dynamic";

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const locked = await planGate();
  if (locked) return locked;
  // ?tag=… (from Customers › selected customers, or a group to reach) picks that audience.
  const sp = await searchParams;
  const tag = typeof sp.tag === "string" ? sp.tag.trim().slice(0, 80) : "";
  const fromCampaign = typeof sp.fromCampaign === "string" ? sp.fromCampaign.trim().slice(0, 64) : "";
  const bucketParam = typeof sp.bucket === "string" ? sp.bucket.trim().toUpperCase() : "";
  const requestedSender = typeof sp.sender === "string" ? sp.sender.trim().slice(0, 64) : "";
  const scope = await getScope();
  if (!scope.canManage) redirect("/dashboard/campaigns");
  if (!scope.clientId) return <><PageHeader title="New campaign" back={{ href: "/dashboard/campaigns", label: "Campaigns" }} /><PickClientNotice what="campaign" /></>;
  const { templates, audience, numbers, segments } = await campaignFormData(scope.clientId);
  const pickedSenderObj = requestedSender ? numbers.find((n) => n.id === requestedSender) : null;
  const effectiveDefaultAccount = pickedSenderObj?.businessAccountId ?? numbers[0]?.businessAccountId;
  const initialRecovery: { fromCampaignId: string; strategy: PreviousCampaignStrategy } | undefined = fromCampaign
    ? {
        fromCampaignId: fromCampaign,
        strategy: bucketParam === "HELD_GAP" || bucketParam === "HELD_SOFT" ? "ONLY_UNREACHED" : "FRESH_AND_UNREACHED",
      }
    : undefined;
  const tomorrow = daysAgo(-1).toISOString().slice(0, 10);
  return (
    <>
      <PageHeader title="New campaign" back={{ href: "/dashboard/campaigns", label: "Campaigns" }} description={`For ${scope.clientName}. Choose what to send, when to send it and how fast.`} descriptionTa={`${scope.clientName}-க்காக. என்ன அனுப்புவது, எப்போது, எவ்வளவு வேகமாக என்பதைத் தேர்வு செய்யுங்கள்.`} />
      <CampaignForm
        id={null}
        templates={templates}
        audience={audience}
        numbers={numbers}
        segments={segments}
        initialRecovery={initialRecovery}
        initial={{
          name: fromCampaign ? "Follow-up campaign" : tag ? `For ${tag.replace(/^aud:/, "saved group ")}` : "",
          // Campaigns are promotions: start on the first approved Marketing template (not an order update such as
          // "order cancelled"), falling back to any approved one.
          templateId: (() => {
            const forNumber = templates.filter((t) => t.status === "APPROVED" && (!effectiveDefaultAccount || !t.businessAccountId || t.businessAccountId === effectiveDefaultAccount));
            return (forNumber.find((t) => t.category === "MARKETING") ?? forNumber[0])?.id ?? "";
          })(),
          senderId: pickedSenderObj ? pickedSenderObj.id : "",
          audienceTag: tag,
          scheduleType: "WEEKLY",
          daysOfWeek: [2, 5],
          sendTime: "10:00",
          runDate: tomorrow,
          batchSize: 100,
          intervalMinutes: 10,
          active: true,
          includeIds: [],
          excludeIds: [],
          skipUnread: false,
          segments: [],
        }}
      />
    </>
  );
}
