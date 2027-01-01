import "server-only";
import * as Sentry from "@sentry/nextjs";
import type { Browser } from "playwright";
import {
  monthlyPeriods,
  type MonthlyMetricComparison,
  type MonthlyPerformanceComparison,
  type MonthlyPeriod,
  type MonthlyValue,
} from "./monthly-performance";

const MAX_PDF_BYTES = 2 * 1024 * 1024;
const MAX_NAME_LENGTH = 512;

const primary = [
  ["MAPS_IMPRESSIONS", "Maps impressions"],
  ["SEARCH_IMPRESSIONS", "Search impressions"],
  ["CALL_CLICKS", "Call button clicks"],
  ["WEBSITE_CLICKS", "Website clicks"],
  ["BUSINESS_DIRECTION_REQUESTS", "Direction requests"],
] as const;

const devices = [
  ["BUSINESS_IMPRESSIONS_MOBILE_MAPS", "Maps - mobile"],
  ["BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "Maps - desktop"],
  ["BUSINESS_IMPRESSIONS_MOBILE_SEARCH", "Search - mobile"],
  ["BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "Search - desktop"],
] as const;

type Metric = MonthlyMetricComparison["metric"];

export interface MonthlyPdfOptions {
  fetchedAt: string;
  businessTitle?: string;
}

export class MonthlyPerformancePdfError extends Error {
  constructor(readonly code: "invalid_report" | "busy" | "render_failed" | "too_large") {
    super("Monthly performance PDF: " + code);
    this.name = "MonthlyPerformancePdfError";
  }
}

const numberFormat = new Intl.NumberFormat("en-IN");
const percentFormat = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2, signDisplay: "exceptZero" });
const monthFormat = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const timeFormat = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });

let exporting = false;

function escape(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character);
}

function validCount(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function validValue(value: MonthlyValue, expectedDays: number): boolean {
  return Number.isInteger(value.reportedDays) &&
    value.reportedDays >= 0 && value.reportedDays <= expectedDays &&
    value.expectedDays === expectedDays && validCount(value.total) && validCount(value.observedTotal) &&
    (value.observedTotal === null) === (value.reportedDays === 0) &&
    (value.reportedDays === expectedDays ? value.total === value.observedTotal : value.total === null);
}

function matchesPeriod(actual: MonthlyPeriod, expected: MonthlyPeriod): boolean {
  return actual.month === expected.month && actual.startDate === expected.startDate &&
    actual.endDate === expected.endDate && actual.expectedDays === expected.expectedDays;
}

function validatedMetrics(report: MonthlyPerformanceComparison): Map<Metric, MonthlyMetricComparison> {
  if (!/^locations\/[0-9]{1,100}$/.test(report.locationName)) throw new Error("Invalid report.");
  const periods = monthlyPeriods(report.current.month);
  if (!matchesPeriod(report.current, periods.current) || !matchesPeriod(report.previous, periods.previous) ||
      !Array.isArray(report.metrics) || report.metrics.length !== 9) throw new Error("Invalid report.");

  const known = new Set<Metric>([...primary, ...devices].map(([key]) => key));
  const metrics = new Map<Metric, MonthlyMetricComparison>();

  for (const metric of report.metrics) {
    if (!known.has(metric.metric) || metrics.has(metric.metric) ||
        !validValue(metric.current, periods.current.expectedDays) ||
        !validValue(metric.previous, periods.previous.expectedDays)) throw new Error("Invalid report.");

    const current = metric.current.total;
    const previous = metric.previous.total;
    const change = current === null || previous === null ? null : current - previous;
    const percent = change === null || previous === null ? null :
      previous === 0 ? (current === 0 ? 0 : null) : Math.round(change / previous * 10_000) / 100;
    const trend = change === null ? "incomplete" : change === 0 ? "unchanged" :
      change < 0 ? "decreased" : previous === 0 ? "new_activity" : "increased";
    if (metric.absoluteChange !== change || metric.percentChange !== percent || metric.trend !== trend) {
      throw new Error("Invalid report.");
    }
    metrics.set(metric.metric, metric);
  }

  return metrics;
}

function count(value: MonthlyValue): string {
  if (value.total !== null) return '<strong>' + numberFormat.format(value.total) + '</strong>';
  if (value.observedTotal === null) return '<span class="muted">Unavailable</span>';
  return '<strong>' + numberFormat.format(value.observedTotal) + '</strong><small>Partial (' +
    value.reportedDays + '/' + value.expectedDays + ' days)</small>';
}

function growth(metric: MonthlyMetricComparison): string {
  if (metric.trend === "incomplete") return '<span class="muted">Incomplete</span>';
  if (metric.trend === "new_activity") return '<span class="positive">New activity</span>';
  const tone = metric.trend === "increased" ? "positive" :
    metric.trend === "decreased" ? "negative" : "muted";
  return '<span class="' + tone + '">' +
    (metric.percentChange === null ? "Unavailable" : percentFormat.format(metric.percentChange) + "%") + '</span>';
}

function row(name: string, metric: MonthlyMetricComparison): string {
  return '<tr><th scope="row">' + escape(name) + '</th><td>' + count(metric.previous) +
    '</td><td>' + count(metric.current) + '</td><td>' + growth(metric) + '</td></tr>';
}

export function monthlyPerformanceReportHtml(report: MonthlyPerformanceComparison, options: MonthlyPdfOptions): string {
  try {
    const metrics = validatedMetrics(report);
    if (typeof options.fetchedAt !== "string" || options.fetchedAt.length > 40 ||
        !Number.isFinite(Date.parse(options.fetchedAt))) throw new Error("Invalid timestamp.");
    if (options.businessTitle !== undefined &&
        (typeof options.businessTitle !== "string" || options.businessTitle.length > MAX_NAME_LENGTH)) {
      throw new Error("Invalid business title.");
    }

    const title = escape(options.businessTitle?.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").trim() || report.locationName);
    const current = escape(monthFormat.format(new Date(report.current.startDate + "T00:00:00Z")));
    const previous = escape(monthFormat.format(new Date(report.previous.startDate + "T00:00:00Z")));
    const fetched = escape(timeFormat.format(new Date(options.fetchedAt)));
    const rows = (entries: readonly (readonly [Metric, string])[]) => entries.map(([key, label]) => {
      const metric = metrics.get(key);
      if (!metric) throw new Error("Missing metric.");
      return row(label, metric);
    }).join("");
    const table = (body: string) => '<table><thead><tr><th scope="col">Metric</th><th scope="col">' +
      previous + '</th><th scope="col">' + current + '</th><th scope="col">Change</th></tr></thead><tbody>' +
      body + '</tbody></table>';
    const incomplete = [...metrics.values()].some((metric) => metric.trend === "incomplete");

    return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
      '<title>RankPulse monthly performance report</title><style>' +
      '@page{size:A4}*{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif;color:#142033;font-size:11px;line-height:1.45;overflow-wrap:anywhere}' +
      'header{border-bottom:2px solid #176b5b;padding-bottom:12px;margin-bottom:14px}.brand{font-size:18px;font-weight:700;color:#176b5b}' +
      'h1{font-size:25px;margin:8px 0 4px;line-height:1.2}h2{font-size:15px;margin:17px 0 7px;break-after:avoid}p{margin:4px 0}' +
      '.business{font-weight:700;font-size:14px}.muted,small{color:#526377}small{display:block;font-size:9px}.positive{color:#176b5b;font-weight:700}.negative{color:#b42318;font-weight:700}' +
      '.notice{padding:8px 10px;margin:10px 0;background:#fff7df;border:1px solid #ecd39a;color:#754c08;border-radius:6px}' +
      'table{border-collapse:collapse;width:100%;table-layout:fixed}thead{display:table-header-group}tr{break-inside:avoid}th,td{text-align:left;vertical-align:top;border-bottom:1px solid #dce4e9;padding:7px 8px}' +
      'thead th{font-size:10px;background:#edf2f4}thead th:first-child{width:33%}thead th:last-child{width:19%}tbody th{font-weight:500}td{font-variant-numeric:tabular-nums}' +
      '.notes{margin-top:14px;font-size:10px;color:#526377;break-inside:avoid}</style></head><body>' +
      '<header><div class="brand">RankPulse</div><h1>Google Business Profile performance</h1>' +
      '<p class="business">' + title + '</p><p class="muted">Location: ' + escape(report.locationName) +
      ' | Retrieved ' + fetched + ' IST</p><p>' + current + ' compared with ' + previous + '</p></header>' +
      (incomplete ? '<p class="notice">Some Google data is missing. Partial counts show reported days only; growth is not calculated where either month is incomplete.</p>' : '') +
      '<h2>Monthly comparison</h2>' + table(rows(primary)) +
      '<h2>Impressions by device</h2>' + table(rows(devices)) +
      '<div class="notes"><p>Source: Google Business Profile Performance API. Impressions are summed across devices and are not unique people. Call button clicks are not completed calls.</p>' +
      '<p>Change compares full calendar-month totals. New activity means the previous total was zero. This report does not measure search ranking.</p>' +
      '<p>Private report - share only with authorized recipients.</p></div></body></html>';
  } catch {
    throw new MonthlyPerformancePdfError("invalid_report");
  }
}

export async function generateMonthlyPerformancePdf(
  report: MonthlyPerformanceComparison,
  options: MonthlyPdfOptions,
): Promise<Uint8Array> {
  const html = monthlyPerformanceReportHtml(report, options);
  if (exporting) throw new MonthlyPerformancePdfError("busy");
  exporting = true;

  let browser: Browser | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: 10_000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    const context = await browser.newContext({
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.route("**/*", (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 8000 });
    const pdf = await Promise.race([
      page.pdf({
        format: "A4",
        preferCSSPageSize: true,
        printBackground: true,
        margin: { top: "14mm", right: "14mm", bottom: "17mm", left: "14mm" },
        displayHeaderFooter: true,
        headerTemplate: "<div></div>",
        footerTemplate: '<div style="width:100%;padding:0 14mm;font-size:9px;color:#526377;text-align:right">RankPulse - <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("PDF timeout.")), 10_000);
      }),
    ]);
    if (pdf.byteLength > MAX_PDF_BYTES) throw new MonthlyPerformancePdfError("too_large");
    if (pdf.byteLength < 8 || pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
      throw new MonthlyPerformancePdfError("render_failed");
    }
    return new Uint8Array(pdf);
  } catch (error) {
    if (error instanceof MonthlyPerformancePdfError) throw error;
    Sentry.captureException(new Error("GBP monthly PDF generation failed."));
    throw new MonthlyPerformancePdfError("render_failed");
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await browser?.close();
    } catch {
      Sentry.captureException(new Error("GBP monthly PDF renderer could not be closed."));
    } finally {
      exporting = false;
    }
  }
}
