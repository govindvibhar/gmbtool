import "server-only";
import * as Sentry from "@sentry/nextjs";

const MODEL = "gemini-3.1-flash-lite";
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_REPLY_CHARS = 600;

const templates = {
  en: {
    appreciative: "Thank you for taking the time to leave your feedback. We appreciate your kind words and your support.",
    balanced: "Thank you for sharing your feedback. We value your perspective and appreciate the opportunity to understand how we can improve.",
    concerned: "Thank you for bringing your concerns to our attention. We are sorry your experience did not meet your expectations. If you would like to discuss this further, please contact our business directly so we can understand your concerns.",
  },
  hi: {
    appreciative: "अपनी प्रतिक्रिया साझा करने के लिए आपका धन्यवाद। हम आपके सकारात्मक शब्दों और समर्थन की सराहना करते हैं।",
    balanced: "अपनी प्रतिक्रिया देने के लिए धन्यवाद। हम आपके सुझावों को महत्व देते हैं और समझना चाहते हैं कि हम कहाँ बेहतर कर सकते हैं।",
    concerned: "अपनी चिंता हमारे ध्यान में लाने के लिए धन्यवाद। हमें खेद है कि आपका अनुभव आपकी अपेक्षाओं के अनुरूप नहीं रहा। यदि आप इस बारे में बात करना चाहें, तो कृपया हमारे व्यवसाय से सीधे संपर्क करें ताकि हम आपकी चिंता समझ सकें।",
  },
} as const;

export type GmbReplyLanguage = keyof typeof templates;
export type GmbReplyTone = keyof typeof templates.en;
export type GmbReplyFallback = "disabled" | "not_configured" | "rate_limit" | "timeout" | "provider_error" | "invalid_response";

type ReplyDraft = {
  tone: GmbReplyTone;
  language: GmbReplyLanguage;
  draft: string;
  requiresReview: true;
};

export type GmbReviewReplyDraft =
  | (ReplyDraft & { source: "gemini"; model: typeof MODEL })
  | (ReplyDraft & { source: "template"; reason: GmbReplyFallback });

export function isGmbReplyLanguage(value: unknown): value is GmbReplyLanguage {
  return typeof value === "string" && Object.hasOwn(templates, value);
}

export function isGmbReplyTone(value: unknown): value is GmbReplyTone {
  return typeof value === "string" && Object.hasOwn(templates.en, value);
}

function fallback(tone: GmbReplyTone, language: GmbReplyLanguage, reason: GmbReplyFallback): GmbReviewReplyDraft {
  return { tone, language, draft: templates[language][tone], source: "template", reason, requiresReview: true };
}

const instruction = [
  "Write one short, courteous public response draft to customer feedback.",
  "The input contains only a user-selected tone, output language and generic example, not actual review content.",
  "Use the requested tone and language: en is English, hi is Hindi in Devanagari.",
  "Do not infer or invent customer names, business details, experiences, facts, corrective actions or outcomes.",
  "Be empathetic, professional and non-defensive. For a concerned tone, acknowledge concerns and optionally invite private contact through the business's usual channels.",
  "Never request personal information in public, include contact details, offer incentives for reviews, request a rating change, promise compensation or guarantee outcomes.",
  "Do not mention AI, templates, stars, ratings, ranking, discounts or promotional claims.",
  "Return only the draft as plain text in the specified JSON object, at most 600 characters, without URLs, HTML, Markdown, placeholders, phone numbers or email addresses.",
].join(" ");

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new Error("GBP reply draft response too large.");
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
        throw new Error("GBP reply draft response too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

function parseDraft(value: unknown, language: GmbReplyLanguage): string | null {
  const root = record(value);
  if (!Array.isArray(root?.candidates) || root.candidates.length !== 1) return null;
  const candidate = record(root.candidates[0]);
  const content = record(candidate?.content);
  if (candidate?.finishReason !== "STOP" || !Array.isArray(content?.parts)) return null;
  const text = content.parts.map(record)
    .filter((part) => part?.thought !== true && typeof part?.text === "string")
    .map((part) => part?.text).join("");
  if (!text || text.length > 4096) return null;
  const result = record(JSON.parse(text) as unknown);
  if (!result || Object.keys(result).length !== 1 || typeof result.draft !== "string") return null;

  const draft = result.draft.trim();
  if (!draft || draft.length > MAX_REPLY_CHARS ||
      /[<>\[\]{}@`*#\x00-\x1f\x7f]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)|[0-9०-९]/i.test(draft) ||
      /\b(?:discount|coupon|refund|compensation|guarantee|incentive|five stars|change your rating|delete your review)\b/i.test(draft) ||
      /(?:छूट|रिफंड|गारंटी|मुआवज़ा|रेटिंग बदल)/u.test(draft)) return null;
  if (language === "hi" && !/[\u0900-\u097f]/u.test(draft)) return null;
  if (language === "en" && !/[A-Za-z]/.test(draft)) return null;

  return draft;
}

export async function generateGmbReviewReply(
  tone: GmbReplyTone,
  language: GmbReplyLanguage,
): Promise<GmbReviewReplyDraft> {
  if (!isGmbReplyTone(tone) || !isGmbReplyLanguage(language)) throw new Error("Unsupported review reply preferences.");
  if (process.env.GMB_ENABLED !== "true" || process.env.GEMINI_ENABLED !== "true") return fallback(tone, language, "disabled");

  const key = process.env.GEMINI_API_KEY?.trim();
  const model = process.env.GEMINI_MODEL?.trim() || MODEL;
  if (!key || model !== MODEL) return fallback(tone, language, "not_configured");

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: instruction }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify({ tone, language, example: templates[language][tone] }) }] }],
        generationConfig: {
          candidateCount: 1,
          temperature: 0.3,
          maxOutputTokens: 900,
          thinkingConfig: { thinkingLevel: "MINIMAL" },
          responseMimeType: "application/json",
          responseJsonSchema: {
            type: "object",
            properties: { draft: { type: "string" } },
            required: ["draft"],
          },
        },
      }),
      signal: timeout,
      redirect: "error",
      cache: "no-store",
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return fallback(tone, language, "rate_limit");
      Sentry.captureException(new Error("GBP reply draft provider request failed."));
      return fallback(tone, language, "provider_error");
    }

    try {
      const draft = parseDraft(await boundedJson(response), language);
      if (!draft) throw new Error("Invalid GBP review reply draft.");
      return { tone, language, draft, source: "gemini", model: MODEL, requiresReview: true };
    } catch {
      if (timeout.aborted) return fallback(tone, language, "timeout");
      Sentry.captureException(new Error("GBP reply draft response invalid."));
      return fallback(tone, language, "invalid_response");
    }
  } catch {
    if (timeout.aborted) return fallback(tone, language, "timeout");
    Sentry.captureException(new Error("GBP reply draft generation failed."));
    return fallback(tone, language, "provider_error");
  }
}
