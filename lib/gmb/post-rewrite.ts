import "server-only";
import { generateStructured } from "../ai/structured";
import type { AiProvider } from "../ai/models";
import { createGmbPostFixDraft, type GmbPostFixDraft, type GmbPostFixIssueId, type GmbPostFixLanguage, type GmbPostFixTopic } from "./post-fix";

const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_DRAFT_CHARS = 1500;
const allowedIssues = [
  "missing_text", "unverified_contact", "links", "claims", "repetition", "editor_length",
  "formatting", "media", "event_details", "offer_details", "full_policy_review",
] as const satisfies readonly GmbPostFixIssueId[];

type RewriteIssue = typeof allowedIssues[number];
export type GmbPostRewriteFallback = "disabled" | "not_configured" | "rate_limit" | "timeout" | "provider_error" | "invalid_response";

export interface GmbPostRewritePreferences {
  topic: GmbPostFixTopic;
  language: GmbPostFixLanguage;
  issues: RewriteIssue[];
}

type BaseDraft = Omit<GmbPostFixDraft, "source">;

export type GmbPostRewriteDraft =
  | (BaseDraft & { source: AiProvider; model: string })
  | (GmbPostFixDraft & { reason: GmbPostRewriteFallback });

const instruction = [
  "You are a business post template writing assistant. Return a generic editable replacement post template, not a completed business post.",
  "The request contains public policy checklist categories chosen by the user, a supported post type, a language, and a generic template. You do not receive any actual business facts or Google API content.",
  "Improve the neutral phrasing around the placeholders. Preserve every bracketed placeholder exactly once, with its original spelling and meaning. Do not add, remove or rename placeholders.",
  "Use English for en, Hindi in Devanagari for hi. Keep the template concise and aligned with the requested post type.",
  "Do not invent business names, locations, products, services, prices, discounts, dates, contact details, links, credentials, outcomes or claims.",
  "Avoid claims of superiority, guarantees, regulated products, incentives, keyword stuffing, misleading or offensive language. Do not promise that Google will accept the draft.",
  "Return only a JSON object with one plain-text draft field. No Markdown, HTML, contact details, URLs, numbers or additional fields. Maximum 1500 characters.",
].join(" ");

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function isIssue(value: unknown): value is RewriteIssue {
  return typeof value === "string" && (allowedIssues as readonly string[]).includes(value);
}

export function parseGmbPostRewritePreferences(value: unknown): GmbPostRewritePreferences {
  const input = record(value);
  if (!input || !Object.keys(input).every((key) => ["topic", "language", "issues"].includes(key)) ||
      (input.topic !== "STANDARD" && input.topic !== "EVENT" && input.topic !== "OFFER") ||
      (input.language !== "en" && input.language !== "hi") ||
      !Array.isArray(input.issues) || input.issues.length > allowedIssues.length ||
      !input.issues.every(isIssue)) throw new Error("Invalid post rewrite preferences.");
  return { topic: input.topic, language: input.language, issues: [...new Set(input.issues)].sort() };
}

function fallback(template: GmbPostFixDraft, reason: GmbPostRewriteFallback): GmbPostRewriteDraft {
  return { ...template, reason };
}

function placeholders(text: string): string[] {
  return (text.match(/\[[^\[\]\r\n]+\]/g) ?? []).sort();
}

function parseDraft(value: unknown, template: GmbPostFixDraft): string | null {
  const result = record(value);
  if (!result || Object.keys(result).length !== 1 || typeof result.draft !== "string") return null;

  const draft = result.draft.trim();
  if (!draft || draft.length > MAX_DRAFT_CHARS ||
      /[<>@{}_`*#\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)|\p{N}/iu.test(draft)) return null;
  if (JSON.stringify(placeholders(draft)) !== JSON.stringify(placeholders(template.draft))) return null;
  const outside = draft.replace(/\[[^\[\]\r\n]+\]/g, "");
  if (/[\[\]]/.test(outside) || !outside.trim() ||
      /\b(?:guarantee[ds]?|best|number one|top[- ]rated|certified|award[- ]winning|cheapest|free|miracle|cure|risk[- ]free|discount|refund|limited[- ]time)\b/i.test(outside) ||
      /(?:गारंटी|सबसे अच्छा|चमत्कारी इलाज|मुफ्त|छूट|रिफंड)/u.test(outside)) return null;
  if (template.language === "hi" && !/[\u0900-\u097f]/u.test(outside)) return null;
  if (template.language === "en" && (!/[A-Za-z]/.test(outside) || /[\u0900-\u097f]/u.test(outside))) return null;
  return draft;
}

export async function generateGmbPostRewrite(value: unknown, entitled = false): Promise<GmbPostRewriteDraft> {
  const preferences = parseGmbPostRewritePreferences(value);
  const template = createGmbPostFixDraft(preferences.topic, preferences.language);
  if (!entitled || process.env.GMB_ENABLED !== "true") return fallback(template, "disabled");
  const result = await generateStructured({
    entitled, instruction, input: { ...preferences, template: template.draft }, schema: { type: "object", properties: { draft: { type: "string" } }, required: ["draft"] }, maxTokens: 1200, maxBytes: MAX_RESPONSE_BYTES,
    validate: value => parseDraft(value, template),
  });
  if (result.status === "completed") return { language: template.language, topic: template.topic, draft: result.value, verification: template.verification, requiresReview: true, source: result.source, model: result.model };
  return fallback(template, result.reason);
}
