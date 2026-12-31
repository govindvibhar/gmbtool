"use client";

import * as Sentry from "@sentry/nextjs";
import { CheckCircle2, Globe, LoaderCircle, ScanSearch } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";

interface WebsiteAuditFormProps {
  enabled: boolean;
}

interface AuditSuccess {
  auditId: string;
  scannedPages: number | null;
  attemptedPages: number | null;
}

function normalizeWebsite(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  try {
    const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const url = new URL(candidate);

    if (
      !["http:", "https:"].includes(url.protocol) ||
      !url.hostname.includes(".") ||
      url.username ||
      url.password ||
      url.port
    ) {
      return null;
    }

    url.hash = "";
    return url.href.length <= 2048 ? url.href : null;
  } catch {
    return null;
  }
}

function parseSuccess(value: unknown): AuditSuccess | null {
  if (
    typeof value !== "object" ||
    value === null ||
    !("auditId" in value) ||
    typeof value.auditId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      value.auditId,
    ) ||
    !("status" in value) ||
    value.status !== "completed"
  ) {
    return null;
  }

  const count = (number: unknown): number | null =>
    typeof number === "number" &&
    Number.isInteger(number) &&
    number >= 0 &&
    number <= 10
      ? number
      : null;

  const scannedPages = count("scannedPages" in value ? value.scannedPages : null);
  const attemptedPages = count(
    "attemptedPages" in value ? value.attemptedPages : null,
  );

  return {
    auditId: value.auditId,
    scannedPages,
    attemptedPages:
      attemptedPages !== null &&
      scannedPages !== null &&
      attemptedPages >= scannedPages
        ? attemptedPages
        : null,
  };
}

export function WebsiteAuditForm({ enabled }: WebsiteAuditFormProps) {
  const router = useRouter();
  const inputId = useId();
  const helpId = useId();
  const feedbackId = useId();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AuditSuccess | null>(null);

  async function startAudit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!enabled || inFlight.current) return;

    setError(null);
    setResult(null);

    const form = new FormData(event.currentTarget);
    const input = form.get("url");
    const url = typeof input === "string" ? normalizeWebsite(input) : null;

    if (!url) {
      setError("Enter a valid website address, such as example.com.");
      return;
    }

    inFlight.current = true;
    setPending(true);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 125000);

    try {
      const response = await fetch("/api/audits", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
        cache: "no-store",
        signal: controller.signal,
      });

      if (response.status === 401) {
        router.push("/login");
        return;
      }

      let data: unknown;

      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (!response.ok) {
        const message =
          typeof data === "object" &&
          data !== null &&
          "error" in data &&
          typeof data.error === "string" &&
          data.error.length > 0 &&
          data.error.length <= 300
            ? data.error
            : "The website audit could not be completed. Please try again later.";

        setError(message);
        return;
      }

      const completed = parseSuccess(data);

      if (!completed) {
        throw new Error("Invalid website audit response.");
      }

      setResult(completed);
      router.refresh();
    } catch {
      if (controller.signal.aborted) {
        setError(
          "The request timed out. Your audit may still be running. Check your dashboard before retrying.",
        );
      } else {
        Sentry.captureException(new Error("Website audit request failed."));
        setError(
          "Unable to complete the website audit request. Please try again later.",
        );
      }
    } finally {
      window.clearTimeout(timeout);
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <section className="rounded-xl border bg-card p-5 sm:p-6">
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-primary">
          <ScanSearch className="size-5" aria-hidden="true" />
        </div>
        <div>
          <h2 className="text-lg font-semibold">Website audit</h2>
          <p id={helpId} className="mt-1 text-sm text-muted-foreground">
            Scan up to 10 public pages for SEO issues.
          </p>
        </div>
      </div>

      <form
        onSubmit={startAudit}
        noValidate
        aria-busy={pending}
        className="mt-5 space-y-3"
      >
        <label htmlFor={inputId} className="block text-sm font-medium">
          Website URL
        </label>
        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Globe
              className="pointer-events-none absolute left-3 top-3.5 size-5 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              id={inputId}
              name="url"
              type="text"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={2048}
              placeholder="example.com"
              disabled={!enabled || pending}
              aria-describedby={error ? `${helpId} ${feedbackId}` : helpId}
              className="min-h-12 w-full rounded-lg border bg-background py-3 pl-10 pr-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            />
          </div>
          <button
            type="submit"
            disabled={!enabled || pending}
            className="inline-flex min-h-12 w-full shrink-0 items-center justify-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            {pending ? (
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <ScanSearch className="size-4" aria-hidden="true" />
            )}
            {pending ? "Scanning website…" : "Start audit"}
          </button>
        </div>
      </form>

      {!enabled && (
        <p className="mt-3 text-sm text-muted-foreground">
          Website audits are not available yet.
        </p>
      )}

      {pending && (
        <div role="status" className="mt-4 rounded-lg bg-muted p-3 text-sm text-muted-foreground">
          Checking the website. This may take up to 90 seconds.
        </div>
      )}

      {error && (
        <p
          id={feedbackId}
          role="alert"
          className="mt-4 break-words rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}

      {result && (
        <div
          role="status"
          className="mt-4 flex items-start gap-3 rounded-lg border bg-accent p-4 text-accent-foreground"
        >
          <CheckCircle2 className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <div>
            <p className="text-sm font-semibold">Audit data saved</p>
            {result.scannedPages !== null && (
              <p className="mt-1 text-sm">
                {result.scannedPages} page{result.scannedPages === 1 ? "" : "s"} scanned
                {result.attemptedPages !== null &&
                result.attemptedPages !== result.scannedPages
                  ? ` of ${result.attemptedPages} attempted`
                  : ""}.
              </p>
            )}
            <p className="mt-1 text-sm">SEO scoring will appear after analysis.</p>
          </div>
        </div>
      )}
    </section>
  );
}
