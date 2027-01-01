import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";
import type { GmbPostState, GmbPostTopic } from "./posts";

const API = "https://mybusiness.googleapis.com/v4";
const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const PAGE_SIZE = 20;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const states = new Set<string>(["SCHEDULED", "PROCESSING", "LIVE", "REJECTED", "RECURRING"]);
const topics = new Set<string>(["STANDARD", "EVENT", "OFFER", "ALERT"]);

export interface GmbPostSummary {
  postId: string;
  state: GmbPostState | null;
  topic: GmbPostTopic | "ALERT" | null;
  summary: string | null;
  languageCode: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  scheduledAt: string | null;
  hasMedia: boolean;
}

export interface GmbPostPage {
  items: GmbPostSummary[];
  nextPageToken: string | null;
}

function invalidResponse(): never {
  throw new GmbApiError("invalid_response");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value);
}

function timestamp(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) invalidResponse();
  return value;
}

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) invalidResponse();
  return value;
}

function parsePost(value: unknown, parent: string): GmbPostSummary {
  const post = record(value);
  const prefix = `${parent}/localPosts/`;
  if (typeof post.name !== "string" || !post.name.startsWith(prefix) ||
      !POST_ID.test(post.name.slice(prefix.length))) invalidResponse();
  if (post.state !== undefined && typeof post.state !== "string") invalidResponse();
  if (post.topicType !== undefined && typeof post.topicType !== "string") invalidResponse();
  if (post.media !== undefined && !Array.isArray(post.media)) invalidResponse();

  return {
    postId: post.name.slice(prefix.length),
    state: typeof post.state === "string" && states.has(post.state) ? post.state as GmbPostState : null,
    topic: typeof post.topicType === "string" && topics.has(post.topicType) ? post.topicType as GmbPostSummary["topic"] : null,
    summary: optionalText(post.summary, 16384),
    languageCode: optionalText(post.languageCode, 64),
    createdAt: timestamp(post.createTime),
    updatedAt: timestamp(post.updateTime),
    scheduledAt: timestamp(post.scheduledTime),
    hasMedia: Array.isArray(post.media) && post.media.length > 0,
  };
}

function parsePage(value: unknown, parent: string): GmbPostPage {
  const page = record(value);
  const posts = page.localPosts ?? [];
  if (!Array.isArray(posts) || posts.length > PAGE_SIZE) invalidResponse();
  const items = posts.map((post) => parsePost(post, parent));
  if (new Set(items.map((post) => post.postId)).size !== items.length) invalidResponse();
  if (page.nextPageToken !== undefined && page.nextPageToken !== "" && !validToken(page.nextPageToken)) invalidResponse();
  return { items, nextPageToken: validToken(page.nextPageToken) ? page.nextPageToken : null };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    invalidResponse();
  }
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
        invalidResponse();
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode()) as unknown;
  } catch {
    invalidResponse();
  } finally {
    reader.releaseLock();
  }
}

function validateScope(accessToken: string, accountName: string, locationName: string): string {
  if (process.env.GMB_ENABLED !== "true") throw new GmbApiError("disabled");
  if (!validToken(accessToken) || typeof accountName !== "string" || !ACCOUNT.test(accountName) ||
      typeof locationName !== "string" || !LOCATION.test(locationName)) throw new GmbApiError("invalid_input");
  return `${accountName}/${locationName}`;
}

async function readPostData<T>(url: URL, accessToken: string, parse: (raw: unknown) => T): Promise<T> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  return Sentry.withScope(async (scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal,
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 400) throw new GmbApiError("invalid_input");
        if (response.status === 401) throw new GmbApiError("unauthorized");
        if (response.status === 403) throw new GmbApiError("forbidden");
        if (response.status === 404) throw new GmbApiError("not_found");
        if (response.status === 429) {
          const retry = response.headers.get("retry-after");
          const seconds = retry && /^\d{1,6}$/.test(retry) ? Number(retry) : 60;
          throw new GmbApiError("rate_limit", Math.max(1, Math.min(seconds, 3600)));
        }
        throw new GmbApiError("provider_error");
      }
      return parse(await boundedJson(response));
    } catch (failure) {
      if (signal.aborted) throw new GmbApiError("timeout");
      const safe = failure instanceof GmbApiError ? failure : new GmbApiError("provider_error");
      if (safe.code === "provider_error" || safe.code === "invalid_response") {
        Sentry.captureException(new Error(`GBP post read: ${safe.code}`));
      }
      throw safe;
    }
  });
}

export async function listGmbPosts(accessToken: string, accountName: string, locationName: string, pageToken?: string): Promise<GmbPostPage> {
  const parent = validateScope(accessToken, accountName, locationName);
  if (pageToken !== undefined && !validToken(pageToken)) throw new GmbApiError("invalid_input");
  const url = new URL(`${API}/${parent}/localPosts`);
  url.searchParams.set("pageSize", String(PAGE_SIZE));
  if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
  return readPostData(url, accessToken, (raw) => parsePage(raw, parent));
}

export async function getGmbPost(accessToken: string, accountName: string, locationName: string, postId: string): Promise<GmbPostSummary> {
  const parent = validateScope(accessToken, accountName, locationName);
  if (typeof postId !== "string" || !POST_ID.test(postId)) throw new GmbApiError("invalid_input");
  const url = new URL(`${API}/${parent}/localPosts/${postId}`);
  return readPostData(url, accessToken, (raw) => {
    const post = parsePost(raw, parent);
    if (post.postId !== postId) invalidResponse();
    return post;
  });
}
