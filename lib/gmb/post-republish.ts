import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";
import { getGmbPost } from "./post-list";
import { hasUnfilledPostPlaceholders } from "./post-fix";
import type { GmbPostState, GmbPostTopic } from "./posts";

const API = "https://mybusiness.googleapis.com/v4";
const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const states = new Set<string>(["SCHEDULED", "PROCESSING", "LIVE", "REJECTED", "RECURRING"]);

export interface GmbPostRepublishInput {
  accountName: string;
  locationName: string;
  postId: string;
  expectedUpdatedAt: string;
  expectedTopic: GmbPostTopic;
  approvedSummary: string;
  confirmed: true;
}

export interface GmbPostRepublishResult {
  postId: string;
  status: "updated";
  state: GmbPostState | null;
  updatedAt: string;
}

export type GmbPostRepublishErrorCode = "consent_required" | "post_changed" | "not_rejected" | "unchanged_summary" | "connection_changed" | "update_unconfirmed";

export class GmbPostRepublishError extends Error {
  constructor(readonly code: GmbPostRepublishErrorCode) {
    super(`GBP post update: ${code}`);
    this.name = "GmbPostRepublishError";
  }
}

function enabled(): boolean {
  return process.env.GMB_ENABLED === "true" && process.env.GMB_POST_REPUBLISH_ENABLED === "true";
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

export function parseGmbPostRepublishInput(value: unknown): GmbPostRepublishInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GmbApiError("invalid_input");
  const input = value as Record<string, unknown>;
  if (input.confirmed !== true) throw new GmbPostRepublishError("consent_required");
  if (!Object.keys(input).every((key) => ["accountName", "locationName", "postId", "expectedUpdatedAt", "expectedTopic", "approvedSummary", "confirmed"].includes(key)) ||
      typeof input.accountName !== "string" || !ACCOUNT.test(input.accountName) ||
      typeof input.locationName !== "string" || !LOCATION.test(input.locationName) ||
      typeof input.postId !== "string" || !POST_ID.test(input.postId) ||
      !timestamp(input.expectedUpdatedAt) ||
      (input.expectedTopic !== "STANDARD" && input.expectedTopic !== "EVENT" && input.expectedTopic !== "OFFER") ||
      typeof input.approvedSummary !== "string" || input.approvedSummary !== input.approvedSummary.trim() ||
      !input.approvedSummary || input.approvedSummary.length > 1500 ||
      /[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(input.approvedSummary) ||
      hasUnfilledPostPlaceholders(input.approvedSummary)) throw new GmbApiError("invalid_input");
  return {
    accountName: input.accountName, locationName: input.locationName, postId: input.postId,
    expectedUpdatedAt: input.expectedUpdatedAt, expectedTopic: input.expectedTopic,
    approvedSummary: input.approvedSummary, confirmed: true,
  };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new GmbPostRepublishError("update_unconfirmed");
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
        throw new GmbPostRepublishError("update_unconfirmed");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

function parseUpdated(value: unknown, input: GmbPostRepublishInput): GmbPostRepublishResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new GmbPostRepublishError("update_unconfirmed");
  const post = value as Record<string, unknown>;
  const name = `${input.accountName}/${input.locationName}/localPosts/${input.postId}`;
  if (post.name !== name || post.summary !== input.approvedSummary || post.topicType !== input.expectedTopic ||
      !timestamp(post.updateTime) || post.updateTime === input.expectedUpdatedAt ||
      (post.state !== undefined && typeof post.state !== "string")) throw new GmbPostRepublishError("update_unconfirmed");
  return {
    postId: input.postId, status: "updated", updatedAt: post.updateTime,
    state: typeof post.state === "string" && states.has(post.state) ? post.state as GmbPostState : null,
  };
}

export async function republishRejectedGmbPost(
  accessToken: string,
  value: unknown,
  authorizeBeforeWrite: () => Promise<boolean>,
): Promise<GmbPostRepublishResult> {
  if (!enabled()) throw new GmbApiError("disabled");
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(accessToken)) throw new GmbApiError("invalid_input");
  const input = parseGmbPostRepublishInput(value);
  if (typeof authorizeBeforeWrite !== "function") throw new GmbPostRepublishError("connection_changed");

  return Sentry.withScope(async (scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    const current = await getGmbPost(accessToken, input.accountName, input.locationName, input.postId);
    if (current.postId !== input.postId || current.updatedAt !== input.expectedUpdatedAt ||
        current.topic !== input.expectedTopic) throw new GmbPostRepublishError("post_changed");
    if (current.state !== "REJECTED") throw new GmbPostRepublishError("not_rejected");
    if (current.summary?.trim() === input.approvedSummary) throw new GmbPostRepublishError("unchanged_summary");

    if (await authorizeBeforeWrite() !== true) throw new GmbPostRepublishError("connection_changed");
    if (!enabled()) throw new GmbApiError("disabled");

    const url = new URL(`${API}/${input.accountName}/${input.locationName}/localPosts/${input.postId}`);
    url.searchParams.set("updateMask", "summary");

    try {
      const response = await fetch(url, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ summary: input.approvedSummary }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 400) throw new GmbApiError("invalid_input");
        if (response.status === 401) throw new GmbApiError("unauthorized");
        if (response.status === 403) throw new GmbApiError("forbidden");
        if (response.status === 429) {
          const retry = response.headers.get("retry-after");
          const seconds = retry && /^\d{1,6}$/.test(retry) ? Number(retry) : 60;
          throw new GmbApiError("rate_limit", Math.max(1, Math.min(seconds, 3600)));
        }
        throw new GmbPostRepublishError("update_unconfirmed");
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new GmbPostRepublishError("update_unconfirmed");
      }
      return parseUpdated(await boundedJson(response), input);
    } catch (failure) {
      if (failure instanceof GmbApiError) throw failure;
      Sentry.captureException(new Error("GBP rejected post update outcome unconfirmed."));
      throw new GmbPostRepublishError("update_unconfirmed");
    }
  });
}
