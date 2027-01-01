import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getGmbLocation, GmbApiError } from "@/lib/gmb/client";
import { encryptGmbRefreshToken, GmbOAuthError, GMB_SCOPE, refreshGmbAccessToken } from "@/lib/gmb/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const PLACE = /^[A-Za-z0-9_-]{1,255}$/;
const MAX_BYTES = 1024;
const active = new Set<string>();
const recent = new Map<string, number>();

type Connection = { id: string; refresh_token_ciphertext: string | null; granted_scope: string | null; updated_at: string };
type Input = { locationName: string; keywordId: string; requestKey: string };

class RequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function reply(body: Record<string, unknown>, status: number, retryAfter?: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
    },
  });
}

async function parse(request: Request): Promise<Input> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected JSON.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_BYTES) throw new RequestError("Request is too large.", 413);
  if (!request.body) throw new RequestError("Request is required.", 400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) { await reader.cancel(); throw new RequestError("Request is too large.", 413); }
      text += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 3 ||
        !("locationName" in data) || typeof data.locationName !== "string" || !LOCATION.test(data.locationName) ||
        !("keywordId" in data) || typeof data.keywordId !== "string" || !UUID.test(data.keywordId) ||
        !("requestKey" in data) || typeof data.requestKey !== "string" || !UUID.test(data.requestKey)) {
      throw new RequestError("Choose a valid location and keyword.", 400);
    }
    return { locationName: data.locationName, keywordId: data.keywordId, requestKey: data.requestKey };
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid JSON.", 400);
  } finally { reader.releaseLock(); }
}

function takeQuota(workspaceId: string) {
  const now = Date.now();
  for (const [id, time] of recent) if (time <= now - 60000) recent.delete(id);
  if (active.size >= 3 || active.has(workspaceId) || recent.size >= 20 || recent.has(workspaceId)) return false;
  recent.set(workspaceId, now);
  active.add(workspaceId);
  return true;
}

async function handle(request: Request) {
  let acquired: string | null = null;
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!site || !url || !key || process.env.GMB_ENABLED !== "true" ||
        process.env.GMB_RANK_ENABLED !== "true" || !process.env.BRIGHT_DATA_API_KEY ||
        !process.env.BRIGHT_DATA_SERP_ZONE) {
      return reply({ error: "Ranking scans are not configured.", code: "disabled" }, 503);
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
    const { data: profile, error: profileError } = await supabase.from("gmb_profiles")
      .select("id").eq("workspace_id", workspace.id).eq("gmb_location_id", input.locationName).maybeSingle<{ id: string }>();
    if (profileError) throw new Error("Profile lookup failed.");
    if (!profile) return reply({ error: "Run a GBP audit first.", code: "profile_required" }, 404);
    const { data: keyword, error: keywordError } = await supabase.from("gmb_rank_keywords")
      .select("id").eq("gmb_profile_id", profile.id).eq("id", input.keywordId).maybeSingle<{ id: string }>();
    if (keywordError) throw new Error("Keyword lookup failed.");
    if (!keyword) return reply({ error: "Keyword not found." }, 404);
    const admin = createAdminClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data: connection, error: connectionError } = await admin.from("gmb_connections")
      .select("id, refresh_token_ciphertext, granted_scope, updated_at")
      .eq("workspace_id", workspace.id).eq("status", "connected").maybeSingle<Connection>();
    if (connectionError) throw new Error("Connection lookup failed.");
    if (!connection?.refresh_token_ciphertext || connection.granted_scope !== GMB_SCOPE) {
      return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);
    }
    const { data: previous, error: previousError } = await supabase.from("gmb_rank_scans")
      .select("id").eq("keyword_id", keyword.id).eq("request_key", input.requestKey).maybeSingle<{ id: string }>();
    if (previousError) throw new Error("Scan lookup failed.");
    if (previous) return reply({ scanId: previous.id, outcome: "existing" }, 200);
    if (!takeQuota(workspace.id)) return reply({ error: "Wait before starting another scan.", code: "rate_limit" }, 429, 60);
    acquired = workspace.id;
    let version = connection.updated_at;
    let tokens;
    try {
      tokens = await refreshGmbAccessToken(workspace.id, connection.refresh_token_ciphertext);
    } catch (error) {
      if (!(error instanceof GmbOAuthError) || (error.code !== "invalid_grant" && error.code !== "missing_scope")) throw error;
      const { data: updated, error: updateError } = await admin.from("gmb_connections")
        .update({ status: "reconnect_required", refresh_token_ciphertext: null, updated_at: new Date().toISOString() })
        .eq("id", connection.id).eq("workspace_id", workspace.id).eq("status", "connected").eq("updated_at", version)
        .select("id").maybeSingle();
      if (updateError) throw new Error("Connection update failed.");
      return reply({ error: "Reconnect your Google Business Profile.", code: updated ? "reconnect_required" : "connection_changed" }, 409);
    }
    if (tokens.refreshToken) {
      const { data: updated, error: updateError } = await admin.from("gmb_connections")
        .update({ refresh_token_ciphertext: encryptGmbRefreshToken(workspace.id, tokens.refreshToken), updated_at: new Date().toISOString() })
        .eq("id", connection.id).eq("workspace_id", workspace.id).eq("status", "connected").eq("updated_at", version)
        .select("updated_at").maybeSingle<{ updated_at: string }>();
      if (updateError) throw new Error("Token rotation failed.");
      if (!updated) return reply({ error: "Google connection changed. Try again.", code: "connection_changed" }, 409);
      version = updated.updated_at;
    }
    const location = await getGmbLocation(tokens.accessToken, input.locationName);
    const placeId = location.metadata.placeId;
    if (location.name !== input.locationName || !placeId || !PLACE.test(placeId) ||
        location.metadata.duplicateLocation || location.openStatus === "CLOSED_PERMANENTLY") {
      return reply({ error: "This location does not have an eligible Google Maps listing.", code: "place_unavailable" }, 409);
    }
    const { data: result, error: queueError } = await admin.rpc("enqueue_authorized_gmb_rank_scan", {
      p_workspace_id: workspace.id, p_owner_id: user.id, p_connection_id: connection.id,
      p_connection_version: version, p_location_name: input.locationName, p_keyword_id: keyword.id,
      p_request_key: input.requestKey, p_target_place_id: placeId,
    }).single<{ scan_id: string | null; outcome: string }>();
    if (queueError || !result) throw new Error("Scan enqueue failed.");
    if (result.outcome === "queued" || result.outcome === "existing" || result.outcome === "active") {
      if (!result.scan_id || !UUID.test(result.scan_id)) throw new Error("Invalid queue response.");
      return reply({ scanId: result.scan_id, outcome: result.outcome }, result.outcome === "queued" ? 202 : 200);
    }
    if (result.outcome === "connection_changed") return reply({ error: "Google connection changed. Try again.", code: result.outcome }, 409);
    if (result.outcome === "keyword_not_found") return reply({ error: "Keyword not found.", code: result.outcome }, 404);
    if (result.outcome === "workspace_busy") return reply({ error: "Another scan is in progress.", code: result.outcome }, 409);
    if (result.outcome === "cooldown") return reply({ error: "Wait one minute between scans.", code: result.outcome }, 429, 60);
    if (result.outcome === "global_limit" || result.outcome === "workspace_limit") {
      return reply({ error: "The monthly scan request budget is exhausted.", code: result.outcome }, 429);
    }
    throw new Error("Unexpected scan queue response.");
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    if (error instanceof GmbApiError || error instanceof GmbOAuthError) {
      if (error.code === "rate_limit") return reply({ error: "Google request limit reached.", code: "rate_limit" }, 429, 60);
      if (error.code === "timeout") return reply({ error: "Google took too long to respond." }, 504);
      if (error.code === "unauthorized" || error.code === "forbidden" || error.code === "not_found") {
        return reply({ error: "Google location access could not be verified.", code: "location_unavailable" }, 403);
      }
    }
    Sentry.captureException(new Error("GBP rank scan request failed."));
    return reply({ error: "Unable to queue a ranking scan. Try again later." }, 503);
  } finally {
    if (acquired) active.delete(acquired);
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
