import "server-only";
import * as Sentry from "@sentry/nextjs";
import {
  GMB_PERFORMANCE_METRICS,
  getGmbPerformance,
  GmbPerformanceError,
  type GmbPerformanceReport,
  type GmbPerformanceMetric,
} from "./performance";

const DAY_MS = 86_400_000;

type MonthlyMetric = GmbPerformanceMetric | "MAPS_IMPRESSIONS" | "SEARCH_IMPRESSIONS";

export interface MonthlyPeriod {
  month: string;
  startDate: string;
  endDate: string;
  expectedDays: number;
}

export interface MonthlyValue {
  total: number | null;
  observedTotal: number | null;
  reportedDays: number;
  expectedDays: number;
}

export interface MonthlyMetricComparison {
  metric: MonthlyMetric;
  current: MonthlyValue;
  previous: MonthlyValue;
  absoluteChange: number | null;
  percentChange: number | null;
  trend: "increased" | "decreased" | "unchanged" | "new_activity" | "incomplete";
}

export interface MonthlyPerformanceComparison {
  locationName: string;
  current: MonthlyPeriod;
  previous: MonthlyPeriod;
  metrics: MonthlyMetricComparison[];
}

function period(year: number, monthIndex: number): MonthlyPeriod {
  const start = new Date(Date.UTC(year, monthIndex, 1));
  const end = new Date(Date.UTC(year, monthIndex + 1, 0));
  const startDate = start.toISOString().slice(0, 10);
  const endDate = end.toISOString().slice(0, 10);

  return {
    month: startDate.slice(0, 7),
    startDate,
    endDate,
    expectedDays: end.getUTCDate(),
  };
}

export function monthlyPeriods(month: string): { current: MonthlyPeriod; previous: MonthlyPeriod } {
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new GmbPerformanceError("invalid_input");
  }

  const [year, monthNumber] = month.split("-").map(Number);
  if (year < 1901 || year > 9999) throw new GmbPerformanceError("invalid_input");

  return {
    current: period(year, monthNumber - 1),
    previous: period(year, monthNumber - 2),
  };
}

function checkedSum(values: number[]): number {
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total)) throw new GmbPerformanceError("invalid_response");
  return total;
}

function calendarDates(period: MonthlyPeriod): string[] {
  const start = Date.parse(period.startDate + "T00:00:00Z");
  return Array.from({ length: period.expectedDays }, (_, index) =>
    new Date(start + index * DAY_MS).toISOString().slice(0, 10));
}

function summarize(
  dates: string[],
  source: Map<GmbPerformanceMetric, Map<string, number | null>>,
  metrics: readonly GmbPerformanceMetric[],
): MonthlyValue {
  const completeDays: number[] = [];

  for (const date of dates) {
    const daily = metrics.map((metric) => source.get(metric)?.get(date));
    if (daily.every((value): value is number => typeof value === "number")) {
      completeDays.push(checkedSum(daily));
    }
  }

  const observedTotal = completeDays.length ? checkedSum(completeDays) : null;

  return {
    observedTotal,
    total: completeDays.length === dates.length ? observedTotal : null,
    reportedDays: completeDays.length,
    expectedDays: dates.length,
  };
}

function compare(
  metric: MonthlyMetric,
  current: MonthlyValue,
  previous: MonthlyValue,
): MonthlyMetricComparison {
  if (current.total === null || previous.total === null) {
    return { metric, current, previous, absoluteChange: null, percentChange: null, trend: "incomplete" };
  }

  const absoluteChange = current.total - previous.total;
  const percentChange = previous.total === 0
    ? (current.total === 0 ? 0 : null)
    : Math.round((absoluteChange / previous.total) * 10_000) / 100;

  const trend = absoluteChange === 0 ? "unchanged"
    : absoluteChange < 0 ? "decreased"
      : previous.total === 0 ? "new_activity" : "increased";

  return { metric, current, previous, absoluteChange, percentChange, trend };
}

export function compareMonthlyPerformance(
  report: GmbPerformanceReport,
  month: string,
): MonthlyPerformanceComparison {
  const { current, previous } = monthlyPeriods(month);
  const currentDates = calendarDates(current);
  const previousDates = calendarDates(previous);
  const dates = new Set([...previousDates, ...currentDates]);

  if (!/^locations\/[0-9]{1,100}$/.test(report.locationName) ||
      report.startDate !== previous.startDate || report.endDate !== current.endDate ||
      report.series.length !== GMB_PERFORMANCE_METRICS.length) {
    throw new GmbPerformanceError("invalid_response");
  }

  const source = new Map<GmbPerformanceMetric, Map<string, number | null>>();

  for (const series of report.series) {
    if (!GMB_PERFORMANCE_METRICS.includes(series.metric) || source.has(series.metric) ||
        series.days.length !== dates.size) {
      throw new GmbPerformanceError("invalid_response");
    }

    const values = new Map<string, number | null>();

    for (const point of series.days) {
      if (!dates.has(point.date) || values.has(point.date) ||
          (point.value !== null && (!Number.isSafeInteger(point.value) || point.value < 0))) {
        throw new GmbPerformanceError("invalid_response");
      }
      values.set(point.date, point.value);
    }

    source.set(series.metric, values);
  }

  const groups: { metric: MonthlyMetric; sourceMetrics: readonly GmbPerformanceMetric[] }[] = [
    ...GMB_PERFORMANCE_METRICS.map((metric) => ({ metric, sourceMetrics: [metric] })),
    { metric: "MAPS_IMPRESSIONS", sourceMetrics: ["BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "BUSINESS_IMPRESSIONS_MOBILE_MAPS"] },
    { metric: "SEARCH_IMPRESSIONS", sourceMetrics: ["BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "BUSINESS_IMPRESSIONS_MOBILE_SEARCH"] },
  ];

  return {
    locationName: report.locationName,
    current,
    previous,
    metrics: groups.map(({ metric, sourceMetrics }) => compare(
      metric,
      summarize(currentDates, source, sourceMetrics),
      summarize(previousDates, source, sourceMetrics),
    )),
  };
}

export async function getMonthlyPerformanceComparison(
  accessToken: string,
  locationName: string,
  month: string,
  now: Date = new Date(),
): Promise<MonthlyPerformanceComparison> {
  const { current, previous } = monthlyPeriods(month);
  if (!Number.isFinite(now.getTime()) || current.endDate >= now.toISOString().slice(0, 10)) {
    throw new GmbPerformanceError("invalid_input");
  }

  try {
    const report = await getGmbPerformance(accessToken, locationName, previous.startDate, current.endDate);
    return compareMonthlyPerformance(report, month);
  } catch (error) {
    if (error instanceof GmbPerformanceError) throw error;
    Sentry.captureException(new Error("GBP monthly comparison failed."));
    throw new GmbPerformanceError("provider_error");
  }
}
