import "server-only";
import * as Sentry from "@sentry/nextjs";
import { createGmbPostFixDraft, type GmbPostFixDraft, type GmbPostFixIssueId, type GmbPostFixLanguage, type GmbPostFixTopic } from "./post-fix";

const MODEL = "gemini-3.1-flash-lite";
const TIMEOUT_MS = 12000;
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
  | (BaseDraft & { source: "gemini"; model: typeof MODEL })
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
  const root = record(value);
  if (!Array.isArray(root?.candidates) || root.candidates.length !== 1) return null;
  const candidate = record(root.candidates[0]);
  const content = record(candidate?.content);
  if (candidate?.finishReason !== "STOP" || !Array.isArray(content?.parts)) return null;
  const raw = content.parts.map(record)
    .filter((part) => part?.thought !== true && typeof part?.text === "string")
    .map((part) => part?.text).join("");
  if (!raw || raw.length > 8192) return null;
  const result = record(JSON.parse(raw) as unknown);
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

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new Error("GBP rewrite response size invalid.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("GBP rewrite response too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

export async function generateGmbPostRewrite(value: unknown): Promise<GmbPostRewriteDraft> {
  const preferences = parseGmbPostRewritePreferences(value);
  const template = createGmbPostFixDraft(preferences.topic, preferences.language);
  if (process.env.GMB_ENABLED !== "true" || process.env.GEMINI_ENABLED !== "true") {
    return fallback(template, "disabled");
  }
  const key = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_MODEL?.trim() || MODEL;
  if (!key || model !== MODEL) return fallback(template, "not_configured");

  return Sentry.withScope(async (scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: instruction }] },
          contents: [{ role: "user", parts: [{ text: JSON.stringify({ ...preferences, template: template.draft }) }] }],
          generationConfig: {
            candidateCount: 1,
            temperature: 0.2,
            maxOutputTokens: 1200,
            thinkingConfig: { thinkingLevel: "MINIMAL" },
            responseMimeType: "application/json",
            responseJsonSchema: {
              type: "object",
              properties: { draft: { type: "string" } },
              required: ["draft"],
            },
          },
        }),
        signal,
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) return fallback(template, "rate_limit");
        Sentry.captureException(new Error("GBP rewrite provider request failed."));
        return fallback(template, "provider_error");
      }
      try {
        const draft = parseDraft(await boundedJson(response), template);
        if (!draft) throw new Error("Invalid GBP rewrite template.");
        return {
          language: template.language, topic: template.topic, draft, verification: template.verification,
          requiresReview: true, source: "gemini", model: MODEL,
        };
      } catch {
        if (signal.aborted) return fallback(template, "timeout");
        Sentry.captureException(new Error("GBP rewrite provider response invalid."));
        return fallback(template, "invalid_response");
      }
    } catch {
      if (signal.aborted) return fallback(template, "timeout");
      Sentry.captureException(new Error("GBP rewrite template generation failed."));
      return fallback(template, "provider_error");
    }
  });
}
