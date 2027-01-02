import * as Sentry from "@sentry/nextjs";
import { Activity, ArrowRight, CheckCircle2, Clock3, FileSearch, Globe, LogOut, Settings, ShieldCheck, XCircle } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { logout } from "@/app/auth/actions";
import { WebsiteAuditForm } from "@/components/website-audit-form";
import { GmbDashboard } from "@/components/gmb-dashboard";

export const metadata: Metadata = { title: "Dashboard | RankPulse", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

type Workspace = { id: string; name: string };
type GmbConnectionStatus = "connected" | "disconnected" | "reconnect_required" | "unavailable";
type GmbConnectionMetadata = { status: string; connected_at: string | null };

const gmbCallbackStatuses = new Set([
  "connected", "already_connected", "connection_changed", "denied", "expired", "invalid_request",
  "sign_in_required", "workspace_required", "unavailable", "permission_required", "retry", "failed",
]);
type Site = { id: string; url: string };
type AuditSummary = { id: string; score: number | null; aeo_score: unknown; geo_score: unknown };
type AuditJob = {
  id: string;
  url: string;
  status: "running" | "completed" | "failed";
  started_at: string;
  lease_expires_at: string;
  finished_at: string | null;
  error: string | null;
  audit: AuditSummary | null;
};

function displayAuditStatus(job: AuditJob): "running" | "completed" | "failed" | "expired" {
  return job.status === "running" && Date.parse(job.lease_expires_at) <= Date.now()
    ? "expired"
    : job.status;
}

const auditStatus = {
  running: {
    label: "Running",
    icon: Clock3,
    style: "bg-amber-50 text-amber-800",
  },
  completed: {
    label: "Completed",
    icon: CheckCircle2,
    style: "bg-accent text-accent-foreground",
  },
  failed: {
    label: "Failed",
    icon: XCircle,
    style: "bg-destructive/10 text-destructive",
  },
  expired: {
    label: "Expired",
    icon: Clock3,
    style: "bg-muted text-muted-foreground",
  },
} as const;

function formatAuditDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Kolkata",
  }).format(date) + " IST";
}

function validScore(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
}

function ScoreCard({ label, value }: { label: string; value: unknown }) {
  const result = validScore(value);
  return (
    <article className="rounded-xl border bg-card p-5">
      <h3 className="text-sm font-medium text-muted-foreground">{label}</h3>
      <p className="mt-3 flex items-baseline gap-1"><span className="text-3xl font-semibold tabular-nums">{result ?? "—"}</span>{result !== null && <span className="text-sm text-muted-foreground">/100</span>}</p>
      {result === null ? <p className="mt-3 text-xs text-muted-foreground">Not available</p> : (
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={result}>
          <div className={`h-full rounded-full ${result >= 80 ? "bg-primary" : result >= 50 ? "bg-amber-500" : "bg-destructive"}`} style={{ width: `${result}%` }} />
        </div>
      )}
    </article>
  );
}

async function loadDashboard() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return { status: "unauthenticated" } as const;

    const { error: createError } = await supabase.from("workspaces").upsert({ owner_id: user.id, name: "My workspace" }, { onConflict: "owner_id", ignoreDuplicates: true });
    if (createError) throw createError;

    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id, name").eq("owner_id", user.id).single<Workspace>();
    if (workspaceError || !workspace) throw workspaceError ?? new Error("Workspace not found");

    const { data: sites, error: sitesError } = await supabase.from("sites").select("id, url").eq("workspace_id", workspace.id).order("created_at", { ascending: false }).returns<Site[]>();
    if (sitesError) throw sitesError;

    const crawlerEnabled = process.env.CRAWLER_ENABLED === "true";
    let jobs: AuditJob[] = [];
    let auditHistoryError = false;
    let latestAudit: AuditJob | null = null;

    try {
      const { data: audits, error: auditsError } = await supabase
        .from("audit_jobs")
        .select("id, url, status, started_at, lease_expires_at, finished_at, error, audit:audits!audit_jobs_audit_id_fkey(id, score, aeo_score:data->analysis->readiness->aeoScore, geo_score:data->analysis->readiness->geoScore)")
        .eq("workspace_id", workspace.id)
        .order("started_at", { ascending: false })
        .limit(10)
        .returns<AuditJob[]>();

      if (auditsError) throw auditsError;
      jobs = audits ?? [];
      const { data: latest, error: latestError } = await supabase
        .from("audit_jobs")
        .select("id, url, status, started_at, lease_expires_at, finished_at, error, audit:audits!audit_jobs_audit_id_fkey(id, score, aeo_score:data->analysis->readiness->aeoScore, geo_score:data->analysis->readiness->geoScore)")
        .eq("workspace_id", workspace.id)
        .eq("status", "completed")
        .not("audit_id", "is", null)
        .order("finished_at", { ascending: false })
        .limit(1)
        .maybeSingle<AuditJob>();
      if (latestError) throw latestError;
      latestAudit = latest;
    } catch {
      Sentry.captureException(new Error("Dashboard audit history could not be loaded."));
      auditHistoryError = true;
    }

    const gmbEnabled = process.env.GMB_ENABLED === "true" &&
      Boolean(process.env.GMB_CLIENT_ID && process.env.GMB_CLIENT_SECRET &&
        process.env.GMB_TOKEN_ENCRYPTION_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY &&
        process.env.NEXT_PUBLIC_SITE_URL);
    let gmbStatus: GmbConnectionStatus = "disconnected";
    let gmbConnectedAt: string | null = null;

    if (gmbEnabled) {
      try {
        const { data: connection, error: connectionError } = await supabase
          .from("gmb_connections")
          .select("status, connected_at")
          .eq("workspace_id", workspace.id)
          .maybeSingle<GmbConnectionMetadata>();

        if (connectionError) throw new Error("GBP connection status lookup failed.");
        if (connection) {
          if (connection.status === "connected" || connection.status === "disconnected" ||
              connection.status === "reconnect_required") {
            gmbStatus = connection.status;
            gmbConnectedAt = connection.connected_at;
          } else {
            gmbStatus = "unavailable";
          }
        }
      } catch {
        Sentry.captureException(new Error("Dashboard GBP connection status could not be loaded."));
        gmbStatus = "unavailable";
      }
    }

    return {
      status: "ready",
      workspace,
      sites: sites ?? [],
      jobs,
      latestAudit: latestAudit ?? jobs.find(job => job.status === "completed" && Boolean(job.audit)) ?? null,
      crawlerEnabled,
      gmbEnabled,
      gmbPerformanceEnabled: gmbEnabled && process.env.GMB_PERFORMANCE_ENABLED === "true",
      gmbReplyPublishEnabled: gmbEnabled && gmbStatus === "connected" && process.env.GMB_REPLY_PUBLISH_ENABLED === "true",
      gmbPostScheduleEnabled: gmbEnabled && gmbStatus === "connected" && process.env.GMB_POST_SCHEDULE_ENABLED === "true",
      gmbPostDeleteEnabled: gmbEnabled && gmbStatus === "connected" && process.env.GMB_POST_DELETE_ENABLED === "true",
      gmbPostRepublishEnabled: gmbEnabled && gmbStatus === "connected" && process.env.GMB_POST_REPUBLISH_ENABLED === "true",
      gmbStatus,
      gmbConnectedAt,
      auditHistoryError,
      email: user.email ?? "Account",
    } as const;
  } catch (error) {
    Sentry.captureException(error);
    return { status: "error" } as const;
  }
}

export default async function Dashboard({ searchParams }: { searchParams: Promise<{ error?: string; checkout?: string; gmb?: string | string[] }> }) {
  const { error, checkout, gmb } = await searchParams;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) redirect("/login?error=configuration");
  const result = await loadDashboard();
  if (result.status === "unauthenticated") redirect("/login");
  const gmbCallbackStatus = result.status === "ready" && result.gmbEnabled &&
    typeof gmb === "string" && gmbCallbackStatuses.has(gmb) &&
    ((gmb !== "connected" && gmb !== "already_connected") || result.gmbStatus === "connected")
    ? gmb : undefined;

  return (
    <main className="min-h-screen">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8">
          <Link href="/" className="flex items-center gap-2 text-xl font-semibold"><Activity className="size-6 text-primary" aria-hidden="true" />RankPulse</Link>
          <nav aria-label="Workspace navigation" className="flex flex-wrap items-center gap-3 sm:gap-5">
            <Link href="/pricing" className="text-sm font-medium text-primary hover:underline">Pricing</Link>
            <Link href="/settings" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"><Settings className="size-4" aria-hidden="true" /> Billing settings</Link>
            <Link href="/settings/marketing" className="text-sm font-medium text-primary hover:underline">Trial &amp; messages</Link>
            <form action={logout}><button type="submit" className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium hover:bg-muted"><LogOut className="size-4" aria-hidden="true" /> Sign out</button></form>
          </nav>
        </div>
      </header>
      <section className="mx-auto max-w-6xl px-5 py-10 sm:px-8">
        {error === "logout" && <p role="alert" className="mb-4 rounded-lg border p-3 text-sm">Sign-out failed. Please try again.</p>}
        {checkout === "success" && <p role="status" className="mb-4 rounded-lg border bg-card p-4 text-sm">You have returned from checkout. Your subscription status is confirmed separately by Stripe. <Link href="/settings" className="font-medium text-primary underline">Check billing status</Link>.</p>}
        {result.status === "error" ? <div role="alert" className="rounded-xl border bg-card p-6"><h1 className="text-xl font-semibold">Workspace unavailable</h1><p className="mt-2 text-sm text-muted-foreground">Your workspace could not be loaded. Please try again later.</p></div> : <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div><p className="text-sm text-muted-foreground">Workspace</p><h1 className="mt-1 text-3xl font-semibold tracking-tight">{result.workspace.name}</h1><p className="mt-2 break-all text-sm text-muted-foreground">{result.email}</p></div>
            <span className="inline-flex items-center gap-2 rounded-full bg-accent px-3 py-2 text-xs font-medium text-accent-foreground"><ShieldCheck className="size-4" aria-hidden="true" /> Authenticated</span>
          </div>
          <div className="mt-8 grid gap-4 sm:grid-cols-2">
            <article className="rounded-xl border bg-card p-5"><Globe className="mb-4 size-6 text-primary" aria-hidden="true" /><p className="text-sm text-muted-foreground">Websites</p><p className="mt-2 text-3xl font-semibold tabular-nums">{result.sites.length}</p></article>
            <article className="rounded-xl border bg-card p-5"><Settings className="mb-4 size-6 text-primary" aria-hidden="true" /><p className="text-sm text-muted-foreground">Workspace status</p><p className="mt-2 text-lg font-semibold">Ready</p></article>
          </div>
          <div className="mt-6">
            <WebsiteAuditForm enabled={result.crawlerEnabled} />
          </div>
          <div className="mt-6">
            <GmbDashboard
              key={`${result.workspace.id}:${result.gmbEnabled}:${result.gmbPerformanceEnabled}:${result.gmbReplyPublishEnabled}:${result.gmbPostScheduleEnabled}:${result.gmbPostDeleteEnabled}:${result.gmbPostRepublishEnabled}:${result.gmbStatus}:${result.gmbConnectedAt ?? ""}`}
              enabled={result.gmbEnabled} performanceEnabled={result.gmbPerformanceEnabled}
              replyPublishEnabled={result.gmbReplyPublishEnabled}
              postScheduleEnabled={result.gmbPostScheduleEnabled}
              postDeleteEnabled={result.gmbPostDeleteEnabled}
              postRepublishEnabled={result.gmbPostRepublishEnabled}
              onboardingEnabled={result.gmbEnabled && process.env.GMB_ONBOARDING_ENABLED === "true"}
              rankEnabled={result.gmbEnabled && process.env.GMB_RANK_ENABLED === "true"}
              connectionStatus={result.gmbStatus}
              callbackStatus={gmbCallbackStatus}
            />
          </div>
          {result.latestAudit?.audit && (
            <section className="mt-6" aria-label="Latest completed audit">
              <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-48">
                  <h2 className="text-lg font-semibold">Latest audit scores</h2>
                  <p className="mt-1 break-all text-sm text-muted-foreground">{result.latestAudit.url}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{formatAuditDate(result.latestAudit.finished_at ?? result.latestAudit.started_at)}</p>
                </div>
                <Link href={`/report/${result.latestAudit.audit.id}`} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90"><FileSearch className="size-4" aria-hidden="true" /> View report <ArrowRight className="size-4" aria-hidden="true" /></Link>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <ScoreCard label="SEO score" value={result.latestAudit.audit.score} />
                <ScoreCard label="AEO score" value={result.latestAudit.audit.aeo_score} />
                <ScoreCard label="GEO score" value={result.latestAudit.audit.geo_score} />
              </div>
              <p className="mt-3 text-xs text-muted-foreground">Scores reflect scanned pages and diagnostic checks, not search rankings.</p>
            </section>
          )}
          <section className="mt-6 rounded-xl border bg-card p-5 sm:p-6">
              <h2 className="text-lg font-semibold">Recent audits</h2>
              {result.auditHistoryError ? (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  Audit history is temporarily unavailable.
                </p>
              ) : result.jobs.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">
                  Your audit history will appear here after your first scan.
                </p>
              ) : (
                <ul className="mt-3 divide-y">
                  {result.jobs.map((job) => {
                    const state = displayAuditStatus(job);
                    const status = auditStatus[state];
                    const StatusIcon = status.icon;

                    return (
                      <li key={job.id} className="flex flex-wrap items-start justify-between gap-3 py-4">
                        <div className="min-w-0 flex-1 basis-48">
                          <p className="break-all text-sm font-medium">{job.url}</p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            <time dateTime={job.started_at}>{formatAuditDate(job.started_at)}</time>
                          </p>
                          {state === "failed" && job.error && (
                            <p className="mt-2 break-words text-sm text-destructive">{job.error}</p>
                          )}
                          {state === "expired" && (
                            <p className="mt-2 text-sm text-muted-foreground">
                              This scan did not finish within the time limit.
                            </p>
                          )}
                        </div>
                        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
                          {state === "completed" && job.audit && (
                            <>
                              <span className="rounded-full bg-muted px-3 py-1.5 text-xs font-medium tabular-nums">SEO {validScore(job.audit.score) ?? "—"}{validScore(job.audit.score) !== null ? "/100" : ""}</span>
                              <Link href={`/report/${job.audit.id}`} className="inline-flex items-center gap-1 rounded-lg border px-3 py-2 text-xs font-semibold text-primary hover:bg-muted">View report <ArrowRight className="size-3.5" aria-hidden="true" /></Link>
                            </>
                          )}
                          <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${status.style}`}>
                            <StatusIcon className="size-3.5" aria-hidden="true" />
                            {status.label}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          <section className="mt-6 rounded-xl border bg-card p-5 sm:p-6">
            <h2 className="text-lg font-semibold">Your websites</h2>
            {result.sites.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">
                No websites added yet.
              </p>
            ) : (
              <ul className="mt-4 divide-y">
                {result.sites.map(site => <li key={site.id} className="break-all py-3 text-sm">{site.url}</li>)}
              </ul>
            )}
          </section>
        </>}
      </section>
    </main>
  );
}
