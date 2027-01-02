import "server-only";
import * as Sentry from "@sentry/nextjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY = /^rpmsg_[A-Za-z0-9_-]{43}$/;
const CHANNELS = ["whatsapp", "sms", "rcs"] as const;

export type MessagingChannel = (typeof CHANNELS)[number];

export interface MessagingDraftInput {
  customerId: string;
  templateId: string;
  channel: MessagingChannel;
  idempotencyKey: string;
}

export type MessagingDraftResult =
  | { status: "draft"; draftId: string; duplicate: boolean; sent: false }
  | { status: "disabled" | "not_configured" | "invalid_input" | "unauthorized" | "not_allowed" | "conflict" | "unavailable" };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function endpoint(): URL | null {
  try {
    const url = new URL(process.env.MESSAGING_API_URL ?? "");
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/" || url.port) return null;
    return new URL("/v1/drafts", url);
  } catch {
    return null;
  }
}

export async function createMessagingDraft(
  input: MessagingDraftInput,
  workspaceToken: string,
  transport: typeof fetch = fetch,
): Promise<MessagingDraftResult> {
  if (process.env.MESSAGING_API_ENABLED !== "true") return { status: "disabled" };
  const url = endpoint();
  if (!url) return { status: "not_configured" };
  if (!input || ![input.customerId, input.templateId, input.idempotencyKey]
      .every((value) => typeof value === "string" && UUID.test(value)) ||
      !CHANNELS.includes(input.channel) || typeof workspaceToken !== "string" || !KEY.test(workspaceToken)) {
    return { status: "invalid_input" };
  }

  try {
    const response = await transport(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + workspaceToken,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        customerId: input.customerId,
        templateId: input.templateId,
        channel: input.channel,
        idempotencyKey: input.idempotencyKey,
      }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });

    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) return { status: "unauthorized" };
      if (response.status === 403) return { status: "not_allowed" };
      if (response.status === 409) return { status: "conflict" };
      return { status: "unavailable" };
    }

    if (!response.body) throw new Error("Messaging response missing.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8192) {
          await reader.cancel().catch(() => undefined);
          throw new Error("Messaging response exceeded limit.");
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    const result: unknown = JSON.parse(text);
    if (!object(result) || result.status !== "draft" || result.sent !== false ||
        typeof result.draftId !== "string" || !UUID.test(result.draftId) ||
        typeof result.duplicate !== "boolean" || result.duplicate !== (response.status === 200)) {
      throw new Error("Invalid messaging response.");
    }
    return { status: "draft", draftId: result.draftId, duplicate: result.duplicate, sent: false };
  } catch {
    Sentry.captureException(new Error("Messaging draft service request failed."));
    return { status: "unavailable" };
  }
}
