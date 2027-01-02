import "server-only";
import * as Sentry from "@sentry/nextjs";
import { generateWithFallback, hasConfiguredAiProvider } from "./provider-policy";

function settings() {
  return {
    GEMINI_ENABLED: process.env.GEMINI_ENABLED,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GROQ_ENABLED: process.env.GROQ_ENABLED,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GROQ_MODEL: process.env.GROQ_MODEL,
  };
}

export function aiProviderConfigured() {
  return hasConfiguredAiProvider(settings());
}

export function generateStructured<T>(options: Parameters<typeof generateWithFallback<T>>[0]) {
  return generateWithFallback({
    ...options,
    onFailure(source, reason) {
      if (reason !== "rate_limit") Sentry.captureException(new Error(`AI provider ${source}: ${reason}`));
    },
  }, settings());
}
