import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { type GmbRankGridSize } from "@/lib/gmb/local-rank-grid";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const LOCATION = /^locations\/[0-9]{1,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 2048;
const keywordFields = "id, keyword, center_lat, center_lng, grid_size, spacing_m, country_code, language_code, created_at";

type Configuration = {
  keyword: string;
  centerLat: number;
  centerLng: number;
  gridSize: GmbRankGridSize;
  spacingM: number;
  countryCode: string;
  languageCode: string;
};

type Input = { action: "list"; locationName: string } |
  ({ action: "create"; locationName: string } & Configuration);

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError("Invalid request.", 400);
  return value as Record<string, unknown>;
}

function configuration(v: Record<string, unknown>): Configuration {
  if (typeof v.keyword !== "string" || !v.keyword.trim() || v.keyword.trim().length > 180 ||
      /[\x00-\x1f\x7f]/.test(v.keyword) ||
      typeof v.centerLat !== "number" || !Number.isFinite(v.centerLat) || Math.abs(v.centerLat) > 85 ||
      typeof v.centerLng !== "number" || !Number.isFinite(v.centerLng) || Math.abs(v.centerLng) > 180 ||
      (v.gridSize !== 3 && v.gridSize !== 5 && v.gridSize !== 7) ||
      typeof v.spacingM !== "number" || !Number.isInteger(v.spacingM) || v.spacingM < 100 || v.spacingM > 5000 ||
      typeof v.countryCode !== "string" || !/^[A-Z]{2}$/.test(v.countryCode) ||
      typeof v.languageCode !== "string" || !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(v.languageCode)) {
    throw new RequestError("Enter a valid keyword and grid configuration.", 400);
  }
  return {
    keyword: v.keyword.trim(), centerLat: Math.round(v.centerLat * 1e6) / 1e6,
    centerLng: Math.round(v.centerLng * 1e6) / 1e6, gridSize: v.gridSize,
    spacingM: v.spacingM, countryCode: v.countryCode, languageCode: v.languageCode,
  };
}

async function parse(request: Request): Promise<Input> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected JSON.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_BYTES) throw new RequestError("Request is too large.", 413);
  if (!request.body) throw new RequestError("Request is required.", 400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); throw new RequestError("Request is too large.", 413); }
      text += decoder.decode(value, { stream: true });
    }
    const v = object(JSON.parse(text + decoder.decode()));
    if (typeof v.locationName !== "string" || !LOCATION.test(v.locationName)) throw new RequestError("Choose a valid location.", 400);
    if (v.action === "list" && Object.keys(v).length === 2) return { action: "list", locationName: v.locationName };
    if (v.action === "create" && Object.keys(v).length === 9) {
      return { action: "create", locationName: v.locationName, ...configuration(v) };
    }
    throw new RequestError("Invalid keyword action.", 400);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid JSON.", 400);
  } finally { reader.releaseLock(); }
}

function row(value: unknown) {
  try {
    const v = object(value);
    if (typeof v.id !== "string" || !UUID.test(v.id) || typeof v.created_at !== "string" ||
        !Number.isFinite(Date.parse(v.created_at))) throw new Error("Invalid row.");
    return {
      id: v.id,
      ...configuration({
        keyword: v.keyword, centerLat: v.center_lat, centerLng: v.center_lng, gridSize: v.grid_size,
        spacingM: v.spacing_m, countryCode: v.country_code, languageCode: v.language_code,
      }),
      createdAt: v.created_at,
    };
  } catch { throw new Error("Invalid stored rank keyword."); }
}

async function handle(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || process.env.GMB_ENABLED !== "true" || process.env.GMB_RANK_ENABLED !== "true") {
      return reply({ error: "Local rank tracking is not enabled.", code: "disabled" }, 503);
    }
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== new URL(site).origin || (fetchSite !== null && fetchSite !== "same-origin")) {
      return reply({ error: "Forbidden origin." }, 403);
    }
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);
    const input = await parse(request);
    const { data: workspace, error: workspaceError } = await supabase.from("workspaces")
      .select("id").eq("owner_id", user.id).maybeSingle<{ id: string }>();
    if (workspaceError) throw new Error("Workspace lookup failed.");
    if (!workspace) return reply({ error: "Create your workspace first." }, 409);
    const { data: connected, error: connectionError } = await supabase.from("gmb_connections")
      .select("id").eq("workspace_id", workspace.id).eq("status", "connected").maybeSingle();
    if (connectionError) throw new Error("Connection lookup failed.");
    if (!connected) return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);
    const { data: profile, error: profileError } = await supabase.from("gmb_profiles")
      .select("id").eq("workspace_id", workspace.id).eq("gmb_location_id", input.locationName).maybeSingle<{ id: string }>();
    if (profileError) throw new Error("Profile lookup failed.");
    if (!profile) return reply({ error: "Run a GBP audit to initialize the location.", code: "profile_required" }, 404);

    if (input.action === "list") {
      const { data, error } = await supabase.from("gmb_rank_keywords").select(keywordFields)
        .eq("gmb_profile_id", profile.id).order("created_at", { ascending: false }).limit(51);
      if (error || !Array.isArray(data) || data.length > 50) throw new Error("Keyword lookup failed.");
      return reply({ locationName: input.locationName, keywords: data.map(row) }, 200);
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error("Rank tracking configuration missing.");
    const admin = createAdminClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data: created, error: createError } = await admin.rpc("create_gmb_rank_keyword", {
      p_workspace_id: workspace.id, p_owner_id: user.id, p_profile_id: profile.id,
      p_keyword: input.keyword, p_center_lat: input.centerLat, p_center_lng: input.centerLng,
      p_grid_size: input.gridSize, p_spacing_m: input.spacingM, p_country_code: input.countryCode, p_language_code: input.languageCode,
    }).single<{ keyword_id: string | null; outcome: string }>();
    if (createError || !created) throw new Error("Keyword registration failed.");
    if (created.outcome === "keyword_limit") return reply({ error: "This location has reached its 50-keyword limit.", code: "keyword_limit" }, 409);
    if (created.outcome === "profile_unavailable") return reply({ error: "Location or connection unavailable.", code: "profile_required" }, 409);
    if ((created.outcome !== "created" && created.outcome !== "existing") || !created.keyword_id || !UUID.test(created.keyword_id)) {
      throw new Error("Invalid keyword registration response.");
    }
    const { data: saved, error: savedError } = await supabase.from("gmb_rank_keywords").select(keywordFields)
      .eq("gmb_profile_id", profile.id).eq("id", created.keyword_id).maybeSingle();
    if (savedError || !saved) throw new Error("Unable to retrieve saved keyword.");
    return reply({ locationName: input.locationName, outcome: created.outcome, keyword: row(saved) }, created.outcome === "created" ? 201 : 200);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    Sentry.captureException(new Error("GBP rank keyword request failed."));
    return reply({ error: "Unable to access rank keywords. Try again later." }, 503);
  }
}

export async function POST(request: Request) {
  return Sentry.withScope((scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    return handle(request);
  });
}
