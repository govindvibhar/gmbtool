import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";

const REVIEWS_API = "https://mybusiness.googleapis.com/v4";
const ACCOUNT_NAME = /^accounts\/[0-9]{1,100}$/;
const LOCATION_NAME = /^locations\/[0-9]{1,100}$/;
const REVIEW_ID = /^[A-Za-z0-9_-]{1,512}={0,2}$/;
const PAGE_SIZE = 20;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const ratings = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 } as const;

export interface GmbReview {
  reviewId: string;
  rating: 1 | 2 | 3 | 4 | 5 | null;
  comment: string | null;
  createdAt: string;
  updatedAt: string;
  reply: { comment: string; updatedAt: string } | null;
}

export interface GmbReviewPage {
  items: GmbReview[];
  averageRating: number | null;
  totalReviewCount: number;
  nextPageToken: string | null;
}

function invalidResponse(): never {
  throw new GmbApiError("invalid_response");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
  return value as Record<string, unknown>;
}

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) invalidResponse();
  return value.trim() || null;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string" || value.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) invalidResponse();
  return value;
}

function validPageToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
}

function parseReview(value: unknown, parent: string): GmbReview {
  const review = record(value);
  if (typeof review.name !== "string" || !review.name.startsWith(`${parent}/reviews/`)) invalidResponse();
  const reviewId = review.name.slice(parent.length + "/reviews/".length);
  if (!REVIEW_ID.test(reviewId) || (review.reviewId !== undefined && review.reviewId !== reviewId)) invalidResponse();

  const rawRating = review.starRating;
  let rating: GmbReview["rating"] = null;
  if (rawRating !== undefined && rawRating !== "STAR_RATING_UNSPECIFIED") {
    if (typeof rawRating !== "string" || !Object.hasOwn(ratings, rawRating)) invalidResponse();
    rating = ratings[rawRating as keyof typeof ratings];
  }

  let reply: GmbReview["reply"] = null;
  if (review.reviewReply !== undefined && review.reviewReply !== null) {
    const raw = record(review.reviewReply);
    const comment = optionalText(raw.comment, 4096);
    if (!comment) invalidResponse();
    reply = { comment, updatedAt: timestamp(raw.updateTime) };
  }

  return {
    reviewId,
    rating,
    comment: optionalText(review.comment, 16384),
    createdAt: timestamp(review.createTime),
    updatedAt: timestamp(review.updateTime),
    reply,
  };
}

function parsePage(value: unknown, parent: string): GmbReviewPage {
  const root = record(value);
  const rawReviews = root.reviews ?? [];
  if (!Array.isArray(rawReviews) || rawReviews.length > PAGE_SIZE) invalidResponse();

  const items = rawReviews.map((item) => parseReview(item, parent));
  if (new Set(items.map((item) => item.reviewId)).size !== items.length) invalidResponse();

  const totalReviewCount = root.totalReviewCount ?? 0;
  if (typeof totalReviewCount !== "number" || !Number.isSafeInteger(totalReviewCount) ||
      totalReviewCount < items.length) invalidResponse();

  const rawAverage = root.averageRating;
  let averageRating: number | null = null;
  if (rawAverage !== undefined && rawAverage !== null && !(rawAverage === 0 && totalReviewCount === 0)) {
    if (typeof rawAverage !== "number" || !Number.isFinite(rawAverage) ||
        rawAverage < 1 || rawAverage > 5 || totalReviewCount === 0) invalidResponse();
    averageRating = rawAverage;
  }
  if (root.nextPageToken !== undefined && root.nextPageToken !== "" && !validPageToken(root.nextPageToken)) invalidResponse();

  return {
    items,
    averageRating,
    totalReviewCount,
    nextPageToken: validPageToken(root.nextPageToken) ? root.nextPageToken : null,
  };
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    invalidResponse();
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
        invalidResponse();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof GmbApiError) throw error;
    invalidResponse();
  } finally {
    reader.releaseLock();
  }
}

export async function listGmbReviews(
  accessToken: string,
  accountName: string,
  locationName: string,
  pageToken?: string,
): Promise<GmbReviewPage> {
  if (process.env.GMB_ENABLED !== "true") throw new GmbApiError("disabled");
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(accessToken) ||
      !ACCOUNT_NAME.test(accountName) || !LOCATION_NAME.test(locationName) ||
      (pageToken !== undefined && !validPageToken(pageToken))) throw new GmbApiError("invalid_input");

  const parent = `${accountName}/${locationName}`;
  const url = new URL(`${REVIEWS_API}/${parent}/reviews`);
  url.searchParams.set("pageSize", String(PAGE_SIZE));
  url.searchParams.set("orderBy", "updateTime desc");
  if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: timeout,
      cache: "no-store",
      redirect: "error",
    });

    if (!response.ok) {
      await response.body?.cancel();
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

    return parsePage(await boundedJson(response), parent);
  } catch (error) {
    if (timeout.aborted) throw new GmbApiError("timeout");
    const safe = error instanceof GmbApiError ? error : new GmbApiError("provider_error");
    if (safe.code === "provider_error" || safe.code === "invalid_response") {
      Sentry.captureException(new Error(`GBP reviews: ${safe.code}`));
    }
    throw safe;
  }
}
