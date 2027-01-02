import assert from "node:assert/strict";
import test from "node:test";
import { generateWithFallback, hasConfiguredAiProvider } from "../lib/ai/provider-policy";
import { GEMINI_MODEL, GROQ_MODEL } from "../lib/ai/models";

const settings = { GEMINI_ENABLED: "true", GEMINI_API_KEY: "synthetic-a", GROQ_ENABLED: "true", GROQ_API_KEY: "synthetic-b" };
const options = {
  entitled: true,
  instruction: "A synthetic diagnostic.",
  input: { type: "missing_title" },
  schema: { type: "object", properties: { draft: { type: "string" } }, required: ["draft"] },
  maxTokens: 300,
  maxBytes: 1024,
  validate(value: unknown): string | null {
    if (value && typeof value === "object" && "draft" in value && typeof value.draft === "string") return value.draft;
    return null;
  },
};

function gemini(data: unknown) {
  return new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(data) }] } }] }));
}
function groq(data: unknown) {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }] }));
}

test("no subscription denies both providers, even if configured", async () => {
  const result = await generateWithFallback({ ...options, entitled: false }, settings, async () => {
    assert.fail("paid provider should not be called");
  });
  assert.deepEqual(result, { status: "unavailable", reason: "disabled" });
});
test("Gemini wins and Groq is not called", async () => {
  const urls: string[] = [];
  const result = await generateWithFallback(options, settings, async (url) => {
    urls.push(String(url));
    return gemini({ draft: "validated" });
  });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /generativelanguage/);
  assert.deepEqual(result, { status: "completed", source: "gemini", model: GEMINI_MODEL, value: "validated" });
});
test("Groq follows primary failure and uses the same validator", async () => {
  const urls: string[] = [];
  const result = await generateWithFallback(options, settings, async (url, request) => {
    urls.push(String(url));
    if (urls.length === 1) return new Response("", { status: 429 });
    const payload = JSON.parse(String(request?.body));
    assert.equal(payload.model, GROQ_MODEL);
    assert.equal(payload.response_format.type, "json_object");
    assert.match(payload.messages[0].content, /JSON object/);
    return groq({ draft: "backup" });
  });
  assert.equal(urls.length, 2);
  assert.match(urls[1], /^https:\/\/api\.groq\.com/);
  assert.deepEqual(result, { status: "completed", source: "groq", model: GROQ_MODEL, value: "backup" });
});
test("invalid primary and backup data return template fallback, not invented content", async () => {
  let count = 0;
  const result = await generateWithFallback(options, settings, async () => ++count === 1 ? gemini({ other: "x" }) : groq({ draft: 1 }));
  assert.equal(count, 2);
  assert.deepEqual(result, { status: "unavailable", reason: "invalid_response" });
});
test("disabled and unknown model settings cannot invoke a provider", async () => {
  const disabled = { ...settings, GEMINI_ENABLED: "false", GROQ_MODEL: "unapproved/model" };
  assert.equal(hasConfiguredAiProvider(disabled), false);
  assert.deepEqual(await generateWithFallback(options, disabled, async () => assert.fail("unexpected call")), { status: "unavailable", reason: "not_configured" });
});
