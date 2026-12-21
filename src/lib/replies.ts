import "server-only";
import { Prisma } from "@prisma/client";
import { parseAddressText } from "./address";
import { formAddressText, formValuesFrom } from "./address-form";
import { cleanPersonName, fillCustomerName, isPlaceholderName } from "./customer-name";
import { db } from "./db";
import { maybeAutoUnarchiveOnActivity } from "./chat-archive";
import { forget, memo, replyContextKey } from "./request-memo";
import { INACTIVE_TAG } from "./schedule";

/**
 * Which client's customers a message to this Meta number concerns: the client that owns the
 * number, or (for the env-configured number) every client without numbers of its own.
 */
export function receivingNumber(phoneNumberId?: string) {
  return memo(`receiving:${phoneNumberId ?? ""}`, async () => {
    const number = phoneNumberId ? await db.whatsAppNumber.findUnique({ where: { phoneNumberId }, select: { id: true, clientId: true } }) : null;
    const customers: Prisma.CustomerWhereInput = number ? { clientId: number.clientId } : { client: { numbers: { none: {} } } };
    return { number, customers };
  });
}

export type IncomingReply = {
  phone: string; // digits only
  text: string;
  kind: "text" | "button" | "media" | "order";
  waMessageId?: string;
  /** Our message they tapped a button on or replied to (Meta's context.id), for campaign attribution. */
  contextId?: string | null;
  at?: Date;
  /** Meta phone number that received it; absent for the shared local session. */
  phoneNumberId?: string;
  /** Local session replies can belong to any client. */
  anyClient?: boolean;
  /** A photo, voice note or file on Meta's servers, downloaded when someone views it. */
  media?: { id: string; type: string };
  /** Their WhatsApp profile name (sent with every message): fills in a customer still named by their number. */
  profileName?: string | null;
  /** Inbound Click-to-WhatsApp referral attribution for Conversions API (Turn 74) */
  referral?: {
    source_type?: string;
    source_id?: string;
    headline?: string;
    ctwa_clid?: string;
  };
};

const MEDIA_TYPES = ["image", "audio", "video", "document", "sticker"];

/**
 * Saves a customer's reply against the right client. When several clients share the number
 * the reply came in on, it goes to the one that messaged this customer most recently.
 * Replies from numbers that aren't customers are ignored.
 */
export async function recordReply(r: IncomingReply) {
  if (!r.text.trim()) return null;
  let where: Prisma.CustomerWhereInput = { phone: r.phone };
  let senderId: string | null = null;
  if (!r.anyClient) {
    const { number, customers } = await receivingNumber(r.phoneNumberId);
    where = { ...where, ...customers };
    senderId = number?.id ?? null;
  }
  const candidates = await db.customer.findMany({
    where,
    select: { id: true, name: true, messages: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } } },
  });
  let customer: { id: string; name?: string } | undefined = candidates.sort((a, b) => (b.messages[0]?.createdAt.getTime() ?? 0) - (a.messages[0]?.createdAt.getTime() ?? 0))[0];
  if (!customer) {
    const { number } = await receivingNumber(r.phoneNumberId);
    if (number?.clientId) {
      try {
        const newCust = await db.customer.create({
          data: {
            clientId: number.clientId,
            phone: r.phone,
            // Their WhatsApp name when it is a real one, else their number until they give a name.
            name: cleanPersonName(r.profileName) ?? `+${r.phone}`,
            optInSource: "Inbound WhatsApp Chat",
            optInAt: new Date(),
          },
          select: { id: true },
        });
        customer = { id: newCust.id };
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  const id = customer.id;
  let insertedReply = true;
  // Three independent writes, together (one round instead of three):
  await Promise.all([
    // known only by their number so far: their WhatsApp name fills it in (a real name is never replaced);
    r.profileName && customer.name !== undefined && isPlaceholderName(customer.name) ? fillCustomerName(id, r.profileName).catch(() => false) : null,
    // the reply itself (webhooks retry; the same message id arriving twice is expected);
    db.reply
      .create({
        data: {
          customerId: id,
          senderId,
          text: r.text.trim().slice(0, 4000),
          kind: r.kind,
          mediaId: r.media?.id,
          mediaType: r.media?.type,
          waMessageId: r.waMessageId,
          contextId: r.contextId ?? null,
          receivedAt: r.at ?? new Date(),
          referralSourceType: r.referral?.source_type ?? null,
          referralSourceId: r.referral?.source_id ?? null,
          referralHeadline: r.referral?.headline ?? null,
          ctwaClid: r.referral?.ctwa_clid ?? null,
        },
      })
      .catch((e) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          insertedReply = false;
          return;
        }
        throw e;
      }),
    // they wrote to us, so they are on WhatsApp and want to hear from us: out of Inactive, and "can't receive" no
    // longer holds (lib/engagement-segments.ts puts them in Engaged from this message on). Opt-outs stay as they are.
    db.$executeRaw`
      UPDATE "Customer" SET tags = array_remove(tags, ${INACTIVE_TAG}), unreachable = false, "updatedAt" = now()
      WHERE id = ${id} AND (${INACTIVE_TAG} = ANY(tags) OR unreachable = true)`.catch((e) => console.error("Could not bring the customer back", e)),
  ]);
  // Only genuinely new inbound messages auto-restore an archived thread with Keep Archived turned OFF.
  if (insertedReply) {
    await maybeAutoUnarchiveOnActivity(id).catch((e) => console.error("Could not auto-unarchive customer chat", e));
  }
  // Their 24-hour window starts again from this message.
  forget(replyContextKey(id));

  // Automatically detect delivery addresses sent in chat (text or shared location pin)
  // and sync to the customer profile (if missing) and any active open order without an address.
  if (r.kind === "text" || (r.kind === "media" && /^Location:/i.test(r.text))) {
    try {
      let parsed = parseAddressText(r.text);
      // Read after the update above, with everything the caller gets back: when no address is saved below, this
      // read is the answer (one query fewer on every message).
      const currentCust = await db.customer.findUnique({
        where: { id: customer.id },
        select: {
          id: true,
          clientId: true,
          phone: true,
          name: true,
          optedOut: true,
          tags: true,
          location: true,
          locationRaw: true,
          region: true,
          client: { select: { homeCity: true, name: true } },
          orders: {
            where: { status: { in: ["NEW", "CONFIRMED", "PAID"] } },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { id: true, note: true },
          },
        },
      });
      if (!currentCust) return null;
      let changed = false;
      {
        // Regions are relative to the client's home city; Madurai clients (no city set) keep the first read.
        if (currentCust.client.homeCity) parsed = parseAddressText(r.text, currentCust.client.homeCity);
        const activeOrder = currentCust.orders[0];
        const hasOpenOrderWithoutNote = Boolean(activeOrder && !activeOrder.note?.trim());
        const shouldUseAsAddress =
          parsed.isLikelyAddress || (hasOpenOrderWithoutNote && parsed.confidence >= 30 && Boolean(parsed.area || parsed.pincode));

        if (shouldUseAsAddress && parsed.fullAddress) {
          const customerHasNoAddress = !currentCust.locationRaw?.trim() && !currentCust.location?.trim();
          if (customerHasNoAddress || (!currentCust.locationRaw?.trim() && parsed.fullAddress.length > (currentCust.location?.length ?? 0))) {
            changed = true;
            await db.customer.update({
              where: { id: currentCust.id },
              data: {
                locationRaw: parsed.fullAddress.slice(0, 500),
                ...(parsed.area && !currentCust.location ? { location: parsed.area } : {}),
                ...(parsed.region !== "Not sure" && (!currentCust.region || currentCust.region === "Not sure")
                  ? { region: parsed.region }
                  : {}),
              },
            });
          }
          if (activeOrder && !activeOrder.note?.trim()) {
            await db.order.update({
              where: { id: activeOrder.id },
              data: { note: parsed.fullAddress.slice(0, 500) },
            });
          }
        }
      }
      if (!changed) {
        const { client, ...c } = currentCust;
        return { id: c.id, clientId: c.clientId, phone: c.phone, name: c.name, optedOut: c.optedOut, tags: c.tags, location: c.location, locationRaw: c.locationRaw, region: c.region, client: { name: client.name } };
      }
    } catch (err) {
      console.error("Auto address extraction from reply failed", err);
    }
  }

  return db.customer.findUnique({
    where: { id: customer.id },
    select: { id: true, clientId: true, phone: true, name: true, optedOut: true, tags: true, location: true, locationRaw: true, region: true, client: { select: { name: true } } },
  });
}

/** Text and kind of a Cloud API inbound message. */
export function metaReplyContent(m: {
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { type?: string; button_reply?: { title?: string }; list_reply?: { title?: string }; call_permission_reply?: { response?: string }; nfm_reply?: { name?: string; response_json?: string; body?: string } };
  image?: { caption?: string };
  order?: { product_items?: { quantity?: number | string }[] };
  video?: { caption?: string };
  document?: { caption?: string; filename?: string };
  reaction?: { emoji?: string };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: { name?: { formatted_name?: string } }[];
}): { text: string; kind: IncomingReply["kind"]; media?: IncomingReply["media"] } {
  if (m.text?.body) return { text: m.text.body, kind: "text" };
  // An emoji reaction to one of our messages; an empty emoji means they removed it.
  if (m.type === "reaction") return { text: m.reaction?.emoji ? `Reacted ${m.reaction.emoji}` : "", kind: "media" };
  if (m.type === "location") {
    const l = m.location;
    const where = [l?.name, l?.address].filter(Boolean).join(", ");
    return { text: `Location: ${where || `${l?.latitude}, ${l?.longitude}`}${l?.latitude != null ? ` (https://maps.google.com/?q=${l.latitude},${l.longitude})` : ""}`, kind: "media" };
  }
  if (m.type === "contacts") return { text: `Shared contact: ${m.contacts?.map((c) => c.name?.formatted_name).filter(Boolean).join(", ") || "unnamed"}`, kind: "media" };
  if (m.type === "order") {
    const n = (m.order?.product_items ?? []).reduce((sum, i) => sum + (Number(i.quantity) || 1), 0);
    return { text: `Placed an order from the catalogue (${n} item${n === 1 ? "" : "s"})`, kind: "order" };
  }
  if (m.interactive?.type === "call_permission_reply")
    return { text: m.interactive.call_permission_reply?.response === "accept" ? "Allowed you to call them on WhatsApp" : "Declined calls on WhatsApp", kind: "button" };
  // WhatsApp's address form, filled in and sent back.
  if (m.interactive?.nfm_reply) {
    const v = formValuesFrom(m.interactive.nfm_reply.response_json);
    if (v) return { text: `Delivery address: ${formAddressText(v)}`, kind: "text" };
    return { text: m.interactive.nfm_reply.body?.trim() || "Sent a WhatsApp form", kind: "media" };
  }
  if (m.type === "payment" || (m as Record<string, unknown>).payment) {
    return { text: "UPI payment completed on WhatsApp", kind: "order" };
  }
  const tapped = m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
  if (tapped) return { text: tapped, kind: "button" };
  const caption = m.image?.caption ?? m.video?.caption ?? m.document?.caption ?? m.document?.filename;
  const label =
    {
      image: "Photo",
      video: "Video",
      audio: "Voice note",
      document: "Document",
      sticker: "Sticker",
      location: "Location",
      interactive: "Tapped a WhatsApp button",
      errors: "UPI payment / WhatsApp card",
      unsupported: "UPI payment / WhatsApp card",
      request_welcome: "Opened the chat",
      system: "WhatsApp notice",
    }[m.type ?? ""] ?? (m.type ? `Message (${m.type})` : "Message");
  const file = m.type ? (m as Record<string, { id?: string } | undefined>)[m.type] : undefined;
  const media = file?.id && MEDIA_TYPES.includes(m.type!) ? { id: file.id, type: m.type! } : undefined;
  return { text: caption ? `${label}: ${caption}` : `[${label}]`, kind: "media", media };
}

/** When typed messages stop being allowed (24 hours after the customer last wrote); null if that has passed or they never wrote. */
export function replyWindowEnd(lastReplyAt: Date | undefined, now: Date = new Date()) {
  if (!lastReplyAt) return null;
  const end = new Date(lastReplyAt.getTime() + 24 * 3_600_000);
  return end.getTime() > now.getTime() ? end : null;
}
