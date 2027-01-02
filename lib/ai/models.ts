export const GEMINI_MODEL = "gemini-3.1-flash-lite";
export const GROQ_MODEL = "openai/gpt-oss-20b";
export type AiProvider = "gemini" | "groq";
export function isAiProvider(value: unknown): value is AiProvider {
  return value === "gemini" || value === "groq";
}
export function isAiProviderModel(provider: AiProvider, model: unknown): model is string {
  return model === (provider === "gemini" ? GEMINI_MODEL : GROQ_MODEL);
}
