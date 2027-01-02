import { hasPaidApiAccess } from "@/lib/billing/entitlements";
import { aiProviderConfigured } from "@/lib/ai/structured";
import * as Sentry from "@sentry/nextjs";
import { Activity, ArrowLeft, CheckCircle2, Download, FileSearch, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import type { IssueSeverity } from "@/lib/audit/seo";
import { IssueFixActions } from "@/components/issue-fix-actions";

export const metadata: Metadata = {
  title: "Website audit report | RankPulse",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

type AuditRow = {
  id: string;
  score: number | null;
  data: unknown;
  created_at: string;
  sites: { url: string };
};

type ReportIssue = {
  severity: IssueSeverity;
  type: string;
  url: string;
  fix: string;
  evidence: string;
  source: "SEO" | "AEO" | "GEO" | "AI";
};

const severities = ["critical", "high", "medium", "low"] as const;
const severityStyles: Record<IssueSeverity, string> = {
  critical: "bg-red-100 text-red-800",
  high: "bg-orange-100 text-orange-800",
  medium: "bg-amber-100 text-amber-800",
  low: "bg-muted text-muted-foreground",
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown, limit = 2000): string {
  return typeof value === "string" ? value.slice(0, limit) : "";
}

function score(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
    ? value : null;
}

function severity(value: unknown): value is IssueSeverity {
  return severities.some((item) => item === value);
}

function issues(value: unknown, source: ReportIssue["source"]): ReportIssue[] {
  return list(value).slice(0, 500).flatMap((item) => {
    const data = record(item);
    const type = text(data.type, 100);
    const url = text(data.url);
    const fix = text(data.fix);
    if (!severity(data.severity) || !type || !url || !fix) return [];
    return [{
      severity: data.severity,
      type,
      url,
      fix,
      evidence: text(data.evidence),
      source: source === "AEO" && type.startsWith("geo_") ? "GEO" : source,
    }];
  });
}

function reportData(value: unknown) {
  const data = record(value);
  const analysis = record(data.analysis);
  const hasAnalysis = analysis.version === 1;
  const seo = hasAnalysis ? record(analysis.seo) : {};
  const readiness = hasAnalysis ? record(analysis.readiness) : {};
  const gemini = hasAnalysis ? record(analysis.gemini) : {};
  const pages = list(data.pages).slice(0, 10).map((item) => {
    const page = record(item);
    return {
      url: text(page.finalUrl) || text(page.requestedUrl),
      scanned: page.data !== null && typeof page.data === "object" && !Array.isArray(page.data) && page.rendering !== "partial",
      partial: page.rendering === "partial",
      renderingNote: text(page.renderingNote, 500),
      status: typeof page.status === "number" ? page.status : null,
      error: text(page.error, 500),
    };
  });
  const findings = [
    ...issues(seo.issues, "SEO"),
    ...issues(readiness.issues, "AEO"),
    ...(gemini.status === "completed" ? issues(gemini.issues, "AI") : []),
  ].sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity));
  return {
    hasAnalysis,
    seo: score(seo.score),
    aeo: score(readiness.aeoScore),
    geo: score(readiness.geoScore),
    aiStatus: gemini.status === "completed" ? "completed" : gemini.status === "failed" ? "failed" : "skipped",
    aiSource: gemini.source === "groq" ? "Groq" : "Gemini",
    pages,
    findings,
  };
}

async function loadAudit(id: string) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return { status: "unauthenticated" } as const;

    const { data, error } = await supabase
      .from("audits")
      .select("id, score, data, created_at, sites!inner(url)")
      .eq("id", id)
      .maybeSingle<AuditRow>();

    if (error) throw error;
    if (!data) return { status: "missing" } as const;
    return { status: "ready", audit: data, report: reportData(data.data), paidApiAccess: await hasPaidApiAccess(supabase, user.id) } as const;
  } catch {
    Sentry.captureException(new Error("Audit report could not be loaded."));
    return { status: "error" } as const;
  }
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Asia/Kolkata",
    }).format(date) + " IST"
    : "Date unavailable";
}

function ScoreCard({ label, value, description }: { label: string; value: number | null; description: string }) {
  return (
    <article className="rounded-xl border bg-card p-5 shadow-sm">
      <h2 className="text-sm font-semibold text-muted-foreground">{label}</h2>
      <div className="mt-4 flex items-baseline gap-1">
        <span className="text-4xl font-semibold tracking-tight tabular-nums">{value ?? "—"}</span>
        {value !== null && <span className="text-sm text-muted-foreground">/100</span>}
      </div>
      {value !== null && (
        <div className="mt-4 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
          <div className={`h-full rounded-full ${value >= 80 ? "bg-primary" : value >= 50 ? "bg-amber-500" : "bg-destructive"}`} style={{ width: `${value}%` }} />
        </div>
      )}
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{value === null ? "Not available. " : ""}{description}</p>
    </article>
  );
}

export default async function AuditReport({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ severity?: string | string[] }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const selected = severity(query.severity) ? query.severity : "all";
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) redirect("/login?error=configuration");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) notFound();
  const result = await loadAudit(id);
  if (result.status === "unauthenticated") redirect("/login");
  if (result.status === "missing") notFound();
  const aiFixEnabled = result.status === "ready" && result.paidApiAccess && aiProviderConfigured();

  return (
    <main className="min-h-screen">
      <header className="border-b bg-card">
        <nav aria-label="Report navigation" className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-8">
          <Link href="/" className="flex items-center gap-2 text-xl font-semibold"><Activity className="size-6 text-primary" aria-hidden="true" />RankPulse</Link>
          <Link href="/dashboard" className="inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium hover:bg-muted"><ArrowLeft className="size-4" aria-hidden="true" /> Dashboard</Link>
        </nav>
      </header>
      <div className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-8">
        {result.status === "error" ? (
          <section role="alert" className="rounded-xl border bg-card p-6">
            <h1 className="text-xl font-semibold">Report unavailable</h1>
            <p className="mt-2 text-sm text-muted-foreground">Your report could not be loaded. Please try again later.</p>
          </section>
        ) : (() => {
          const { audit, report } = result;
          const filtered = report.findings.filter((issue) => selected === "all" || issue.severity === selected);
          const scanned = report.pages.filter((page) => page.scanned).length;
          return (
            <>
              <section className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium text-primary"><FileSearch className="size-4" aria-hidden="true" /> Website audit</p>
                  <h1 className="mt-2 text-3xl font-semibold tracking-tight">Audit report</h1>
                  <p className="mt-2 break-all text-sm font-medium">{audit.sites.url}</p>
                  <p className="mt-2 text-xs text-muted-foreground"><time dateTime={audit.created_at}>{formatDate(audit.created_at)}</time></p>
                </div>
                <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto sm:justify-end">
                  <span className="inline-flex items-center gap-2 rounded-full bg-accent px-3 py-2 text-xs font-medium text-accent-foreground"><ShieldCheck className="size-4" aria-hidden="true" /> Private report</span>
                  <a href={`/api/reports/${id}/pdf`} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary sm:w-auto" aria-describedby="pdf-download-help">
                    <Download className="size-4" aria-hidden="true" /> Download PDF
                  </a>
                  <p id="pdf-download-help" className="w-full text-xs text-muted-foreground sm:text-right">Exports the full report, including all severities.</p>
                </div>
              </section>
              {!report.hasAnalysis && <p role="status" className="rounded-xl border bg-card p-4 text-sm">This older audit has no saved analysis. Run a new audit from your dashboard to get scores and recommendations.</p>}
              <section aria-label="Audit scores" className="grid gap-4 sm:grid-cols-3">
                <ScoreCard label="SEO score" value={report.seo ?? score(audit.score)} description="On-page technical SEO checks" />
                <ScoreCard label="AEO score" value={report.aeo} description="Answer clarity and structure signals" />
                <ScoreCard label="GEO score" value={report.geo} description="Evidence and content credibility signals" />
              </section>
              <p className="text-xs leading-relaxed text-muted-foreground">Scores are based on captured pages and diagnostic signals, not Google rankings or verified AI citations. Pages with incomplete JavaScript rendering are excluded from scoring.</p>
              <section className="rounded-xl border bg-card p-4 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-lg font-semibold">Issues and recommended fixes</h2>
                  <span className="text-sm text-muted-foreground">{filtered.length} of {report.findings.length} findings</span>
                </div>
                <nav aria-label="Filter findings by severity" className="mt-4 flex flex-wrap gap-2">
                  {(["all", ...severities] as const).map((filter) => (
                    <Link key={filter} href={filter === "all" ? `/report/${id}` : `/report/${id}?severity=${filter}`} aria-current={selected === filter ? "page" : undefined} className={`rounded-lg border px-3 py-2 text-sm font-medium capitalize ${selected === filter ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted"}`}>
                      {filter === "all" ? "All" : filter} ({filter === "all" ? report.findings.length : report.findings.filter((issue) => issue.severity === filter).length})
                    </Link>
                  ))}
                </nav>
                <p className="mt-3 text-xs text-muted-foreground">{report.aiStatus === "completed" ? `Includes optional ${report.aiSource} suggestions. Review AI advice before applying.` : report.aiStatus === "failed" ? "AI suggestions are unavailable; standard checks are shown." : "Standard checks shown. AI suggestions were not generated."}</p>
                {filtered.length > 0 && !aiFixEnabled && <p className="mt-2 text-xs text-muted-foreground">An active subscription and configured AI provider are needed for AI drafts. Standard fix templates and recommendations remain available.</p>}
                {filtered.length === 0 ? (
                  <div className="mt-5 flex items-start gap-2 rounded-lg bg-muted p-4 text-sm"><CheckCircle2 className="size-5 shrink-0 text-primary" aria-hidden="true" />{report.hasAnalysis ? "No findings for this filter." : "No saved findings for this audit."}</div>
                ) : (
                  <ul className="mt-4 divide-y">
                    {filtered.map((issue, index) => (
                      <li key={`${id}-${issue.source}-${issue.type}-${issue.url}-${index}`} className="grid gap-3 py-4 sm:grid-cols-[7rem_minmax(0,1fr)]">
                        <div className="flex flex-wrap items-start gap-2 sm:flex-col">
                          <span className={`rounded-full px-2.5 py-1 text-xs font-semibold capitalize ${severityStyles[issue.severity]}`}>{issue.severity}</span>
                          <span className="px-1 py-1 text-xs font-medium text-muted-foreground">{issue.source}</span>
                        </div>
                        <div className="min-w-0">
                          <h3 className="break-words text-sm font-semibold capitalize">{issue.type.replaceAll("_", " ")}</h3>
                          <p className="mt-1 break-all text-xs text-muted-foreground">{issue.url}</p>
                          {issue.evidence && <p className="mt-2 break-words text-sm text-muted-foreground">{issue.evidence}</p>}
                          <p className="mt-2 break-words text-sm leading-relaxed"><strong className="font-semibold">Recommended fix: </strong>{issue.fix}</p>
                          <IssueFixActions
                            auditId={id}
                            source={issue.source}
                            type={issue.type}
                            url={issue.url}
                            recommendation={issue.fix}
                            enabled={report.hasAnalysis}
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className="rounded-xl border bg-card p-4 sm:p-6">
                <h2 className="text-lg font-semibold">Crawl coverage</h2>
                <p className="mt-2 text-sm text-muted-foreground">{scanned} of {report.pages.length} attempted pages reliably scanned.</p>
                <ul className="mt-4 divide-y">
                  {report.pages.map((page, index) => (
                    <li key={index} className="flex flex-wrap items-start justify-between gap-2 py-3 text-sm">
                      <div className="min-w-0 flex-1 basis-40">
                        <p className="break-all font-medium">{page.url || "Unknown page"}</p>
                        {page.error && <p className="mt-1 break-words text-xs text-muted-foreground">{page.error}</p>}
                        {page.renderingNote && <p className="mt-1 break-words text-xs text-muted-foreground">{page.renderingNote}</p>}
                      </div>
                      <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${page.scanned ? "bg-accent text-accent-foreground" : "bg-muted text-muted-foreground"}`}>{page.partial ? "Partial · not scored" : page.scanned ? "Scanned" : "Not scanned"}{page.status !== null ? ` · HTTP ${page.status}` : ""}</span>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          );
        })()}
      </div>
    </main>
  );
}
