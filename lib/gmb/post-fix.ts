import type { GmbPostSummary } from "./post-list";

export const GMB_POST_POLICY_URL = "https://support.google.com/business/answer/7213077";
export const GMB_POST_HELP_URL = "https://support.google.com/business/answer/7342169";

export type GmbPostFixLanguage = "en" | "hi";
export type GmbPostFixTopic = "STANDARD" | "EVENT" | "OFFER";
export type GmbPostFixIssueId = "missing_text" | "unverified_contact" | "links" | "claims" | "repetition" | "editor_length" | "formatting" | "media" | "event_details" | "offer_details" | "unsupported_topic" | "full_policy_review";

export interface GmbPostFixIssue {
  id: GmbPostFixIssueId;
  severity: "high" | "review";
  label: string;
  guidance: string;
}

export interface GmbPostFixDraft {
  language: GmbPostFixLanguage;
  topic: GmbPostFixTopic;
  draft: string;
  verification: string[];
  requiresReview: true;
  source: "local_template";
}

export interface GmbPostFixAssessment {
  issues: GmbPostFixIssue[];
  actualRejectionReason: null;
  requiresReview: true;
}

const contactEmail = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63}){1,5}/i;
const socialHandle = /(?:^|\s)@[\p{L}\p{N}_.]{2,30}(?=$|[\s.,!?:;)])/u;
const possiblePhone = /(?:^|[^\d])(?:\+?\d[\s().-]*){10,15}(?=$|[^\d])/;
const link = /(?:https?:\/\/|www\.|(?:bit\.ly|tinyurl\.com|t\.co)\/)/i;
const possibleClaim = /\b(?:guaranteed|100\s*%\s*(?:guaranteed|cure|results)|number\s*(?:one|1)|no\.?\s*1|best\s+in|miracle\s+cure|instant\s+cure|risk[- ]free)\b|(?:गारंटी|चमत्कारी इलाज|सबसे अच्छा|नंबर\s*1)/iu;

const issues: Record<GmbPostFixIssueId, GmbPostFixIssue> = {
  missing_text: { id: "missing_text", severity: "review", label: "Post text unavailable", guidance: "Inspect the complete post in Google. The rejection may involve an image, video, link or other details." },
  unverified_contact: { id: "unverified_contact", severity: "high", label: "Contact information to verify", guidance: "Check whether the apparent phone number, email or social handle is verified and belongs to this business. Remove unverified details or use the verified Call now button for phone contact." },
  links: { id: "links", severity: "review", label: "Review destination links", guidance: "Verify every link leads to a trustworthy, relevant destination controlled or authorized by the business. Prefer the appropriate action button when useful." },
  claims: { id: "claims", severity: "review", label: "Promotional or absolute claims", guidance: "Check whether apparent superlatives, guarantees or health-related claims are accurate, substantiated and allowed. Replace misleading or unverifiable wording with factual information." },
  repetition: { id: "repetition", severity: "review", label: "Repeated promotional wording", guidance: "Review repeated words or lines for keyword stuffing or spam-like wording. Use concise, relevant information for customers." },
  editor_length: { id: "editor_length", severity: "review", label: "Longer than the RankPulse editor limit", guidance: "Shorten the draft to 1,500 characters for RankPulse. This check is an editor limit, not proof of a Google policy violation." },
  formatting: { id: "formatting", severity: "review", label: "Formatting to review", guidance: "Use readable plain text, without HTML-like markup or hidden control characters. Do not change legitimate words or facts unnecessarily." },
  media: { id: "media", severity: "review", label: "Images or videos require manual review", guidance: "Open Google and inspect the original media against the photo, video and post policies. RankPulse has not analyzed the media." },
  event_details: { id: "event_details", severity: "review", label: "Verify event details", guidance: "Confirm the actual event title, dates, times and location. The listing response used here does not include the full event details." },
  offer_details: { id: "offer_details", severity: "review", label: "Verify offer eligibility and conditions", guidance: "Check the terms, validity dates, redemption links and business category. Hotel profiles cannot create offer posts or promote deals in posts. Other category-specific restrictions may apply." },
  unsupported_topic: { id: "unsupported_topic", severity: "review", label: "Post type requires manual review", guidance: "Inspect this post in Google before choosing a supported replacement type. Do not recreate an alert using an unrelated post type." },
  full_policy_review: { id: "full_policy_review", severity: "review", label: "Full policy review still required", guidance: "Check relevance to this location, accuracy, inappropriate or restricted content, privacy, media and destination links. These limited text checks cannot establish why Google rejected the post or guarantee approval." },
};

const templates: Record<GmbPostFixLanguage, Record<GmbPostFixTopic, string>> = {
  en: {
    STANDARD: "We would like to share an update about [Verified business update]. [Relevant factual details for customers]. Visit our Business Profile for more information.",
    EVENT: "Join us for [Verified event name]. [What attendees can expect]. Please review the event details and confirmed dates before planning your visit.",
    OFFER: "[Verified offer description]. [Who is eligible and what is included]. Available during [Verified validity period]. [Important conditions and redemption details].",
  },
  hi: {
    STANDARD: "हम [व्यवसाय का सत्यापित अपडेट] साझा करना चाहते हैं। [ग्राहकों के लिए प्रासंगिक और सही जानकारी]। अधिक जानकारी के लिए हमारी बिज़नेस प्रोफ़ाइल देखें।",
    EVENT: "[सत्यापित कार्यक्रम का नाम] में आपका स्वागत है। [कार्यक्रम की सही जानकारी]। आने से पहले कार्यक्रम की पुष्टि की हुई तारीख और विवरण देखें।",
    OFFER: "[सत्यापित ऑफर का विवरण]। [पात्रता और ऑफर में शामिल सेवाओं की जानकारी]। उपलब्धता अवधि: [सत्यापित अवधि]। [ज़रूरी शर्तें और ऑफर प्राप्त करने का तरीका]।",
  },
};

function checkRepeatedWording(summary: string): boolean {
  const lines = summary.split(/\r?\n/).map((line) => line.trim().toLocaleLowerCase()).filter((line) => line.length >= 12);
  const counts = new Map<string, number>();
  for (const line of lines) {
    const count = (counts.get(line) ?? 0) + 1;
    if (count >= 3) return true;
    counts.set(line, count);
  }
  const words = summary.toLocaleLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu) ?? [];
  let consecutive = 1;
  for (let index = 1; index < words.length; index++) {
    consecutive = words[index] === words[index - 1] ? consecutive + 1 : 1;
    if (consecutive >= 4) return true;
  }
  return false;
}

function hasPhone(summary: string): boolean {
  const normalized = summary.replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966));
  return possiblePhone.test(normalized);
}

export function assessRejectedGmbPost(post: GmbPostSummary): GmbPostFixAssessment {
  if (post.state !== "REJECTED") throw new Error("Only Google-rejected posts can be assessed with this helper.");
  const summary = post.summary ?? "";
  if (typeof summary !== "string" || summary.length > 16384) throw new Error("Invalid post text.");
  const ids = new Set<GmbPostFixIssueId>();
  if (!summary.trim()) ids.add("missing_text");
  if (contactEmail.test(summary) || socialHandle.test(summary) || hasPhone(summary)) ids.add("unverified_contact");
  if (link.test(summary)) ids.add("links");
  if (possibleClaim.test(summary)) ids.add("claims");
  if (checkRepeatedWording(summary)) ids.add("repetition");
  if (summary.length > 1500) ids.add("editor_length");
  if (/<\/?[a-z][^>]*>|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/i.test(summary)) ids.add("formatting");
  if (post.hasMedia) ids.add("media");
  if (post.topic === "EVENT") ids.add("event_details");
  if (post.topic === "OFFER") ids.add("offer_details");
  if (post.topic === null || post.topic === "ALERT") ids.add("unsupported_topic");
  ids.add("full_policy_review");
  return { issues: Array.from(ids, (id) => ({ ...issues[id] })), actualRejectionReason: null, requiresReview: true };
}

export function createGmbPostFixDraft(topic: GmbPostFixTopic, language: GmbPostFixLanguage): GmbPostFixDraft {
  if (!Object.hasOwn(templates, language) || !Object.hasOwn(templates[language], topic)) {
    throw new Error("Unsupported post draft preferences.");
  }
  const verification = language === "hi" ? [
    "सभी ब्रैकेट वाले स्थानों में सत्यापित जानकारी भरें। दावे या जानकारी अनुमान से न जोड़ें।",
    "मूल पोस्ट की तस्वीरें, लिंक, प्रतिबंधित सामग्री और Google की वर्तमान नीतियाँ जाँचें।",
    "पोस्ट अपने व्यवसाय और उसकी वास्तविक लोकेशन से संबंधित होनी चाहिए।",
    ...(topic === "OFFER" ? ["ऑफर की पात्रता, तारीखें, शर्तें और बिज़नेस श्रेणी की अनुमति जाँचें। होटल के लिए ऑफर पोस्ट न बनाएँ।"] : []),
    ...(topic === "EVENT" ? ["कार्यक्रम का नाम, तारीख, समय और स्थान सत्यापित करें।"] : []),
  ] : [
    "Replace each bracketed placeholder with verified information. Do not invent facts or claims.",
    "Check original media, links, restricted content and current Google policies.",
    "Confirm the post is relevant to the actual business location.",
    ...(topic === "OFFER" ? ["Confirm offer eligibility, dates, conditions and category restrictions. Do not create an offer post for a hotel."] : []),
    ...(topic === "EVENT" ? ["Verify the event name, dates, times and location."] : []),
  ];
  return { language, topic, draft: templates[language][topic], verification, requiresReview: true, source: "local_template" };
}

export function hasUnfilledPostPlaceholders(draft: string): boolean {
  return /[\[\]]/.test(draft);
}
