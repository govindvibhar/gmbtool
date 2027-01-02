import { GEMINI_MODEL, GROQ_MODEL, type AiProvider } from "./models";

export type AiFallbackReason = "disabled" | "not_configured" | "rate_limit" | "timeout" | "provider_error" | "invalid_response";
type AiSettings = {
  GEMINI_ENABLED?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GROQ_ENABLED?: string;
  GROQ_API_KEY?: string;
  GROQ_MODEL?: string;
};
export type StructuredResult<T> =
  | { status: "completed"; source: AiProvider; model: string; value: T }
  | { status: "unavailable"; reason: AiFallbackReason };

type StructuredOptions<T> = {
  entitled: boolean;
  instruction: string;
  input: unknown;
  schema: Record<string, unknown>;
  maxTokens: number;
  maxBytes: number;
  validate(value: unknown): T | null;
  onFailure?(source: AiProvider, reason: AiFallbackReason): void;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

async function boundedJson(response: Response, maximum: number): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > maximum || !response.body) {
    await response.body?.cancel();
    throw new Error("Provider response size invalid.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        throw new Error("Provider response too large.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

function providerValue(source: AiProvider, value: unknown): unknown {
  const root = record(value);
  let text: string | null = null;
  if (source === "gemini") {
    if (!Array.isArray(root?.candidates) || root.candidates.length !== 1) return null;
    const candidate = record(root.candidates[0]);
    const content = record(candidate?.content);
    if (candidate?.finishReason !== "STOP" || !Array.isArray(content?.parts)) return null;
    text = content.parts.map(record).filter(part => part?.thought !== true && typeof part?.text === "string")
      .map(part => part?.text).join("");
  } else {
    if (!Array.isArray(root?.choices) || root.choices.length !== 1) return null;
    const choice = record(root.choices[0]);
    const message = record(choice?.message);
    if (choice?.finish_reason !== "stop" || typeof message?.content !== "string" || message.tool_calls || message.refusal) return null;
    text = message.content;
  }
  return text ? JSON.parse(text) as unknown : null;
}

export function hasConfiguredAiProvider(settings: AiSettings): boolean {
  return (settings.GEMINI_ENABLED === "true" && Boolean(settings.GEMINI_API_KEY?.trim()) &&
    (settings.GEMINI_MODEL?.trim() || GEMINI_MODEL) === GEMINI_MODEL) ||
    (settings.GROQ_ENABLED === "true" && Boolean(settings.GROQ_API_KEY?.trim()) &&
    (settings.GROQ_MODEL?.trim() || GROQ_MODEL) === GROQ_MODEL);
}

export async function generateWithFallback<T>(options: StructuredOptions<T>, settings: AiSettings, fetcher: typeof fetch = fetch): Promise<StructuredResult<T>> {
  if (!options.entitled) return { status: "unavailable", reason: "disabled" };
  const providers = [
    { source: "gemini" as const, enabled: settings.GEMINI_ENABLED === "true", key: settings.GEMINI_API_KEY?.trim(), model: settings.GEMINI_MODEL?.trim() || GEMINI_MODEL, allowedModel: GEMINI_MODEL },
    { source: "groq" as const, enabled: settings.GROQ_ENABLED === "true", key: settings.GROQ_API_KEY?.trim(), model: settings.GROQ_MODEL?.trim() || GROQ_MODEL, allowedModel: GROQ_MODEL },
  ];
  let reason: AiFallbackReason = providers.some(item => item.enabled) ? "not_configured" : "disabled";
  for (const provider of providers) {
    if (!provider.enabled || !provider.key || provider.model !== provider.allowedModel) continue;
    const timeout = AbortSignal.timeout(9000);
    try {
      const response = provider.source === "gemini"
        ? await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${provider.model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": provider.key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: options.instruction }] },
            contents: [{ role: "user", parts: [{ text: JSON.stringify(options.input) }] }],
            generationConfig: {
              candidateCount: 1,
              temperature: 0.2,
              maxOutputTokens: options.maxTokens,
              thinkingConfig: { thinkingLevel: "MINIMAL" },
              responseMimeType: "application/json",
              responseJsonSchema: options.schema,
            },
          }),
          signal: timeout, cache: "no-store", redirect: "error",
        })
        : await fetcher("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.key}` },
          body: JSON.stringify({
            model: provider.model,
            messages: [
              { role: "system", content: options.instruction + "\nReturn only a JSON object matching this schema: " + JSON.stringify(options.schema) },
              { role: "user", content: JSON.stringify(options.input) },
            ],
            temperature: 0.2,
            n: 1,
            max_completion_tokens: options.maxTokens,
            reasoning_effort: "low",
            response_format: { type: "json_object" },
          }),
          signal: timeout, cache: "no-store", redirect: "error",
        });
      if (!response.ok) {
        await response.body?.cancel();
        reason = response.status === 429 ? "rate_limit" : "provider_error";
      } else {
        try {
          const value = options.validate(providerValue(provider.source, await boundedJson(response, options.maxBytes)));
          if (value !== null) return { status: "completed", source: provider.source, model: provider.model, value };
          reason = "invalid_response";
        } catch {
          reason = timeout.aborted ? "timeout" : "invalid_response";
        }
      }
    } catch {
      reason = timeout.aborted ? "timeout" : "provider_error";
    }
    options.onFailure?.(provider.source, reason);
  }
  return { status: "unavailable", reason };
}
