/**
 * Starter Automation Blueprints & FAQ Seeds per Business Vertical.
 * Strictly configuration & starter content — every vertical executes through the exact same
 * shared tenant-scoped flow engine (Section 1 / Section 8). Seeded as DRAFT only.
 */

import { PRESCRIPTION_COLLECTION_POLICY, type BotGraphV1, type TriggerType } from "./flow-schema";

export type StarterFlowSeed = {
  key: string;
  name: string;
  description: string;
  triggerType: TriggerType;
  keywords: string[];
  matchMode: "exact" | "contains";
  priority: number;
  graph: BotGraphV1;
};

export type StarterKnowledgeSeed = {
  question: string;
  keywords: string[];
  answer: string;
  locale: "EN" | "TA" | "TANGLISH";
};

function makeCollectAndHandoffGraph(opts: {
  welcomeBody: string;
  menuButtons: [
    { id: "opt1"; title: string; target: "action_cat" | "action_reorder" | "info1" | "collect" },
    { id: "opt2"; title: string; target: "collect" | "action_reorder" | "info2" },
    { id: "opt3"; title: string; target: "handoff" },
  ];
  collectPrompt?: string;
  collectRetry?: string;
  collectTag?: string;
  info1Text?: string;
  info2Text?: string;
  handoffText: string;
  opt1Builtin?: "builtin_catalogue" | "builtin_reorder";
  opt2Builtin?: "builtin_catalogue" | "builtin_reorder";
}): BotGraphV1 {
  const usesCollect = opts.menuButtons.some((b) => b.target === "collect");
  const nodes: BotGraphV1["nodes"] = [
    {
      id: "welcome_menu",
      type: "interactive_buttons",
      label: "Welcome Menu",
      body: opts.welcomeBody,
      footer: "{shop}",
      buttons: opts.menuButtons.map((b) => ({ id: b.id, title: b.title })),
    },
    ...(usesCollect
      ? [
          {
            id: "collect_doc",
            type: "collect_input" as const,
            label: "Collect Document / Photo",
            promptText:
              opts.collectPrompt ||
              "Please upload your photo or PDF document right here, {name}. Our {shop} team will review it shortly.",
            inputKind: "media" as const,
            allowMultiple: true,
            maxFiles: PRESCRIPTION_COLLECTION_POLICY.maxFiles,
            maxInvalidRetries: PRESCRIPTION_COLLECTION_POLICY.maxInvalidInputRetries,
            invalidRetryText:
              opts.collectRetry ||
              "Please send a photo or PDF document here (not plain text), or tap Talk to Staff if you need help.",
            ttlMinutes: PRESCRIPTION_COLLECTION_POLICY.ttlMinutes,
            doneButtonTitle: "Done, Submit",
            cancelButtonTitle: "Talk to Staff",
            applyTag: opts.collectTag || "doc-received",
          },
          {
            id: "doc_ack",
            type: "send_message" as const,
            label: "Document Received Confirmation",
            text: "Thank you {name}! We received {fileCount} file(s) safely at {shop}.",
          },
        ]
      : []),
    {
      id: "handoff_staff",
      type: "handoff",
      label: "Hand over to Staff",
      replyText: opts.handoffText,
      pauseMinutes: 1440,
      applyTag: "needs-staff",
    },
  ];

  const edges: BotGraphV1["edges"] = usesCollect
    ? [
        { id: "e_collect_ok", sourceNodeId: "collect_doc", sourceHandle: "success", targetNodeId: "doc_ack" },
        { id: "e_collect_cancel", sourceNodeId: "collect_doc", sourceHandle: "cancel", targetNodeId: "handoff_staff" },
        { id: "e_doc_handoff", sourceNodeId: "doc_ack", sourceHandle: "next", targetNodeId: "handoff_staff" },
      ]
    : [];

  const wireOpt = (b: (typeof opts.menuButtons)[number], builtin?: "builtin_catalogue" | "builtin_reorder", infoText?: string) => {
    if (b.target === "collect") {
      edges.push({ id: `e_${b.id}`, sourceNodeId: "welcome_menu", sourceHandle: `btn:${b.id}`, targetNodeId: "collect_doc" });
      return;
    }
    if (b.target === "handoff") {
      edges.push({ id: `e_${b.id}`, sourceNodeId: "welcome_menu", sourceHandle: `btn:${b.id}`, targetNodeId: "handoff_staff" });
      return;
    }
    if (b.target === "action_cat" || b.target === "action_reorder") {
      const actionId = `${b.id}_action`;
      nodes.push({
        id: actionId,
        type: "action",
        label: b.title,
        actionKind: builtin ?? (b.target === "action_reorder" ? "builtin_reorder" : "builtin_catalogue"),
      });
      edges.push({ id: `e_${b.id}`, sourceNodeId: "welcome_menu", sourceHandle: `btn:${b.id}`, targetNodeId: actionId });
      edges.push({ id: `e_${b.id}_done`, sourceNodeId: actionId, sourceHandle: "next", targetNodeId: "handoff_staff" });
      return;
    }
    const infoId = `${b.id}_info`;
    nodes.push({
      id: infoId,
      type: "send_message",
      label: b.title,
      text: infoText || "Here are the details from {shop}. Let us know if you'd like to speak with our team.",
    });
    edges.push({ id: `e_${b.id}`, sourceNodeId: "welcome_menu", sourceHandle: `btn:${b.id}`, targetNodeId: infoId });
    edges.push({ id: `e_${b.id}_done`, sourceNodeId: infoId, sourceHandle: "next", targetNodeId: "handoff_staff" });
  };

  wireOpt(opts.menuButtons[0], opts.opt1Builtin, opts.info1Text);
  wireOpt(opts.menuButtons[1], opts.opt2Builtin, opts.info2Text);
  wireOpt(opts.menuButtons[2]);

  return {
    schemaVersion: 1,
    startNodeId: "welcome_menu",
    nodes,
    edges,
  };
}

export const STARTER_BLUEPRINTS: Record<string, StarterFlowSeed[]> = {
  pharmacy: [
    {
      key: "pharmacy-welcome-prescription",
      name: "Pharmacy Welcome & Prescription Collector",
      description: "Greets customers on Hi/Vanakkam, collects multi-page prescription photos/PDFs safely, and hands off to pharmacist.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "vanakkam", "வணக்கம்", "prescription", "medicine", "order"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody:
          "Hi {name}! Welcome to *{shop}* 🏥\nHow can we help you today? Choose an option below:",
        menuButtons: [
          { id: "opt1", title: "Send Prescription", target: "collect" as never },
          { id: "opt2", title: "Medicine Query", target: "info2" },
          { id: "opt3", title: "Talk to Pharmacist", target: "handoff" },
        ],
        collectPrompt:
          "Please send a clear photo or PDF of your doctor's prescription, {name}. You can send up to 5 pages and tap *Done, Submit* when finished.",
        collectRetry:
          "Please upload a photo or PDF of the prescription (not plain text), or tap *Talk to Staff*.",
        collectTag: "prescription-received",
        info2Text: "Tell us the medicine name or pack size you need at {shop}, and our pharmacist will confirm stock right here.",
        handoffText: "Our pharmacist at {shop} has received your request and will reply to you personally here shortly.",
      }),
    },
  ],
  retail: [
    {
      key: "retail-welcome-catalogue",
      name: "Shop Welcome & Catalogue Menu",
      description: "Welcomes customers on Hi, offers Catalogue browsing, Reorder, or direct Staff support.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "vanakkam", "வணக்கம்", "menu", "products"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! 👋 Welcome to *{shop}*.\nTap an option below to get started:",
        menuButtons: [
          { id: "opt1", title: "View Catalogue", target: "action_cat" },
          { id: "opt2", title: "Reorder Last", target: "action_reorder" },
          { id: "opt3", title: "Talk to Us", target: "handoff" },
        ],
        handoffText: "Thanks {name}! Someone from *{shop}* will reply to you here shortly.",
      }),
    },
  ],
  consulting: [
    {
      key: "consulting-welcome-docs",
      name: "Services Menu & Document Intake",
      description: "Presents services overview, collects KYC/PDF documents cleanly, and routes callbacks to staff.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "details", "services", "brochure", "vanakkam", "வணக்கம்"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nSelect how we can assist you today:",
        menuButtons: [
          { id: "opt1", title: "Our Services", target: "info1" },
          { id: "opt2", title: "Upload Documents", target: "collect" },
          { id: "opt3", title: "Book Callback", target: "handoff" },
        ],
        info1Text: "At *{shop}*, we assist with consultations, filings, and documentation. Reply with the service you need or attach documents below.",
        collectPrompt: "Please share your PDF or image document here, {name} (up to 5 files). Tap *Done, Submit* once uploaded.",
        collectTag: "kyc-received",
        handoffText: "Thank you {name}! An advisor from *{shop}* will review and reach out to you shortly.",
      }),
    },
  ],
  restaurant: [
    {
      key: "restaurant-welcome-menu",
      name: "Food & Menu Welcome Flow",
      description: "Shares menu/catalogue, store hours or pickup notes, and routes table/order help to staff.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "menu", "food", "order", "வணக்கம்"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! 🍽️ Welcome to *{shop}*.\nWhat would you like to do today?",
        menuButtons: [
          { id: "opt1", title: "View Menu", target: "action_cat" },
          { id: "opt2", title: "Timings & Pickup", target: "info2" },
          { id: "opt3", title: "Talk to Team", target: "handoff" },
        ],
        info2Text: "Fresh orders at *{shop}* are prepared daily. Send us your preferred items, veg/non-veg note, and delivery or pickup timing!",
        handoffText: "Thanks {name}! Our *{shop}* desk will confirm your request here shortly.",
      }),
    },
  ],
  service: [
    {
      key: "service-welcome-booking",
      name: "Clinic / Salon Booking & Reports Intake",
      description: "Handles visit inquiries, optional previous report upload, and staff confirmation.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "appointment", "booking", "slot", "வணக்கம்"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nHow may we help you today?",
        menuButtons: [
          { id: "opt1", title: "Book Visit / Slot", target: "info1" },
          { id: "opt2", title: "Share Report / Doc", target: "collect" },
          { id: "opt3", title: "Talk to Desk", target: "handoff" },
        ],
        info1Text: "Please reply with your preferred date, time slot, and service needed at *{shop}*.",
        collectPrompt: "Please send your photo or PDF report here, {name}. Tap *Done, Submit* when finished.",
        collectTag: "report-received",
        handoffText: "Thank you {name}! Our *{shop}* coordinator will confirm with you shortly.",
      }),
    },
  ],
  wholesale: [
    {
      key: "wholesale-welcome-bulk",
      name: "Wholesale Rate Card & PO Collector",
      description: "Shares product list, collects PO/GST documents, and connects trade inquiries to sales desk.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "rate", "wholesale", "bulk", "price", "வணக்கம்"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}* Wholesale.\nChoose an option below:",
        menuButtons: [
          { id: "opt1", title: "View Catalogue", target: "action_cat" },
          { id: "opt2", title: "Send PO / GST", target: "collect" },
          { id: "opt3", title: "Trade Inquiry", target: "handoff" },
        ],
        collectPrompt: "Please share your Purchase Order or GST PDF/image here, {name}. Tap *Done, Submit* when uploaded.",
        collectTag: "trade-doc",
        handoffText: "Thank you {name}! Our *{shop}* wholesale team will send trade terms and respond shortly.",
      }),
    },
  ],
  other: [
    {
      key: "general-welcome-flow",
      name: "General Business Welcome & Document Flow",
      description: "Clean default welcome menu with Info, Document Upload, and Direct Staff Support.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "vanakkam", "வணக்கம்"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nHow can we assist you today?",
        menuButtons: [
          { id: "opt1", title: "View Catalogue", target: "action_cat" },
          { id: "opt2", title: "Send Document", target: "collect" },
          { id: "opt3", title: "Talk to Team", target: "handoff" },
        ],
        handoffText: "Thank you {name}! Someone from *{shop}* will reply to you shortly.",
      }),
    },
  ],
  ecommerce_d2c: [
    {
      key: "global-ecom-ad-funnel",
      name: "D2C Storefront Welcome & Ad Lead Flow",
      description: "Global online store flow: showcases products, collects postal/ZIP code, and routes inquiries.",
      triggerType: "GREETING",
      keywords: ["hi", "hello", "hola", "shop", "order", "catalog", "catalogue"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nBrowse our collection or connect with our order desk:",
        menuButtons: [
          { id: "opt1", title: "Browse Products", target: "action_cat" },
          { id: "opt2", title: "Quick Reorder", target: "action_reorder" },
          { id: "opt3", title: "Order Support", target: "handoff" },
        ],
        opt2Builtin: "builtin_reorder",
        handoffText: "Thanks {name}! Our *{shop}* support specialist will assist you shortly.",
      }),
    },
  ],
  healthcare_clinic: [
    {
      key: "global-clinic-intake",
      name: "Clinic Appointment & Report Intake",
      description: "Collects patient report PDFs/photos safely and connects directly with clinic coordinators.",
      triggerType: "GREETING",
      keywords: ["appointment", "clinic", "doctor", "report", "booking", "visit"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Welcome to *{shop}*, {name}.\nHow can our patient care desk assist you?",
        menuButtons: [
          { id: "opt1", title: "Book Visit Slot", target: "info1" },
          { id: "opt2", title: "Upload Report", target: "collect" },
          { id: "opt3", title: "Care Desk", target: "handoff" },
        ],
        info1Text: "Please share your preferred date, time window, and doctor/department name here at *{shop}*.",
        collectPrompt: "Please share your photo or PDF medical report right here, {name}. Tap *Done, Submit* when ready.",
        collectTag: "clinic-report",
        handoffText: "Thank you {name}. A *{shop}* coordinator will review this securely and reply shortly.",
      }),
    },
  ],
  real_estate_agency: [
    {
      key: "global-realestate-lead",
      name: "Real Estate Inquiry & Site Visit Scheduler",
      description: "Captures buyer/renter preferences, brochure requests, and property tour bookings worldwide.",
      triggerType: "GREETING",
      keywords: ["property", "flat", "villa", "rent", "buy", "tour", "site visit"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hello {name}! Welcome to *{shop}*.\nLooking to buy, rent, or schedule a tour?",
        menuButtons: [
          { id: "opt1", title: "Book Property Tour", target: "info1" },
          { id: "opt2", title: "Share Requirement", target: "collect" },
          { id: "opt3", title: "Speak to Advisor", target: "handoff" },
        ],
        info1Text: "Reply with your preferred neighborhood/postal area, budget range, and preferred tour date at *{shop}*.",
        collectPrompt: "Share any reference photo, floor plan, or document here, {name}, or tap *Done, Submit*.",
        collectTag: "property-lead",
        handoffText: "Great, {name}! A *{shop}* property advisor will reach out to you shortly.",
      }),
    },
  ],
  education_coaching: [
    {
      key: "global-edu-admissions",
      name: "Academy Admissions & Course Brochure Flow",
      description: "Answers course inquiries, collects student documents, and schedules counselor callbacks.",
      triggerType: "GREETING",
      keywords: ["course", "admission", "fees", "batch", "class", "syllabus"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nHow can our admissions team guide you?",
        menuButtons: [
          { id: "opt1", title: "Course Schedule", target: "info1" },
          { id: "opt2", title: "Submit Docs", target: "collect" },
          { id: "opt3", title: "Counselor Desk", target: "handoff" },
        ],
        info1Text: "Reply with the course/program name you are interested in at *{shop}* for upcoming batch dates.",
        collectPrompt: "Please upload your application photo or PDF document here, {name}. Tap *Done, Submit* when finished.",
        collectTag: "admission-doc",
        handoffText: "Thank you {name}! An academic counselor from *{shop}* will reply shortly.",
      }),
    },
  ],
  salon_booking: [
    {
      key: "global-salon-booking",
      name: "Salon & Wellness Studio Slot Concierge",
      description: "Streams service menu requests, appointment inquiries, and stylist handoffs cleanly.",
      triggerType: "GREETING",
      keywords: ["salon", "spa", "hair", "booking", "slot", "service"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hi {name}! Welcome to *{shop}*.\nReady to book a service or check today's availability?",
        menuButtons: [
          { id: "opt1", title: "Check Services", target: "action_cat" },
          { id: "opt2", title: "Booking Inquiry", target: "info2" },
          { id: "opt3", title: "Talk to Desk", target: "handoff" },
        ],
        info2Text: "Tell us your preferred date, time, and treatment name for *{shop}*.",
        handoffText: "Thanks {name}! Our *{shop}* front desk will confirm your appointment shortly.",
      }),
    },
  ],
  logistics_support: [
    {
      key: "global-logistics-dispatch",
      name: "Courier, Logistics & Shipment Support Desk",
      description: "Handles tracking inquiries, waybill/invoice uploads, and priority agent routing.",
      triggerType: "GREETING",
      keywords: ["track", "tracking", "parcel", "shipment", "awb", "courier"],
      matchMode: "contains",
      priority: 10,
      graph: makeCollectAndHandoffGraph({
        welcomeBody: "Hello {name}! Welcome to *{shop}* Support.\nHow can we help with your shipment?",
        menuButtons: [
          { id: "opt1", title: "Shipment Status", target: "info1" },
          { id: "opt2", title: "Upload Waybill/POD", target: "collect" },
          { id: "opt3", title: "Dispatch Agent", target: "handoff" },
        ],
        info1Text: "Please share your tracking number / Order ID and destination postal code.",
        collectPrompt: "Please upload your waybill photo or invoice PDF here, {name}. Tap *Done, Submit* when finished.",
        collectTag: "shipment-doc",
        handoffText: "Got it, {name}. A *{shop}* dispatch coordinator will update you shortly.",
      }),
    },
  ],
};

export const STARTER_KNOWLEDGE: Record<string, StarterKnowledgeSeed[]> = {
  pharmacy: [
    {
      question: "How do I order prescription medicines?",
      keywords: ["prescription", "rx", "medicine", "tablet", "மருந்து", "சீட்டு"],
      answer: "Send a clear photo or PDF of your doctor's prescription here. Our pharmacist will check availability and confirm pricing before packing.",
      locale: "EN",
    },
    {
      question: "Do you offer home delivery for medicines?",
      keywords: ["delivery", "home delivery", "door", "டெலிவரி"],
      answer: "Yes, we deliver locally based on your area and order availability. Share your prescription or items and your area so we can confirm delivery timing.",
      locale: "EN",
    },
  ],
  retail: [
    {
      question: "How do I see product prices and packs?",
      keywords: ["price", "rate", "cost", "pack", "விலை"],
      answer: "Reply 'catalogue' to browse all available products, sizes, and prices directly in WhatsApp.",
      locale: "EN",
    },
    {
      question: "Do you take bulk or festival gift orders?",
      keywords: ["bulk", "wholesale", "gift", "tin", "மொத்த"],
      answer: "Yes, we fulfill bulk and festival orders! Share the quantity and items needed, and our team will share bulk pricing.",
      locale: "EN",
    },
  ],
  consulting: [
    {
      question: "What documents should I send to start?",
      keywords: ["documents", "kyc", "pan", "gst", "itr", "pdf"],
      answer: "Please share your PDF or clear photo documents right in this chat after choosing Upload Documents, and our team will review them securely.",
      locale: "EN",
    },
  ],
  restaurant: [
    {
      question: "Do you have veg / custom food options?",
      keywords: ["veg", "menu", "fresh", "halal", "jain"],
      answer: "Reply 'catalogue' or share your dietary preference here and our kitchen desk will assist you right away.",
      locale: "EN",
    },
  ],
  service: [
    {
      question: "How can I book an appointment?",
      keywords: ["appointment", "slot", "visit", "book", "நேரம்"],
      answer: "Share your preferred date, time, and service name here. Our coordinator will confirm your slot.",
      locale: "EN",
    },
  ],
  wholesale: [
    {
      question: "What is the minimum order quantity (MOQ)?",
      keywords: ["moq", "minimum", "wholesale", "gst", "dealer"],
      answer: "Minimum order quantities vary by product line. Share the items and quantities you need along with your city/GST details for a custom quote.",
      locale: "EN",
    },
  ],
  other: [
    {
      question: "How can I reach your team?",
      keywords: ["help", "contact", "call", "support", "உதவி"],
      answer: "Reply right here with your question or document, and a team member will assist you personally.",
      locale: "EN",
    },
  ],
  ecommerce_d2c: [
    {
      question: "Where do you deliver and how long does shipping take?",
      keywords: ["shipping", "delivery", "dispatch", "international", "postal"],
      answer: "Share your delivery postal/ZIP code here and our store team will confirm estimated delivery time.",
      locale: "EN",
    },
  ],
  healthcare_clinic: [
    {
      question: "How do I book an appointment or share lab reports?",
      keywords: ["appointment", "lab", "report", "clinic", "slot"],
      answer: "Tap Book Visit Slot or upload your PDF report right here so our coordinator can schedule your visit.",
      locale: "EN",
    },
  ],
};

export function starterBlueprintsOf(businessTypeId: string | null | undefined): StarterFlowSeed[] {
  const key = businessTypeId && STARTER_BLUEPRINTS[businessTypeId] ? businessTypeId : "other";
  return STARTER_BLUEPRINTS[key];
}

export function starterKnowledgeOf(businessTypeId: string | null | undefined): StarterKnowledgeSeed[] {
  const key = businessTypeId && STARTER_KNOWLEDGE[businessTypeId] ? businessTypeId : "other";
  return STARTER_KNOWLEDGE[key];
}
