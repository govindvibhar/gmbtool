"use client";

import * as Sentry from "@sentry/nextjs";
import { ArrowDownRight, ArrowUpRight, CalendarDays, Globe, Map as MapIcon, MapPin, Minus, Phone, Search } from "lucide-react";
import { useEffect, useId, useMemo } from "react";
import type {
  MonthlyMetricComparison,
  MonthlyPerformanceComparison,
  MonthlyValue,
} from "@/lib/gmb/monthly-performance";

type MetricKey = MonthlyMetricComparison["metric"];

const primaryMetrics = [
  { key: "MAPS_IMPRESSIONS", label: "Maps impressions", icon: MapIcon },
  { key: "SEARCH_IMPRESSIONS", label: "Search impressions", icon: Search },
  { key: "CALL_CLICKS", label: "Call button clicks", icon: Phone },
  { key: "WEBSITE_CLICKS", label: "Website clicks", icon: Globe },
  { key: "BUSINESS_DIRECTION_REQUESTS", label: "Direction requests", icon: MapPin },
] as const;

const deviceMetrics = [
  { key: "BUSINESS_IMPRESSIONS_MOBILE_MAPS", label: "Maps · Mobile" },
  { key: "BUSINESS_IMPRESSIONS_DESKTOP_MAPS", label: "Maps · Desktop" },
  { key: "BUSINESS_IMPRESSIONS_MOBILE_SEARCH", label: "Search · Mobile" },
  { key: "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", label: "Search · Desktop" },
] as const;

const formatNumber = new Intl.NumberFormat("en-IN");
const formatPercent = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2, signDisplay: "exceptZero" });
const monthFormat = new Intl.DateTimeFormat("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });

function isCount(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function validValue(value: MonthlyValue, expectedDays: number): boolean {
  return value.expectedDays === expectedDays && Number.isInteger(value.reportedDays) &&
    value.reportedDays >= 0 && value.reportedDays <= expectedDays &&
    isCount(value.total) && isCount(value.observedTotal) &&
    (value.observedTotal === null) === (value.reportedDays === 0) &&
    (value.reportedDays === expectedDays ? value.total === value.observedTotal : value.total === null);
}

function buildModel(report: MonthlyPerformanceComparison) {
  try {
    const metrics = new Map<MetricKey, MonthlyMetricComparison>();
    const periods = [report.current, report.previous];
    for (const period of periods) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period.month) ||
          !Number.isInteger(period.expectedDays) || period.expectedDays < 28 || period.expectedDays > 31) return null;
    }
    if (!/^locations\/[0-9]{1,100}$/.test(report.locationName) || report.metrics.length !== 9) return null;

    for (const metric of report.metrics) {
      if (metrics.has(metric.metric) ||
          !validValue(metric.current, report.current.expectedDays) ||
          !validValue(metric.previous, report.previous.expectedDays)) return null;
      const current = metric.current.total;
      const previous = metric.previous.total;
      const expectedChange = current === null || previous === null ? null : current - previous;
      const expectedPercent = expectedChange === null || previous === null ? null :
        previous === 0 ? (current === 0 ? 0 : null) :
          Math.round((expectedChange / previous) * 10_000) / 100;
      const expectedTrend = expectedChange === null ? "incomplete" :
        expectedChange === 0 ? "unchanged" :
          expectedChange < 0 ? "decreased" : previous === 0 ? "new_activity" : "increased";
      if (metric.absoluteChange !== expectedChange || metric.percentChange !== expectedPercent ||
          metric.trend !== expectedTrend) return null;
      metrics.set(metric.metric, metric);
    }

    if (![...primaryMetrics, ...deviceMetrics].every(({ key }) => metrics.has(key))) return null;

    return {
      metrics,
      currentLabel: monthFormat.format(new Date(report.current.month + "-01T00:00:00Z")),
      previousLabel: monthFormat.format(new Date(report.previous.month + "-01T00:00:00Z")),
    };
  } catch {
    return null;
  }
}

function ValueLabel({ value }: { value: MonthlyValue }) {
  if (value.total !== null) return <span className="font-semibold tabular-nums">{formatNumber.format(value.total)}</span>;
  if (value.observedTotal === null) return <span className="text-muted-foreground">Unavailable</span>;
  return (
    <span className="text-muted-foreground">
      <span className="font-medium tabular-nums">{formatNumber.format(value.observedTotal)}</span> partial
      <span className="block text-xs">{value.reportedDays}/{value.expectedDays} days reported</span>
    </span>
  );
}

function Trend({ metric }: { metric: MonthlyMetricComparison }) {
  if (metric.trend === "incomplete") return <span className="text-sm font-medium text-muted-foreground">Incomplete data</span>;
  if (metric.trend === "new_activity") return <span className="text-sm font-medium text-primary">New activity</span>;

  const Icon = metric.trend === "increased" ? ArrowUpRight : metric.trend === "decreased" ? ArrowDownRight : Minus;
  const tone = metric.trend === "increased" ? "text-primary" :
    metric.trend === "decreased" ? "text-destructive" : "text-muted-foreground";

  return (
    <span className={"inline-flex items-center gap-1 text-sm font-semibold tabular-nums " + tone}>
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      {metric.percentChange === null ? "—" : formatPercent.format(metric.percentChange) + "%"}
    </span>
  );
}

function MonthBar({ label, value, max, current }: { label: string; value: MonthlyValue; max: number | null; current: boolean }) {
  const width = value.total === null || max === null || max === 0 ? 0 : value.total / max * 100;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-start justify-between gap-x-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <ValueLabel value={value} />
      </div>
      {max !== null && <div className="h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        {value.total !== null && (
          <div className={"h-full rounded-full " + (current ? "bg-primary" : "bg-slate-400")} style={{ width: width + "%" }} />
        )}
      </div>}
    </div>
  );
}

export function GmbMonthlyPerformance({ report }: { report: MonthlyPerformanceComparison }) {
  const headingId = useId();
  const model = useMemo(() => buildModel(report), [report]);

  useEffect(() => {
    if (!model) Sentry.captureException(new Error("Invalid GBP monthly performance report."));
  }, [model]);

  if (!model) {
    return (
      <section className="rounded-xl border bg-card p-4 sm:p-6" aria-labelledby={headingId}>
        <h2 id={headingId} className="text-lg font-semibold">Monthly performance</h2>
        <p role="alert" className="mt-3 rounded-lg bg-muted p-3 text-sm">The report could not be displayed. Refresh the performance data and try again.</p>
      </section>
    );
  }

  const { metrics, currentLabel, previousLabel } = model;
  const incomplete = primaryMetrics.some(({ key }) => metrics.get(key)?.trend === "incomplete");

  return (
    <section className="min-w-0 space-y-5 rounded-xl border bg-card p-4 sm:p-6" aria-labelledby={headingId}>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={headingId} className="text-xl font-semibold tracking-tight">Monthly performance</h2>
          <p className="mt-1 text-sm text-muted-foreground">Google Business Profile · Month-over-month comparison</p>
        </div>
        <div className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium">
          <CalendarDays className="size-4 text-muted-foreground" aria-hidden="true" />
          {currentLabel} vs {previousLabel}
        </div>
      </header>

      {incomplete && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
          Some days are missing from Google. Partial counts are labeled, and growth is hidden until both months are complete.
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {primaryMetrics.map(({ key, label, icon: Icon }) => {
          const metric = metrics.get(key);
          if (!metric) return null;
          const max = metric.current.total === null || metric.previous.total === null
            ? null : Math.max(metric.current.total, metric.previous.total);

          return (
            <article key={key} className="min-w-0 space-y-4 rounded-xl border p-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <span className="rounded-lg bg-accent p-2 text-primary"><Icon className="size-4" aria-hidden="true" /></span>
                <h3>{label}</h3>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0 break-words text-2xl tracking-tight"><ValueLabel value={metric.current} /></div>
                <Trend metric={metric} />
              </div>
              <div className="space-y-3">
                <MonthBar label={previousLabel} value={metric.previous} max={max} current={false} />
                <MonthBar label={currentLabel} value={metric.current} max={max} current />
              </div>
            </article>
          );
        })}
      </div>

      <div className="space-y-3">
        <h3 className="font-semibold">Impressions by device</h3>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[420px] text-left text-sm">
            <thead className="bg-muted/60 text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-3 font-medium">Source</th>
                <th scope="col" className="px-3 py-3 font-medium">{previousLabel}</th>
                <th scope="col" className="px-3 py-3 font-medium">{currentLabel}</th>
                <th scope="col" className="px-3 py-3 font-medium">Change</th>
              </tr>
            </thead>
            <tbody>
              {deviceMetrics.map(({ key, label }) => {
                const metric = metrics.get(key);
                if (!metric) return null;
                return (
                  <tr key={key} className="border-t">
                    <th scope="row" className="px-3 py-3 font-medium">{label}</th>
                    <td className="px-3 py-3"><ValueLabel value={metric.previous} /></td>
                    <td className="px-3 py-3"><ValueLabel value={metric.current} /></td>
                    <td className="px-3 py-3"><Trend metric={metric} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">
        Impressions are summed across devices, not unique people. Call clicks measure taps on the call button, not completed calls. Each pair of bars uses its own metric scale.
      </p>
    </section>
  );
}
