export const LEGAL_INFO = {
  brand: "Thabaal",
  legalName: process.env.NEXT_PUBLIC_LEGAL_NAME || "CUPNSAUCER LLP",
  address:
    process.env.NEXT_PUBLIC_LEGAL_ADDRESS ||
    "1/15A, Venkatachalapathy Nagar, Thuvariman, Nagamalai Pudhukottai, Madurai South, Madurai - 625019, Tamil Nadu, India",
  jurisdiction: process.env.NEXT_PUBLIC_LEGAL_JURISDICTION || "Madurai, Tamil Nadu, India",
  email: process.env.NEXT_PUBLIC_SALES_EMAIL || process.env.NEXT_PUBLIC_PRIVACY_EMAIL || "thabaal26@gmail.com",
  privacyEmail: process.env.NEXT_PUBLIC_PRIVACY_EMAIL || process.env.NEXT_PUBLIC_SALES_EMAIL || "privacy@thabaal.in",
  phoneDisplay: "+91 63791 40626",
  phoneHref: "tel:+916379140626",
  whatsappDigits: (process.env.NEXT_PUBLIC_SALES_WHATSAPP || "916379140626").replace(/\D/g, ""),
  grievanceOfficer:
    process.env.NEXT_PUBLIC_GRIEVANCE_OFFICER || "Madhumita Ganeshkumar, Designated Partner, CUPNSAUCER LLP",
} as const;

export const LEGAL_NAV_LINKS = [
  { href: "/terms", label: "Terms & Conditions", labelTa: "விதிமுறைகள்" },
  { href: "/privacy", label: "Privacy Policy", labelTa: "தனியுரிமைக் கொள்கை" },
  { href: "/refund", label: "Cancellation & Refund", labelTa: "ரத்து & பணம் திரும்ப" },
  { href: "/shipping", label: "Shipping & Delivery", labelTa: "சேவை வழங்கல்" },
  { href: "/contact", label: "Contact Us", labelTa: "தொடர்பு கொள்ள" },
] as const;
