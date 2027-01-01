import "server-only";
import * as Sentry from "@sentry/nextjs";

const MODEL = "gemini-3.1-flash-lite";
const TIMEOUT = 12000;
const MAX_RESPONSE_BYTES = 32 * 1024;

const templates = {
  primary_category: {
    instructions: "Choose the most specific available Google category that represents the main business. Add secondary categories only for genuine, distinct business activities.",
    draft: "Primary category: [Verified Google category]\nAdditional categories (optional): [Verified relevant Google categories]",
    verification: "Confirm each category exists in the Google category selector and accurately describes the business. Do not use categories as keyword lists.",
  },
  description: {
    instructions: "Write a factual description of what the business offers, whom it serves and any genuine distinguishing detail. Replace the placeholders and omit unsupported information.",
    draft: "[Business name] provides [Products or services] for [Customers served]. We serve [Actual service area]. [Verified distinguishing detail].",
    verification: "Check all statements with the business owner. Keep the completed description within 750 characters, without links, HTML, promotions or misleading claims.",
  },
  regular_hours: {
    instructions: "Confirm the actual customer-facing schedule. Use appointment-only or seasonal guidance where applicable rather than guessing opening times.",
    draft: "Monday: [Actual hours or closed]\nTuesday: [Actual hours or closed]\nWednesday: [Actual hours or closed]\nThursday: [Actual hours or closed]\nFriday: [Actual hours or closed]\nSaturday: [Actual hours or closed]\nSunday: [Actual hours or closed]",
    verification: "Confirm each day, local time, split shifts and applicable appointment-only hours with the business owner before updating Google.",
  },
  special_hours: {
    instructions: "List only dates when the actual opening schedule differs from regular hours. Confirm holiday and event hours before adding them.",
    draft: "Date: [Verified calendar date]\nSpecial hours: [Actual hours or closed]",
    verification: "Check the calendar date and that the business really operates at those hours. Do not assume that all holidays are closed.",
  },
} as const;

export type GmbFixField = keyof typeof templates;
export type GmbFixFallback = "disabled" | "not_configured" | "rate_limit" | "timeout" | "provider_error" | "invalid_response";
type Draft = { instructions: string; draft: string; verification: string };
type BaseResult = Draft & { field: GmbFixField; requiresReview: true };
export type GmbFixDraft =
  | (BaseResult & { source: "gemini"; model: typeof MODEL })
  | (BaseResult & { source: "template"; reason: GmbFixFallback });

export function isGmbFixField(value: unknown): value is GmbFixField {
  return typeof value === "string" && Object.hasOwn(templates, value);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function fallback(field: GmbFixField, reason: GmbFixFallback): GmbFixDraft {
  return { ...templates[field], field, source: "template", reason, requiresReview: true };
}

const instruction = [
  "You are a Google Business Profile improvement assistant. Return a generic editable draft only for the requested field.",
  "You receive only a fixed field name and a generic template. You do not receive any business data or Google API content.",
  "Do not invent business names, categories, hours, services, cities, claims, qualifications, prices, rankings or reviews.",
  "Keep all unknown values as the exact square-bracket placeholders in the template. For category and hours fields, copy the template draft exactly.",
  "For description only, you may improve the neutral wording around the supplied placeholders. Never insert specific business facts or add placeholders.",
  "Descriptions must be at most 750 characters, with no URLs, HTML, promotions or keyword stuffing.",
  "Provide brief instructions and verification steps. Require the owner to check every value and replace placeholders before manually editing their profile.",
  "Do not promise rankings, automatic changes or guaranteed approval. Output plain text only, no links, markdown, code or scripts.",
].join(" ");

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new Error("GBP draft response size invalid.");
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
        throw new Error("GBP draft response too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

function clean(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > max ||
      /[<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)/i.test(text)) return null;
  return text;
}

function parseDraft(value: unknown, field: GmbFixField): Draft | null {
  const root = record(value);
  if (!Array.isArray(root?.candidates) || root.candidates.length !== 1) return null;
  const candidate = record(root.candidates[0]);
  const content = record(candidate?.content);
  if (candidate?.finishReason !== "STOP" || !Array.isArray(content?.parts)) return null;
  const text = content.parts.map(record)
    .filter((part) => part?.thought !== true && typeof part?.text === "string")
    .map((part) => part?.text).join("");
  if (!text || text.length > 8192) return null;
  const draft = record(JSON.parse(text) as unknown);
  if (!draft || Object.keys(draft).length !== 3) return null;
  const instructions = clean(draft.instructions, 800);
  const verification = clean(draft.verification, 500);
  const proposed = clean(draft.draft, 750);
  if (!instructions || !verification || !proposed) return null;

  const template = templates[field].draft;
  if (field !== "description" && proposed !== template) return null;
  if (field === "description") {
    const placeholders = (input: string) => (input.match(/\[[^\[\]\r\n]+\]/g) ?? []).sort().join("\n");
    if (placeholders(proposed) !== placeholders(template) ||
        /[\[\]]/.test(proposed.replace(/\[[^\[\]\r\n]+\]/g, "")) ||
        /\d|\b(?:best|guaranteed|number one|certified|award-winning|discount|free|cheapest|top-rated)\b/i.test(proposed)) return null;
  }
  return { instructions, draft: proposed, verification };
}

export async function generateGmbFixDraft(field: GmbFixField): Promise<GmbFixDraft> {
  if (!isGmbFixField(field)) throw new Error("Unsupported GBP draft field.");
  if (process.env.GMB_ENABLED !== "true" || process.env.GEMINI_ENABLED !== "true") return fallback(field, "disabled");

  const key = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_MODEL?.trim() || MODEL;
  if (!key || model !== MODEL) return fallback(field, "not_configured");

  const timeout = AbortSignal.timeout(TIMEOUT);
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: instruction }] },
          contents: [{ role: "user", parts: [{ text: JSON.stringify({ field, template: templates[field] }) }] }],
          generationConfig: {
            candidateCount: 1,
            temperature: 0.2,
            maxOutputTokens: 1500,
            thinkingConfig: { thinkingLevel: "MINIMAL" },
            responseMimeType: "application/json",
            responseJsonSchema: {
              type: "object",
              properties: {
                instructions: { type: "string" },
                draft: { type: "string" },
                verification: { type: "string" },
              },
              required: ["instructions", "draft", "verification"],
            },
          },
        }),
        signal: timeout,
        redirect: "error",
        cache: "no-store",
      },
    );

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return fallback(field, "rate_limit");
      Sentry.captureException(new Error("GBP draft provider request failed."));
      return fallback(field, "provider_error");
    }

    try {
      const draft = parseDraft(await boundedJson(response), field);
      if (!draft) throw new Error("Invalid GBP draft.");
      return { ...draft, field, source: "gemini", model: MODEL, requiresReview: true };
    } catch {
      if (timeout.aborted) return fallback(field, "timeout");
      Sentry.captureException(new Error("GBP draft provider response invalid."));
      return fallback(field, "invalid_response");
    }
  } catch {
    if (timeout.aborted) return fallback(field, "timeout");
    Sentry.captureException(new Error("GBP draft generation failed."));
    return fallback(field, "provider_error");
  }
}
