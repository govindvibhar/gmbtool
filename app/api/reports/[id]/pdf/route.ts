import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import type { Browser } from "playwright";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_FINDINGS = 500;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const SEVERITIES = ["critical", "high", "medium", "low"] as const;
let exporting = false;
let lastFinishedAt = 0;

type AuditRow = {
  id: string;
  score: number | null;
  data: unknown;
  created_at: string;
  sites: { url: string };
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function escape(value: unknown, limit = 2000): string {
  if (typeof value !== "string") return "";
  return value.slice(0, limit).replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character,
  );
}

function score(value: unknown): string {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
    ? `${value}/100` : "Not available";
}

function date(value: string): string {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
    }).format(parsed) + " IST" : "Date unavailable";
}

function reportHtml(audit: AuditRow): string {
  const data = record(audit.data);
  const analysis = record(data.analysis);
  const hasAnalysis = analysis.version === 1;
  const seo = hasAnalysis ? record(analysis.seo) : {};
  const readiness = hasAnalysis ? record(analysis.readiness) : {};
  const gemini = hasAnalysis ? record(analysis.gemini) : {};

  const findings = [
    ...list(seo.issues).map(value => ({ value, source: "SEO" })),
    ...list(readiness.issues).map(value => ({
      value, source: typeof record(value).type === "string" && String(record(value).type).startsWith("geo_") ? "GEO" : "AEO",
    })),
    ...(gemini.status === "completed" ? list(gemini.issues).map(value => ({ value, source: "AI" })) : []),
  ].flatMap(({ value, source }) => {
    const issue = record(value);
    const priority = SEVERITIES.findIndex(item => item === issue.severity);
    if (priority < 0 || typeof issue.type !== "string" || typeof issue.url !== "string" || typeof issue.fix !== "string") return [];
    return [{
      priority, source,
      severity: SEVERITIES[priority],
      type: escape(issue.type.replaceAll("_", " "), 100),
      url: escape(issue.url),
      evidence: escape(issue.evidence),
      fix: escape(issue.fix),
    }];
  }).sort((a, b) => a.priority - b.priority);

  const pages = list(data.pages).slice(0, 10).map(value => {
    const page = record(value);
    const scanned = page.data !== null && typeof page.data === "object" && !Array.isArray(page.data) && page.rendering !== "partial";
    return {
      url: escape(page.finalUrl) || escape(page.requestedUrl) || "Unknown page",
      scanned,
      partial: page.rendering === "partial",
      renderingNote: escape(page.renderingNote, 500),
      status: typeof page.status === "number" && Number.isInteger(page.status) ? `HTTP ${page.status}` : "",
      error: escape(page.error, 500),
    };
  });

  const cards = [
    ["SEO", score(seo.score ?? audit.score), "On-page technical checks"],
    ["AEO", score(readiness.aeoScore), "Answer clarity and structure"],
    ["GEO", score(readiness.geoScore), "Evidence and credibility signals"],
  ].map(([label, value, description]) => `<div class="card"><span>${label}</span><strong>${value}</strong><small>${description}</small></div>`).join("");

  const issueRows = findings.slice(0, MAX_FINDINGS).map(issue => `
    <article class="finding">
      <div class="finding-head"><span class="tag ${issue.severity}">${issue.severity}</span> ${issue.source}</div>
      <h3>${issue.type}</h3>
      <p class="url">${issue.url}</p>
      ${issue.evidence ? `<p class="evidence">${issue.evidence}</p>` : ""}
      <p><b>Recommended fix:</b> ${issue.fix}</p>
    </article>`).join("");

  const coverage = pages.map(page => `<tr><td>${page.url}${page.error ? `<small>${page.error}</small>` : ""}${page.renderingNote ? `<small>${page.renderingNote}</small>` : ""}</td><td>${page.partial ? "Partial (not scored)" : page.scanned ? "Scanned" : "Not scanned"}${page.status ? `<small>${page.status}</small>` : ""}</td></tr>`).join("");
  const ai = gemini.status === "completed" ? "Optional AI suggestions are included; review before applying."
    : gemini.status === "failed" ? "AI suggestions were unavailable; standard checks are shown."
    : "Standard checks shown without AI suggestions.";

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>RankPulse audit report</title>
<style>
@page { size: A4; }
* { box-sizing: border-box; }
body { font-family: Arial, sans-serif; color: #142033; margin: 0; font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
header { border-bottom: 2px solid #176b5b; padding-bottom: 14px; margin-bottom: 20px; }
.brand { color: #176b5b; font-weight: 700; font-size: 19px; }
h1 { font-size: 28px; line-height: 1.2; margin: 10px 0 5px; }
h2 { font-size: 18px; margin: 24px 0 10px; break-after: avoid; }
h3 { font-size: 14px; margin: 5px 0; text-transform: capitalize; }
p { margin: 5px 0; }
.muted, .url, .evidence, small { color: #526377; }
.cards { display: flex; gap: 10px; margin: 16px 0 12px; break-inside: avoid; }
.card { flex: 1; min-width: 0; border: 1px solid #dce4e9; border-radius: 8px; padding: 12px; background: #f8fafc; }
.card span { font-weight: 700; color: #176b5b; }
.card strong { display: block; font-size: 21px; margin: 5px 0; }
small { display: block; font-size: 10px; }
.finding { border: 1px solid #dce4e9; border-radius: 7px; padding: 11px; margin: 0 0 8px; break-inside: avoid; }
.finding-head { color: #526377; font-size: 10px; font-weight: bold; }
.tag { display: inline-block; font-size: 10px; padding: 2px 7px; border-radius: 4px; text-transform: uppercase; }
.critical { background: #fee2e2; color: #991b1b; }
.high { background: #ffedd5; color: #9a3412; }
.medium { background: #fef3c7; color: #92400e; }
.low { background: #edf2f4; color: #526377; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
th, td { text-align: left; vertical-align: top; padding: 8px; border-bottom: 1px solid #dce4e9; }
th { background: #edf2f4; }
th:last-child { width: 28%; }
</style></head><body>
<header><div class="brand">RankPulse</div><h1>Website audit report</h1><p>${escape(audit.sites.url)}</p><p class="muted">${escape(date(audit.created_at))} · Private report</p></header>
${hasAnalysis ? "" : '<p>This older audit has no saved analysis. Run a new scan for recommendations.</p>'}
<div class="cards">${cards}</div>
<p class="muted">Scores describe captured pages and heuristic diagnostics, not search rankings or verified AI citations. Pages with incomplete JavaScript rendering are excluded from scoring.</p>
<h2>Issues and recommended fixes</h2><p class="muted">${findings.length} findings. ${ai}</p>
${findings.length > MAX_FINDINGS ? `<p>PDF shows the first ${MAX_FINDINGS} findings by severity. See the online report for more.</p>` : ""}
${issueRows || "<p>No saved findings.</p>"}
<h2>Crawl coverage</h2><p>${pages.filter(page => page.scanned).length} of ${pages.length} attempted pages reliably scanned.</p>
<table><thead><tr><th>Page</th><th>Status</th></tr></thead><tbody>${coverage}</tbody></table>
</body></html>`;
}

function reply(message: string, status: number, retryAfter?: number) {
  const headers: Record<string, string> = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
  return NextResponse.json({ error: message }, { status, headers });
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (request.headers.get("sec-fetch-site") === "cross-site") return reply("Cross-site downloads are not permitted.", 403);
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return reply("Report not found.", 404);

  let browser: Browser | undefined;
  let acquired = false;

  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply("Please sign in to download your report.", 401);

    if (exporting || Date.now() - lastFinishedAt < 2000) {
      return reply("PDF export is busy. Please retry shortly.", 429, 3);
    }
    exporting = true;
    acquired = true;

    const { data: audit, error } = await supabase
      .from("audits")
      .select("id, score, data, created_at, sites!inner(url)")
      .eq("id", id)
      .maybeSingle<AuditRow>();

    if (error) throw error;
    if (!audit) return reply("Report not found.", 404);

    const { chromium } = await import("playwright");
    browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: 10000,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    const context = await browser.newContext({
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    await context.route("**/*", route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.setContent(reportHtml(audit), { waitUntil: "load", timeout: 8000 });
    let pdfTimer: ReturnType<typeof setTimeout> | undefined;
    const pdf = await Promise.race([
      page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: "14mm", right: "14mm", bottom: "17mm", left: "14mm" },
      displayHeaderFooter: true,
      headerTemplate: "<div></div>",
      footerTemplate: '<div style="width:100%;padding:0 14mm;font-size:9px;color:#526377;text-align:right">RankPulse · <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      }),
      new Promise<never>((_, reject) => {
        pdfTimer = setTimeout(() => reject(new Error("PDF rendering timed out.")), 10000);
      }),
    ]).finally(() => {
      if (pdfTimer) clearTimeout(pdfTimer);
    });
    if (pdf.byteLength > MAX_PDF_BYTES) return reply("This report is too large to export.", 413);

    return new Response(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="rankpulse-audit-${id}.pdf"`,
        "Content-Length": String(pdf.byteLength),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    Sentry.captureException(new Error("Audit PDF export failed."));
    return reply("Unable to generate the PDF. Please try again.", 503);
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      Sentry.captureException(new Error("Audit PDF renderer could not be closed."));
    } finally {
      if (acquired) {
        exporting = false;
        lastFinishedAt = Date.now();
      }
    }
  }
}
