import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";

import { parsePerformance, performanceRange, performanceRequestUrl, type GmbPerformanceReport, type PerformanceDays } from "./performance-data";
const LIMIT = 256 * 1024;
function bad(): never { throw new GmbApiError("invalid_response"); }
async function readJson(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > LIMIT) {
    await response.body?.cancel(); bad();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, content = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > LIMIT) { await reader.cancel(); bad(); }
      content += decoder.decode(value, { stream: true });
    }
    return JSON.parse(content + decoder.decode()) as unknown;
  } catch { bad(); } finally { reader.releaseLock(); }
}

export async function getGmbPerformance(accessToken: string, locationName: string, days: PerformanceDays): Promise<GmbPerformanceReport> {
  if (process.env.GMB_ENABLED !== "true" || process.env.GMB_PERFORMANCE_ENABLED !== "true") throw new GmbApiError("disabled");
  if (!/^[\x21-\x7e]{1,4096}$/.test(accessToken) || !/^locations\/[0-9]{1,100}$/.test(locationName)) throw new GmbApiError("invalid_input");
  const range = performanceRange(days);
  const url = performanceRequestUrl(locationName, range);
  const timeout = AbortSignal.timeout(12000);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      cache: "no-store", redirect: "error", signal: timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new GmbApiError("unauthorized");
      if (response.status === 403) throw new GmbApiError("forbidden");
      if (response.status === 404) throw new GmbApiError("not_found");
      if (response.status === 429) throw new GmbApiError("rate_limit", 60);
      throw new GmbApiError("provider_error");
    }
    const raw = await readJson(response);
    try { return parsePerformance(raw, range); } catch { bad(); }
  } catch (error) {
    if (timeout.aborted) throw new GmbApiError("timeout");
    if (error instanceof GmbApiError) throw error;
    Sentry.captureException(new Error("GBP performance request failed."));
    throw new GmbApiError("provider_error");
  }
}
