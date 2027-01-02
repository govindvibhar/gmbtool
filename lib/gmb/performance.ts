import "server-only";
import * as Sentry from "@sentry/nextjs";

const API = "https://businessprofileperformance.googleapis.com/v1/";
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 512 * 1024;
const DAY_MS = 86_400_000;
const MAX_DAYS = 92;

export const GMB_PERFORMANCE_METRICS = [
  "BUSINESS_IMPRESSIONS_DESKTOP_MAPS",
  "BUSINESS_IMPRESSIONS_MOBILE_MAPS",
  "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH",
  "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
  "BUSINESS_DIRECTION_REQUESTS",
  "CALL_CLICKS",
  "WEBSITE_CLICKS",
] as const;

export type GmbPerformanceMetric = typeof GMB_PERFORMANCE_METRICS[number];

export type GmbPerformanceErrorCode = "disabled" | "invalid_input" | "unauthorized" |
  "forbidden" | "not_found" | "rate_limit" | "timeout" | "provider_error" | "invalid_response";

export class GmbPerformanceError extends Error {
  constructor(public readonly code: GmbPerformanceErrorCode) {
    super("GBP performance API: " + code);
    this.name = "GmbPerformanceError";
  }
}

export interface GmbPerformanceDay {
  date: string;
  value: number | null;
}

export interface GmbPerformanceSeries {
  metric: GmbPerformanceMetric;
  days: GmbPerformanceDay[];
  reportedDays: number;
  observedTotal: number | null;
  completeTotal: number | null;
}

export interface GmbPerformanceReport {
  locationName: string;
  startDate: string;
  endDate: string;
  series: GmbPerformanceSeries[];
}

function fail(code: GmbPerformanceErrorCode): never {
  throw new GmbPerformanceError(code);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_response");
  return value as Record<string, unknown>;
}

function array(value: unknown, max: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) fail("invalid_response");
  return value;
}

function dateString(year: unknown, month: unknown, day: unknown): string | null {
  if (typeof year !== "number" || typeof month !== "number" || typeof day !== "number" ||
      !Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) ||
      year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

function range(start: string, end: string): string[] {
  for (const value of [start, end]) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail("invalid_input");
    const [year, month, day] = value.split("-").map(Number);
    if (dateString(year, month, day) !== value) fail("invalid_input");
  }

  const first = Date.parse(start + "T00:00:00Z");
  const last = Date.parse(end + "T00:00:00Z");
  const count = (last - first) / DAY_MS + 1;
  if (!Number.isInteger(count) || count < 1 || count > MAX_DAYS) fail("invalid_input");

  return Array.from({ length: count }, (_, index) =>
    new Date(first + index * DAY_MS).toISOString().slice(0, 10));
}

function validLocation(value: string): boolean {
  return typeof value === "string" && /^locations\/[0-9]{1,100}$/.test(value);
}

export function buildGmbPerformanceUrl(locationName: string, startDate: string, endDate: string): URL {
  if (!validLocation(locationName)) fail("invalid_input");
  range(startDate, endDate);

  const url = new URL(API + locationName + ":fetchMultiDailyMetricsTimeSeries");
  for (const metric of GMB_PERFORMANCE_METRICS) url.searchParams.append("dailyMetrics", metric);

  for (const [key, value] of [["start_date", startDate], ["end_date", endDate]]) {
    const [year, month, day] = value.split("-").map(Number);
    url.searchParams.set("dailyRange." + key + ".year", String(year));
    url.searchParams.set("dailyRange." + key + ".month", String(month));
    url.searchParams.set("dailyRange." + key + ".day", String(day));
  }

  return url;
}

export function parseGmbPerformance(
  payload: unknown,
  locationName: string,
  startDate: string,
  endDate: string,
): GmbPerformanceReport {
  if (!validLocation(locationName)) fail("invalid_input");
  const dates = range(startDate, endDate);
  const requested = new Set(dates);
  const root = object(payload);
  if ("error" in root || (root.multiDailyMetricTimeSeries === undefined && Object.keys(root).length > 0)) {
    fail("invalid_response");
  }

  const parsed = new Map<GmbPerformanceMetric, Map<string, number>>();

  for (const groupInput of array(root.multiDailyMetricTimeSeries, GMB_PERFORMANCE_METRICS.length)) {
    const group = object(groupInput);

    for (const seriesInput of array(group.dailyMetricTimeSeries, GMB_PERFORMANCE_METRICS.length)) {
      const series = object(seriesInput);
      const metric = GMB_PERFORMANCE_METRICS.find((candidate) => candidate === series.dailyMetric);

      if (!metric || parsed.has(metric) || series.dailySubEntityType !== undefined) fail("invalid_response");
      const values = new Map<string, number>();
      const timeSeries = series.timeSeries === undefined ? {} : object(series.timeSeries);

      for (const pointInput of array(timeSeries.datedValues, dates.length)) {
        const point = object(pointInput);
        const day = object(point.date);
        const date = dateString(day.year, day.month, day.day);
        if (!date || !requested.has(date) || values.has(date)) fail("invalid_response");

        const raw = point.value === undefined ? "0" : point.value;
        if (typeof raw !== "string" || !/^\d{1,19}$/.test(raw)) fail("invalid_response");
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 0) fail("invalid_response");
        values.set(date, value);
      }

      parsed.set(metric, values);
    }
  }

  return {
    locationName,
    startDate,
    endDate,
    series: GMB_PERFORMANCE_METRICS.map((metric) => {
      const values = parsed.get(metric);
      const days = dates.map((date) => ({ date, value: values?.get(date) ?? null }));
      const reportedDays = values?.size ?? 0;
      const total = [...(values?.values() ?? [])].reduce((sum, value) => sum + value, 0);
      if (!Number.isSafeInteger(total)) fail("invalid_response");

      return {
        metric,
        days,
        reportedDays,
        observedTotal: reportedDays > 0 ? total : null,
        completeTotal: reportedDays === dates.length ? total : null,
      };
    }),
  };
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) fail("invalid_response");
  if (Number(response.headers.get("content-length")) > MAX_BYTES) {
    await response.body.cancel();
    fail("invalid_response");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        fail("invalid_response");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail("invalid_response");
  }
}

export async function getGmbPerformance(
  accessToken: string,
  locationName: string,
  startDate: string,
  endDate: string,
): Promise<GmbPerformanceReport> {
  if (process.env.GMB_ENABLED !== "true" || process.env.GMB_PERFORMANCE_ENABLED !== "true") fail("disabled");
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(accessToken)) fail("invalid_input");
  const url = buildGmbPerformanceUrl(locationName, startDate, endDate);
  const signal = AbortSignal.timeout(TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: "Bearer " + accessToken, Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal,
    });

    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      if (response.status === 401) fail("unauthorized");
      if (response.status === 403) fail("forbidden");
      if (response.status === 404) fail("not_found");
      if (response.status === 429) fail("rate_limit");
      fail("provider_error");
    }

    return parseGmbPerformance(await readJson(response), locationName, startDate, endDate);
  } catch (error) {
    if (error instanceof GmbPerformanceError) throw error;
    if (signal.aborted) fail("timeout");
    Sentry.captureException(new Error("GBP performance request failed."));
    fail("provider_error");
  }
}
