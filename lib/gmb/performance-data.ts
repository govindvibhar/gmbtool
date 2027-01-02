export const performanceMetrics = ["CALL_CLICKS", "BUSINESS_DIRECTION_REQUESTS", "WEBSITE_CLICKS"] as const;
export type PerformanceMetric = typeof performanceMetrics[number];
export type PerformanceDays = 7 | 30 | 90;
export interface PerformanceRange { start: string; end: string; days: PerformanceDays }
export interface PerformanceSeries {
  metric: PerformanceMetric;
  total: number | null;
  reportedSubtotal: number | null;
  reportedDays: number;
  points: { date: string; value: number | null }[];
}
export interface GmbPerformanceReport {
  range: PerformanceRange;
  series: PerformanceSeries[];
}

const DAY = 86400000;

function bad(): never { throw new Error("Invalid performance response."); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) bad();
  return value as Record<string, unknown>;
}
function array(value: unknown, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) bad();
  return value;
}
function dateOnly(value: Date): string { return value.toISOString().slice(0, 10); }

export function performanceRange(days: PerformanceDays, now = new Date()): PerformanceRange {
  if (![7, 30, 90].includes(days) || !Number.isFinite(now.getTime())) throw new Error("Invalid performance date range.");
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const end = today - DAY;
  return { start: dateOnly(new Date(end - (days - 1) * DAY)), end: dateOnly(new Date(end)), days };
}

export function performanceRequestUrl(locationName: string, range: PerformanceRange): URL {
  if (!/^locations\/[0-9]{1,100}$/.test(locationName)) throw new Error("Invalid Google location.");
  const url = new URL(`https://businessprofileperformance.googleapis.com/v1/${locationName}:fetchMultiDailyMetricsTimeSeries`);
  for (const metric of performanceMetrics) url.searchParams.append("dailyMetrics", metric);
  for (const [prefix, date] of [["start_date", range.start], ["end_date", range.end]] as const) {
    const [year, month, day] = date.split("-");
    url.searchParams.set(`dailyRange.${prefix}.year`, String(Number(year)));
    url.searchParams.set(`dailyRange.${prefix}.month`, String(Number(month)));
    url.searchParams.set(`dailyRange.${prefix}.day`, String(Number(day)));
  }
  return url;
}

function metricDate(raw: unknown): string {
  const date = object(raw);
  const { year, month, day } = date;
  if (typeof year !== "number" || typeof month !== "number" || typeof day !== "number" ||
      ![year, month, day].every(Number.isInteger) || year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) bad();
  const expected = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  if (dateOnly(new Date(Date.UTC(year, month - 1, day))) !== expected) bad();
  return expected;
}

export function parsePerformance(raw: unknown, range: PerformanceRange): GmbPerformanceReport {
  const dates = Array.from({ length: range.days }, (_, index) => dateOnly(new Date(Date.parse(range.start) + index * DAY)));
  if (dates.at(-1) !== range.end) bad();
  const validDates = new Set(dates);
  const values = new Map<PerformanceMetric, Map<string, number>>();
  for (const group of array(object(raw).multiDailyMetricTimeSeries, 6)) {
    for (const value of array(object(group).dailyMetricTimeSeries, 6)) {
      const item = object(value);
      if (typeof item.dailyMetric !== "string" || !performanceMetrics.includes(item.dailyMetric as PerformanceMetric) ||
          item.dailySubEntityType !== undefined && item.dailySubEntityType !== null) bad();
      const metric = item.dailyMetric as PerformanceMetric;
      if (values.has(metric)) bad();
      const points = new Map<string, number>();
      for (const pointRaw of array(item.timeSeries == null ? undefined : object(item.timeSeries).datedValues, range.days)) {
        const point = object(pointRaw);
        const date = metricDate(point.date);
        const value = point.value === undefined ? 0 : typeof point.value === "string" && /^\d{1,16}$/.test(point.value) ? Number(point.value) : point.value;
        if (!validDates.has(date) || points.has(date) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) bad();
        points.set(date, value);
      }
      values.set(metric, points);
    }
  }
  return {
    range,
    series: performanceMetrics.map((metric) => {
      const points = values.get(metric) ?? new Map<string, number>();
      const sum = [...points.values()].reduce((total, value) => total + value, 0);
      if (!Number.isSafeInteger(sum)) bad();
      return {
        metric,
        total: points.size === range.days ? sum : null,
        reportedSubtotal: points.size ? sum : null,
        reportedDays: points.size,
        points: dates.map((date) => ({ date, value: points.get(date) ?? null })),
      };
    }),
  };
}
