"use client";

import * as Sentry from "@sentry/nextjs";
import { ChartNoAxesCombined, Download, LoaderCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { GmbMonthlyPerformance } from "@/components/gmb-monthly-performance";
import type { MonthlyPerformanceComparison } from "@/lib/gmb/monthly-performance";

type Props = {
  locationName: string;
  locationTitle: string;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onConnectionChanged?: () => void;
};

type ReportResponse = { report: MonthlyPerformanceComparison; fetchedAt: string };
type ReportAction = "generate" | "download";

type ActiveRequest = {
  controller: AbortController;
  release: () => void;
};

const LOCATION = /^locations\/[0-9]{1,100}$/;
const TIMEOUT_MS = 50_000;
const PDF_TIMEOUT_MS = 95_000;
const MAX_PDF_BYTES = 2 * 1024 * 1024;
const MONTH_COUNT = 12;
const monthFormat = new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const fetchedFormat = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" });
const buttonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

const secondaryClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-4 py-2.5 text-sm font-semibold hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

const connectionCodes = new Set(["connection_required", "connection_changed", "reconnect_required", "authorization_failed"]);

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super("Monthly performance request failed.");
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid performance response.");
  return value as Record<string, unknown>;
}

function completedMonths(now: Date) {
  return Array.from({ length: MONTH_COUNT }, (_, index) => {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - index - 1, 1));
    return { value: start.toISOString().slice(0, 7), label: monthFormat.format(start) };
  });
}

function parseResponse(data: unknown, locationName: string, month: string): ReportResponse {
  const root = record(data);
  const report = record(root.report);
  const current = record(report.current);
  const previous = record(report.previous);
  const [year, monthNumber] = month.split("-").map(Number);
  const previousMonth = new Date(Date.UTC(year, monthNumber - 2, 1)).toISOString().slice(0, 7);
  if (report.locationName !== locationName || current.month !== month || previous.month !== previousMonth ||
      !Array.isArray(report.metrics) || report.metrics.length !== 9 ||
      typeof root.fetchedAt !== "string" || root.fetchedAt.length > 40 || !Number.isFinite(Date.parse(root.fetchedAt))) {
    throw new Error("Invalid performance response.");
  }
  return { report: report as unknown as MonthlyPerformanceComparison, fetchedAt: root.fetchedAt };
}

function errorMessage(error: ApiError, action: ReportAction): string {
  if (action === "download" && error.code === "pdf_failed") return "The PDF could not be rendered. Try again.";
  if (action === "download" && error.status === 413) return "The PDF exceeds the export size limit.";
  if (connectionCodes.has(error.code)) return "Your Google connection needs attention. Reconnect your profile and try again.";
  if (error.status === 401) return "Sign in again to generate a report.";
  if (error.status === 404) return "Google performance data is unavailable for this location. Check its permissions and API configuration.";
  if (error.status === 429) return "Request limit reached. Wait a minute and try again.";
  if (error.status === 504) return "Google took too long to respond. Try again.";
  if (error.status === 503) return "Google Business Profile reporting is temporarily unavailable.";
  if (error.status === 400) return "Choose a valid completed month and location.";
  return action === "download" ? "Unable to download the PDF. Please try again." : "Unable to generate the monthly report. Please try again.";
}

async function readPdf(response: Response): Promise<Blob> {
  if (response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/pdf" ||
      Number(response.headers.get("content-length")) > MAX_PDF_BYTES || !response.body) {
    throw new Error("Invalid PDF response.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PDF_BYTES) {
        await reader.cancel();
        throw new Error("PDF response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (bytes.length < 8 || new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-") {
    throw new Error("Invalid PDF response.");
  }

  return new Blob([bytes], { type: "application/pdf" });
}

function savePdf(blob: Blob, locationName: string, month: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  try {
    anchor.href = url;
    anchor.download = "rankpulse-gbp-" + locationName.slice("locations/".length) + "-" + month + ".pdf";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

function ReportControls({ locationName, locationTitle, disabled = false, onBusyChange, onConnectionChanged }: Props) {
  const monthId = useId();
  const headingId = useId();
  const [months] = useState(() => completedMonths(new Date()));
  const [month, setMonth] = useState(months[0].value);
  const [result, setResult] = useState<ReportResponse | null>(null);
  const [pending, setPending] = useState<ReportAction | null>(null);
  const [downloadNotice, setDownloadNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<ActiveRequest | null>(null);
  const validMonth = months.some((option) => option.value === month);

  useEffect(() => {
    return () => {
      const request = active.current;
      active.current = null;
      if (request) {
        request.controller.abort();
        request.release();
      }
    };
  }, []);

  async function execute(action: ReportAction) {
    if (disabled || active.current || !validMonth || !LOCATION.test(locationName) ||
        (action === "download" && (!result || result.report.current.month !== month))) return;
    const controller = new AbortController();
    const request = { controller, release: () => onBusyChange?.(false) };
    active.current = request;
    onBusyChange?.(true);
    setPending(action);
    setError(null);
    setDownloadNotice(false);
    if (action === "generate") setResult(null);
    const timeout = setTimeout(() => controller.abort(), action === "download" ? PDF_TIMEOUT_MS : TIMEOUT_MS);

    try {
      const response = await fetch(action === "download" ? "/api/gmb/performance/pdf" : "/api/gmb/performance", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locationName, month }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let code = "";
        try {
          const data = record(await response.json());
          if (typeof data.code === "string" && data.code.length <= 64) code = data.code;
        } catch {
          code = "";
        }
        throw new ApiError(response.status, code);
      }

      if (action === "download") {
        const pdf = await readPdf(response);
        if (controller.signal.aborted) throw new Error("Monthly report timed out.");
        if (active.current === request) {
          savePdf(pdf, locationName, month);
          setDownloadNotice(true);
        }
      } else {
        const next = parseResponse(await response.json(), locationName, month);
        if (controller.signal.aborted) throw new Error("Monthly report timed out.");
        if (active.current === request) setResult(next);
      }
    } catch (failure) {
      if (active.current !== request) return;
      if (controller.signal.aborted) {
        setError(action === "download" ? "The PDF export timed out. Try again." : "The report took too long to generate. Try again.");
      } else if (failure instanceof ApiError) {
        setError(errorMessage(failure, action));
        if (connectionCodes.has(failure.code)) onConnectionChanged?.();
      } else {
        Sentry.captureException(new Error(action === "download" ? "GBP PDF download failed." : "GBP monthly report could not be loaded."));
        setError(action === "download" ? "Unable to download the PDF. Please try again." : "Unable to generate the monthly report. Please try again.");
      }
    } finally {
      clearTimeout(timeout);
      if (active.current === request) {
        active.current = null;
        setPending(null);
        request.release();
      }
    }
  }

  return (
    <section className="min-w-0 space-y-4 border-t pt-5" aria-labelledby={headingId}>
      <div>
        <h3 id={headingId} className="text-base font-semibold">Monthly report</h3>
        <p className="mt-1 break-words text-sm text-muted-foreground">{locationTitle} · Compare two completed months.</p>
      </div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1 space-y-1.5">
          <label htmlFor={monthId} className="text-sm font-medium">Report month</label>
          <select
            id={monthId}
            value={month}
            disabled={disabled || pending !== null}
            onChange={(event) => {
              setMonth(event.target.value);
              setResult(null);
              setError(null);
              setDownloadNotice(false);
            }}
            className="min-h-11 w-full rounded-lg border bg-card px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
          >
            {months.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </div>
        <button type="button" className={buttonClass} disabled={disabled || pending !== null || !validMonth || !LOCATION.test(locationName)} onClick={() => execute("generate")}>
          {pending === "generate" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <ChartNoAxesCombined className="size-4" aria-hidden="true" />}
          {pending === "generate" ? "Generating report…" : "Generate monthly report"}
        </button>
      </div>
      {pending === "generate" && <p role="status" className="text-sm text-muted-foreground">Retrieving Google performance data…</p>}
      {pending === "download" && <p role="status" className="text-sm text-muted-foreground">Retrieving fresh Google data and preparing the PDF…</p>}
      {downloadNotice && <p role="status" className="text-sm text-primary">PDF prepared. Check your browser downloads.</p>}
      {error && <p role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {result && (
        <div className="space-y-2" aria-live="polite">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Retrieved {fetchedFormat.format(new Date(result.fetchedAt))} IST</p>
            <button type="button" className={secondaryClass} disabled={disabled || pending !== null || !validMonth || !LOCATION.test(locationName)} onClick={() => execute("download")}>
              {pending === "download" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Download className="size-4" aria-hidden="true" />}
              {pending === "download" ? "Preparing PDF…" : "Download PDF"}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">PDF export retrieves fresh data from Google. Values may differ from this preview.</p>
          <GmbMonthlyPerformance report={result.report} />
        </div>
      )}
    </section>
  );
}

export function GmbPerformanceReport(props: Props) {
  return <ReportControls key={props.locationName} {...props} />;
}
