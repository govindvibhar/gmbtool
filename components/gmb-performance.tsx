"use client";

import { useId, useRef, useState } from "react";
import type { GmbPerformanceReport, PerformanceDays, PerformanceMetric } from "@/lib/gmb/performance-data";
import { BarChart3, LoaderCircle } from "lucide-react";

const labels: Record<PerformanceMetric, string> = {
  CALL_CLICKS: "Call button clicks",
  BUSINESS_DIRECTION_REQUESTS: "Direction requests",
  WEBSITE_CLICKS: "Website clicks",
};
const keys = Object.keys(labels) as PerformanceMetric[];

function parse(value: unknown, locationName: string, days: PerformanceDays): GmbPerformanceReport {
  const root = value as { locationName?: unknown; performance?: GmbPerformanceReport };
  const report = root?.performance;
  if (root?.locationName !== locationName || !report || report.range?.days !== days ||
      !/^\d{4}-\d{2}-\d{2}$/.test(report.range.start) || !/^\d{4}-\d{2}-\d{2}$/.test(report.range.end) ||
      !Array.isArray(report.series) || report.series.length !== keys.length) throw new Error("Invalid report.");
  for (const metric of keys) {
    const series = report.series.find((item) => item?.metric === metric);
    if (!series || !Array.isArray(series.points) || series.points.length !== days ||
        !Number.isInteger(series.reportedDays) || series.reportedDays < 0 || series.reportedDays > days ||
        [series.total, series.reportedSubtotal].some((n) => n !== null && (!Number.isSafeInteger(n) || n < 0)) ||
        series.points.some((point) => !/^\d{4}-\d{2}-\d{2}$/.test(point.date) ||
          point.value !== null && (!Number.isSafeInteger(point.value) || point.value < 0))) throw new Error("Invalid report.");
  }
  return report;
}

export function GmbPerformance({ locationName }: { locationName: string }) {
  const inputId = useId();
  const [days, setDays] = useState<PerformanceDays>(30);
  const [report, setReport] = useState<GmbPerformanceReport | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(false);

  async function load() {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    setReport(null);
    try {
      const response = await fetch("/api/gmb/performance/range", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locationName, days }), signal: AbortSignal.timeout(32000),
      });
      if (!response.ok) {
        setError(response.status === 503 ? "Performance statistics are not enabled or configured yet." :
          response.status === 404 ? "Performance statistics are not available for this connected location." :
          response.status === 429 ? "Please wait before requesting another report." :
          "Couldn't load Google statistics. Check your Google connection and try again.");
        return;
      }
      setReport(parse(await response.json(), locationName, days));
    } catch {
      setError("Couldn't confirm the performance report. Try again.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return (
    <section aria-label="Google profile performance" className="space-y-4 border-t pt-5">
      <h3 className="flex items-center gap-2 text-base font-semibold"><BarChart3 className="size-5" aria-hidden="true" /> Google profile performance</h3>
      <p className="text-sm text-muted-foreground">View Google-reported engagement for this authorized location. Calls are call-button clicks, not completed calls. No ranking or conversion claims.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label htmlFor={inputId} className="grid gap-1 text-sm font-medium">Reporting period
          <select id={inputId} value={days} disabled={busy} className="min-h-11 rounded-lg border bg-card px-3" onChange={(event) => { const selected = Number(event.target.value); if (selected === 7 || selected === 30 || selected === 90) { setDays(selected); setReport(null); } }}>
            <option value={7}>Last 7 completed days</option><option value={30}>Last 30 completed days</option><option value={90}>Last 90 completed days</option>
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => void load()} className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground disabled:opacity-50">
          {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />} Load performance report
        </button>
      </div>
      {error && <p role="alert" className="rounded-lg bg-muted p-3 text-sm">{error}</p>}
      {report && <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{report.range.start} to {report.range.end} inclusive (ending yesterday UTC). Google data can be delayed; missing dates remain unavailable.</p>
        <div className="grid gap-3 sm:grid-cols-3">
          {report.series.map((series) => <article key={series.metric} className="rounded-xl border bg-background p-4">
            <h4 className="text-sm font-medium">{labels[series.metric]}</h4>
            <p className="mt-2 text-3xl font-semibold tabular-nums">{series.total === null ? "—" : series.total.toLocaleString("en-IN")}</p>
            {series.total === null && <p className="text-xs text-muted-foreground">{series.reportedSubtotal === null ? "Unavailable" : `${series.reportedSubtotal.toLocaleString("en-IN")} reported (partial period)`}</p>}
            <p className="mt-2 text-xs text-muted-foreground">{series.reportedDays} of {days} dates reported</p>
          </article>)}
        </div>
        <details className="rounded-lg border p-3">
          <summary className="cursor-pointer text-sm font-medium">View daily breakdown</summary>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[480px] text-left text-sm"><thead><tr><th scope="col" className="p-2">Date</th>{report.series.map((s) => <th scope="col" className="p-2" key={s.metric}>{labels[s.metric]}</th>)}</tr></thead>
              <tbody>{report.series[0].points.map((point, index) => <tr key={point.date} className="border-t"><th scope="row" className="p-2 font-normal">{point.date}</th>{report.series.map((s) => <td key={s.metric} className="p-2 tabular-nums">{s.points[index].value ?? "Unavailable"}</td>)}</tr>)}</tbody>
            </table>
          </div>
        </details>
      </div>}
    </section>
  );
}
