import "server-only";
import * as Sentry from "@sentry/nextjs";
import type { GmbRankGridPoint } from "./local-rank-grid";

const ENDPOINT = "https://ub.api.brightdata.com/request";
const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAP_ZOOM = "14.00z";

export const GMB_RANK_PROVIDER = "bright_data_serp" as const;

export type GmbRankProviderErrorCode =
  | "disabled"
  | "not_configured"
  | "invalid_input"
  | "unauthorized"
  | "quota_exceeded"
  | "rate_limited"
  | "timeout"
  | "provider_error"
  | "invalid_response"
  | "response_too_large";

export class GmbRankProviderError extends Error {
  constructor(public readonly code: GmbRankProviderErrorCode) {
    super("Local rank provider request failed: " + code);
    this.name = "GmbRankProviderError";
  }
}

export interface GmbRankProviderInput {
  keyword: string;
  point: Pick<GmbRankGridPoint, "latitude" | "longitude">;
  countryCode: string;
  languageCode: string;
}

export interface GmbRankProviderPayload {
  provider: typeof GMB_RANK_PROVIDER;
  receivedAt: string;
  payload: unknown;
}

function fail(code: GmbRankProviderErrorCode): never {
  throw new GmbRankProviderError(code);
}

function validConfigValue(value: string | undefined, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    /^[\x21-\x7e]+$/.test(value);
}

function config() {
  if (process.env.GMB_RANK_ENABLED !== "true") fail("disabled");

  const apiKey = process.env.BRIGHT_DATA_API_KEY;
  const zone = process.env.BRIGHT_DATA_SERP_ZONE;

  if (!validConfigValue(apiKey, 1000) || !validConfigValue(zone, 100) ||
      !/^[A-Za-z0-9_-]+$/.test(zone)) {
    fail("not_configured");
  }

  return { apiKey, zone };
}

export function buildGmbRankSearchUrl(input: GmbRankProviderInput): string {
  const keyword = typeof input.keyword === "string" ? input.keyword.trim() : "";
  const point = input.point;

  if (!keyword || keyword.length > 180 || keyword === "." || keyword === ".." ||
      /[\x00-\x1f\x7f]/.test(keyword) ||
      !point || !Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90 ||
      !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180 ||
      !/^[A-Z]{2}$/.test(input.countryCode) ||
      !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(input.languageCode)) {
    fail("invalid_input");
  }

  let encodedKeyword: string;
  try {
    encodedKeyword = encodeURIComponent(keyword);
  } catch {
    fail("invalid_input");
  }

  const location = point.latitude.toFixed(6) + "," + point.longitude.toFixed(6);
  const url = new URL("https://www.google.com/maps/search/" + encodedKeyword + "/@" + location + "," + MAP_ZOOM);
  url.searchParams.set("hl", input.languageCode);
  url.searchParams.set("gl", input.countryCode.toLowerCase());
  url.searchParams.set("brd_json", "1");

  return url.href;
}

async function discardBody(response: Response): Promise<void> {
  if (!response.body) return;

  try {
    await response.body.cancel();
  } catch {
    return;
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");

  if (length !== null && Number(length) > MAX_RESPONSE_BYTES) {
    await discardBody(response);
    fail("response_too_large");
  }

  if (!response.body) fail("invalid_response");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;

      if (bytes > MAX_RESPONSE_BYTES) {
        try {
          await reader.cancel();
        } catch {
          fail("response_too_large");
        }
        fail("response_too_large");
      }

      text += decoder.decode(value, { stream: true });
    }

    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  try {
    const payload: unknown = JSON.parse(text);
    if (payload === null || typeof payload !== "object") {
      fail("invalid_response");
    }
    return payload;
  } catch {
    fail("invalid_response");
  }
}

export async function fetchGmbRankProviderPayload(input: GmbRankProviderInput): Promise<GmbRankProviderPayload> {
  const { apiKey, zone } = config();
  const url = buildGmbRankSearchUrl(input);
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        zone,
        url,
        format: "json",
        country: input.countryCode.toLowerCase(),
      }),
      cache: "no-store",
      redirect: "error",
      signal,
    });

    if (!response.ok) {
      await discardBody(response);
      if (response.status === 401 || response.status === 403) fail("unauthorized");
      if (response.status === 402) fail("quota_exceeded");
      if (response.status === 429) fail("rate_limited");
      fail("provider_error");
    }

    const payload = await boundedJson(response);

    return {
      provider: GMB_RANK_PROVIDER,
      receivedAt: new Date().toISOString(),
      payload,
    };
  } catch (error) {
    if (error instanceof GmbRankProviderError) throw error;
    if (signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
      fail("timeout");
    }
    Sentry.captureException(new Error("Local rank provider transport failed."));
    fail("provider_error");
  }
}
