import { generateStructured } from "@/lib/ai/structured";
import { DraftQuotaError, releaseAiDraft, reserveAiDraft, type DraftLease } from "@/lib/billing/ai-draft-quota";
import { hasPaidApiAccess } from "@/lib/billing/entitlements";
import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const sources = ["SEO", "AEO", "GEO", "AI"] as const;
const severities = ["critical", "high", "medium", "low"] as const;
const issueTypes = new Set([
  "page_not_scanned", "noindex", "missing_title", "long_title", "missing_meta_description",
  "long_meta_description", "missing_h1", "multiple_h1", "missing_viewport", "missing_language",
  "insecure_url", "missing_image_alt", "missing_canonical", "invalid_json_ld", "duplicate_title",
  "duplicate_meta_description", "aeo_question_headings", "aeo_concise_answers", "aeo_faq_schema",
  "geo_statistics", "geo_quotations", "geo_source_links", "geo_author",
]);

type Source = typeof sources[number];
type Severity = typeof severities[number];
type IssueRequest = { source: Source; type: string; url: string };
type FixDraft = { instructions: string; draft: string; verification: string };


const instruction = [
  "You are an SEO implementation assistant. Provide one practical fix draft for the supplied observed issue type and severity only.",
  "No website text, business identity, URL or other confidential information is provided. Never invent missing business facts, claims, reviews, URLs, quotations, statistics, citations, authors or results.",
  "Return instructions, a copy-paste draft and verification steps. Use obvious square-bracket placeholders for all unknown website-specific values, e.g. [Page topic] or [Verified source].",
  "Draft plain text only; no HTML tags, scripts, executable code, shell commands, event handlers, credentials, or external links. For technical issues give the suggested configuration/value in text and explain where a developer should put it.",
  "When JSON-LD is relevant, a plain JSON example with placeholders is acceptable. Do not fabricate FAQ content. Do not remove intentional noindex, force indexation, or change canonical URLs without checking the page's purpose.",
  "AEO and GEO checks are not universal ranking requirements. Explain when a change is optional or not applicable.",
  "Require human review and replacement of placeholders before publishing. Do not guarantee search rankings or automated changes.",
  "Keep instructions under 800 characters, draft under 1500 characters, verification under 500 characters.",
].join(" ");

class InvalidRequest extends Error {}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function reply(body: Record<string, unknown>, status: number, retry?: number) {
  const headers: Record<string, string> = { "Cache-Control": "private, no-store" };
  if (retry !== undefined) headers["Retry-After"] = String(retry);
  return NextResponse.json(body, { status, headers });
}

async function boundedJson(response: Request | Response, limit: number): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > limit || !response.body) throw new InvalidRequest();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new InvalidRequest();
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidRequest();
  } finally {
    reader.releaseLock();
  }
}

function parseIssue(value: unknown): IssueRequest | null {
  const data = record(value);
  if (!sources.some(source => source === data.source) ||
    typeof data.type !== "string" || !issueTypes.has(data.type) ||
    typeof data.url !== "string" || !data.url || data.url.length > 2048) return null;
  return { source: data.source as Source, type: data.type, url: data.url };
}

function findIssue(analysisValue: unknown, requested: IssueRequest): { severity: Severity; recommendation: string } | null {
  const analysis = record(analysisValue);
  if (analysis.version !== 1) return null;
  const gemini = record(analysis.gemini);
  const candidates = requested.source === "SEO" ? list(record(analysis.seo).issues)
    : requested.source === "AI" ? gemini.status === "completed" ? list(gemini.issues) : []
    : list(record(analysis.readiness).issues).filter(value => {
      const type = record(value).type;
      return typeof type === "string" && type.startsWith(requested.source === "AEO" ? "aeo_" : "geo_");
    });

  const issue = candidates.map(record).find(value =>
    value.type === requested.type && value.url === requested.url && severities.some(severity => severity === value.severity),
  );
  if (!issue) return null;
  const fix = typeof issue.fix === "string" ? issue.fix.trim() : "";
  const recommendation = fix && fix.length <= 1500 && !/[<>]|[\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:javascript|data):/i.test(fix)
    ? fix : "Follow the standard recommendation in your saved report.";
  return { severity: issue.severity as Severity, recommendation };
}

function parseDraft(value: unknown): FixDraft | null {
  const result = record(value);
  const clean = (value: unknown, max: number): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max ||
      /[<>]|[\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:javascript|data):/i.test(trimmed)) return null;
    return trimmed;
  };
  const instructions = clean(result.instructions, 800);
  const draft = clean(result.draft, 1500);
  const verification = clean(result.verification, 500);
  return instructions && draft && verification ? { instructions, draft, verification } : null;
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  let acquired: DraftLease | null = null;

  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || request.headers.get("origin") !== new URL(site).origin) {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const { id } = await params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply({ error: "Report not found." }, 404);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to generate a fix." }, 401);

    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return reply({ error: "Expected a JSON request." }, 415);
    }

    let requested: IssueRequest | null;
    try {
      requested = parseIssue(await boundedJson(request, 8192));
    } catch {
      return reply({ error: "Invalid issue request." }, 400);
    }
    if (!requested) return reply({ error: "Invalid issue request." }, 400);

    const { data, error } = await supabase.from("audits")
      .select("analysis:data->analysis")
      .eq("id", id)
      .maybeSingle<{ analysis: unknown }>();

    if (error) throw error;
    const issue = data ? findIssue(data.analysis, requested) : null;
    if (!issue) return reply({ error: "Report or issue not found." }, 404);

    acquired = await reserveAiDraft(user.id, "website_fix");

    const result = await generateStructured({
      entitled: await hasPaidApiAccess(supabase, user.id),
      instruction, input: { type: requested.type, severity: issue.severity },
      schema: {
        type: "object",
        properties: { instructions: { type: "string" }, draft: { type: "string" }, verification: { type: "string" } },
        required: ["instructions", "draft", "verification"],
      }, maxTokens: 2048, maxBytes: 64 * 1024, validate: parseDraft,
    });
    if (result.status === "completed") {
      return reply({ status: "completed", source: result.source, model: result.model, ...result.value, requiresReview: true }, 200);
    }
    return reply({
      status: "completed", source: "template", reason: result.reason,
      instructions: "Review the issue and its evidence on your website before making a change.",
      draft: issue.recommendation,
      verification: "Check the updated page and run another audit when available. Keep intentional site settings and verify every change.",
      requiresReview: true,
    }, 200);
  } catch (error) {
    if (error instanceof DraftQuotaError) return reply({ error: error.message }, error.status, error.status === 429 ? 60 : undefined);
    Sentry.captureException(new Error("AI fix request failed."));
    return reply({ error: "Unable to generate a fix." }, 500);
  } finally {
    if (acquired) await releaseAiDraft(acquired);
  }
}
