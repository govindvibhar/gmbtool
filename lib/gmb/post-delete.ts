import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";
import { getGmbPost } from "./post-list";

const API = "https://mybusiness.googleapis.com/v4";
const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 4096;

export interface GmbPostDeleteInput {
  accountName: string;
  locationName: string;
  postId: string;
  expectedUpdatedAt: string;
  confirmed: true;
}

export type GmbPostDeleteErrorCode = "consent_required" | "post_changed" | "not_rejected" | "connection_changed" | "delete_unconfirmed";

export class GmbPostDeleteError extends Error {
  constructor(readonly code: GmbPostDeleteErrorCode) {
    super(`GBP post delete: ${code}`);
    this.name = "GmbPostDeleteError";
  }
}

function enabled(): boolean {
  return process.env.GMB_ENABLED === "true" && process.env.GMB_POST_DELETE_ENABLED === "true";
}

export function parseGmbPostDeleteInput(value: unknown): GmbPostDeleteInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GmbApiError("invalid_input");
  const input = value as Record<string, unknown>;
  if (input.confirmed !== true) throw new GmbPostDeleteError("consent_required");
  if (!Object.keys(input).every((key) => ["accountName", "locationName", "postId", "expectedUpdatedAt", "confirmed"].includes(key)) ||
      typeof input.accountName !== "string" || !ACCOUNT.test(input.accountName) ||
      typeof input.locationName !== "string" || !LOCATION.test(input.locationName) ||
      typeof input.postId !== "string" || !POST_ID.test(input.postId) ||
      typeof input.expectedUpdatedAt !== "string" || input.expectedUpdatedAt.length > 40 ||
      !TIMESTAMP.test(input.expectedUpdatedAt) || !Number.isFinite(Date.parse(input.expectedUpdatedAt))) {
    throw new GmbApiError("invalid_input");
  }
  return {
    accountName: input.accountName,
    locationName: input.locationName,
    postId: input.postId,
    expectedUpdatedAt: input.expectedUpdatedAt,
    confirmed: true,
  };
}

async function confirmEmptyResponse(response: Response): Promise<void> {
  if (response.status === 204) {
    await response.body?.cancel();
    return;
  }
  if (response.status !== 200 || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new GmbPostDeleteError("delete_unconfirmed");
  }
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new GmbPostDeleteError("delete_unconfirmed");
      }
      body += decoder.decode(value, { stream: true });
    }
    const text = (body + decoder.decode()).trim();
    if (!text) return;
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 0) {
      throw new GmbPostDeleteError("delete_unconfirmed");
    }
  } finally {
    reader.releaseLock();
  }
}

export async function deleteRejectedGmbPost(
  accessToken: string,
  value: unknown,
  authorizeBeforeWrite: () => Promise<boolean>,
): Promise<{ postId: string; status: "deleted" }> {
  if (!enabled()) throw new GmbApiError("disabled");
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(accessToken)) throw new GmbApiError("invalid_input");
  const input = parseGmbPostDeleteInput(value);
  if (typeof authorizeBeforeWrite !== "function") throw new GmbPostDeleteError("connection_changed");

  return Sentry.withScope(async (scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });

    const current = await getGmbPost(accessToken, input.accountName, input.locationName, input.postId);
    if (current.postId !== input.postId || current.updatedAt !== input.expectedUpdatedAt) {
      throw new GmbPostDeleteError("post_changed");
    }
    if (current.state !== "REJECTED") throw new GmbPostDeleteError("not_rejected");

    if (await authorizeBeforeWrite() !== true) throw new GmbPostDeleteError("connection_changed");
    if (!enabled()) throw new GmbApiError("disabled");

    const url = `${API}/${input.accountName}/${input.locationName}/localPosts/${input.postId}`;

    try {
      const response = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) throw new GmbApiError("unauthorized");
        if (response.status === 403) throw new GmbApiError("forbidden");
        if (response.status === 429) {
          const retry = response.headers.get("retry-after");
          const seconds = retry && /^\d{1,6}$/.test(retry) ? Number(retry) : 60;
          throw new GmbApiError("rate_limit", Math.max(1, Math.min(seconds, 3600)));
        }
        throw new GmbPostDeleteError("delete_unconfirmed");
      }
      await confirmEmptyResponse(response);
      return { postId: input.postId, status: "deleted" };
    } catch (failure) {
      if (failure instanceof GmbApiError) throw failure;
      Sentry.captureException(new Error("GBP rejected post deletion outcome unconfirmed."));
      throw new GmbPostDeleteError("delete_unconfirmed");
    }
  });
}
