import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { auditAnswerReadiness, type AnswerReadinessAudit } from "@/lib/audit/answer-readiness";
import { auditWithGemini, type GeminiAudit } from "@/lib/audit/gemini";
import { auditSeo, type SeoAudit } from "@/lib/audit/seo";
import type { CrawlResult } from "@/lib/crawler/crawl";
import { CrawlUrlError, normalizeCrawlUrl } from "@/lib/crawler/url";
import { createClient } from "@/lib/supabase/server";
import { hasPaidApiAccess } from "@/lib/billing/entitlements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const MAX_REQUEST_BYTES = 4096;
const MAX_RESULT_BYTES = 7 * 1024 * 1024;

interface WebsiteAuditResult extends CrawlResult {
  analysis: {
    version: 1;
    seo: SeoAudit;
    readiness: AnswerReadinessAudit;
    gemini: GeminiAudit;
  };
}

interface Reservation {
  job_id: string;
  site_id: string;
  page_limit: number;
}

class AuditRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AuditRequestError";
  }
}

function reply(
  body: Record<string, unknown>,
  status: number,
  retryAfter?: number,
) {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
  return NextResponse.json(body, { status, headers });
}

async function readJson(request: Request): Promise<unknown> {
  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();

  if (contentType !== "application/json") {
    throw new AuditRequestError("Expected a JSON request.", 415);
  }

  const declaredLength = Number(request.headers.get("content-length"));
  if (declaredLength > MAX_REQUEST_BYTES) {
    throw new AuditRequestError("Request is too large.", 413);
  }

  if (!request.body) {
    throw new AuditRequestError("Request body is required.", 400);
  }

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let totalBytes = 0;
  let content = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;

      if (totalBytes > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new AuditRequestError("Request is too large.", 413);
      }

      content += decoder.decode(value, { stream: true });
    }

    content += decoder.decode();
    return JSON.parse(content) as unknown;
  } catch (error) {
    if (error instanceof AuditRequestError) throw error;
    throw new AuditRequestError("Invalid JSON request.", 400);
  } finally {
    reader.releaseLock();
  }
}

function reservationFailure(message: string) {
  switch (message) {
    case "AUDIT_BUSY":
      return reply({ error: "Audit capacity is currently full. Try again shortly." }, 429, 30);
    case "AUDIT_WORKSPACE_BUSY":
      return reply({ error: "You already have a running audit." }, 429, 30);
    case "AUDIT_COOLDOWN":
      return reply({ error: "Please wait five minutes between audits." }, 429, 300);
    case "AUDIT_DAILY_LIMIT":
      return reply({ error: "Your daily audit limit has been reached." }, 429, 86400);
    case "WORKSPACE_NOT_FOUND":
      return reply({ error: "Open your dashboard to create a workspace." }, 409);
    case "INVALID_AUDIT_REQUEST":
      return reply({ error: "Invalid website URL." }, 400);
    default:
      Sentry.captureException(new Error("Could not reserve website audit."));
      return reply({ error: "Could not start website audit." }, 503);
  }
}

export async function POST(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || request.headers.get("origin") !== new URL(site).origin) {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return reply({ error: "Sign in to continue." }, 401);
    }

    if (process.env.CRAWLER_ENABLED !== "true") {
      return reply({ error: "Website audits are not available yet." }, 503);
    }

    const body = await readJson(request);

    if (
      !body ||
      typeof body !== "object" ||
      !("url" in body) ||
      typeof body.url !== "string"
    ) {
      return reply({ error: "A website URL is required." }, 400);
    }

    let url: string;

    try {
      url = normalizeCrawlUrl(body.url).href;
    } catch (error) {
      if (error instanceof CrawlUrlError) {
        return reply({ error: error.message }, 400);
      }
      throw error;
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceKey) {
      return reply({ error: "Website audits are not configured." }, 503);
    }

    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: reservation, error: reservationError } = await admin
      .rpc("reserve_website_audit", {
        p_user_id: user.id,
        p_url: url,
      })
      .single<Reservation>();

    if (reservationError || !reservation) {
      return reservationFailure(reservationError?.message ?? "");
    }

    const finish = async (
      data: WebsiteAuditResult | null,
      error: string | null,
    ): Promise<string | null> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await admin.rpc("finish_website_audit", {
          p_user_id: user.id,
          p_job_id: reservation.job_id,
          p_data: data,
          p_error: error,
        });

        if (!response.error) {
          if (response.data === null) return null;
          if (typeof response.data === "string") return response.data;
          break;
        }

        if (response.error.message === "INVALID_AUDIT_RESULT") break;
      }

      throw new Error("Audit result could not be persisted.");
    };

    const fail = async (message: string, status: number) => {
      try {
        const auditId = await finish(null, message);
        if (auditId) {
          return reply({
            auditId,
            jobId: reservation.job_id,
            status: "completed",
          }, 200);
        }
      } catch {
        Sentry.captureException(new Error("Failed to close website audit job."));
        return reply({
          error: "Audit status could not be saved.",
          jobId: reservation.job_id,
        }, 503);
      }

      return reply({
        error: message,
        jobId: reservation.job_id,
        status: "failed",
      }, status);
    };

    let result: CrawlResult;

    try {
      if (reservation.page_limit !== 10) {
        return await fail("Configured audit page limit is not supported yet.", 503);
      }

      const { crawlWebsite } = await import("@/lib/crawler/crawl");
      result = await crawlWebsite(url);
    } catch (error) {
      Sentry.captureException(new Error("Website crawl could not start."));
      return await fail(
        error instanceof CrawlUrlError ? error.message : "Website crawl failed.",
        422,
      );
    }

    const scanned = result.pages.filter((page) => page.data !== null && !("rendering" in page && page.rendering === "partial")).length;

    if (!scanned) {
      return await fail(
        result.pages.some(page => "rendering" in page && page.rendering === "partial") ? "JavaScript rendering was incomplete; no page could be reliably scored." : result.pages[0]?.error ?? "No HTML pages could be scanned.",
        422,
      );
    }

    if (
      result.pages.length > reservation.page_limit ||
      Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_RESULT_BYTES
    ) {
      return await fail("The audit result exceeded supported limits.", 422);
    }

    let enriched: WebsiteAuditResult;

    try {
      const seo = auditSeo(result);
      const readiness = auditAnswerReadiness(result);

      if (seo.score === null) {
        return await fail("JavaScript rendering was incomplete or no page could be reliably scored.", 422);
      }

      let gemini: GeminiAudit;
      try {
        gemini = await auditWithGemini(result, seo, readiness, await hasPaidApiAccess(supabase, user.id));
      } catch {
        Sentry.captureException(new Error("Gemini analysis could not be completed."));
        gemini = { status: "failed", reason: "provider_error" };
      }

      enriched = {
        ...result,
        analysis: { version: 1, seo, readiness, gemini },
      };

      if (Buffer.byteLength(JSON.stringify(enriched), "utf8") > MAX_RESULT_BYTES) {
        return await fail("The audit result exceeded supported limits.", 422);
      }
    } catch {
      Sentry.captureException(new Error("Website audit analysis failed."));
      return await fail("Website audit analysis failed.", 500);
    }

    try {
      const auditId = await finish(enriched, null);

      if (!auditId) {
        return reply({
          error: "The audit expired or the website was removed.",
          jobId: reservation.job_id,
          status: "failed",
        }, 409);
      }

      return reply({
        auditId,
        jobId: reservation.job_id,
        status: "completed",
        scannedPages: scanned,
        attemptedPages: result.pages.length,
        seoScore: enriched.analysis.seo.score,
        aeoScore: enriched.analysis.readiness.aeoScore,
        geoScore: enriched.analysis.readiness.geoScore,
        geminiStatus: enriched.analysis.gemini.status,
      }, 201);
    } catch {
      Sentry.captureException(new Error("Website audit could not be saved."));
      return await fail("Website audit could not be saved.", 503);
    }
  } catch (error) {
    if (error instanceof AuditRequestError) {
      return reply({ error: error.message }, error.status);
    }

    Sentry.captureException(new Error("Website audit API failed."));
    return reply({ error: "Unable to start website audit." }, 500);
  }
}
