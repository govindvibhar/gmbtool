import * as Sentry from "@sentry/nextjs";
import { createClient as createAdmin } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { encryptGmbRefreshToken, GmbOAuthError, GMB_SCOPE, refreshGmbAccessToken } from "@/lib/gmb/oauth";
import { GmbApiError } from "@/lib/gmb/client";
import { OnboardingError, parseInput } from "@/lib/gmb/onboarding";
import { performOnboarding } from "@/lib/gmb/onboarding-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;
type Connection = { id: string; refresh_token_ciphertext: string | null; granted_scope: string | null; updated_at: string };
function reply(data: Record<string, unknown>, status: number) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store, max-age=0", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" } });
}
async function body(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" || !request.body) throw new OnboardingError(415, "Expected JSON request.");
  const reader = request.body.getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, value = "";
  try {
    while (true) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > 8192) { await reader.cancel(); throw new OnboardingError(413, "Request too large."); }
      value += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(value + decoder.decode()) as unknown;
  } catch (e) {
    if (e instanceof OnboardingError) throw e;
    throw new OnboardingError(400, "Invalid request.");
  } finally { reader.releaseLock(); }
}
async function handle(request: Request) {
  try {
    if (process.env.GMB_ENABLED !== "true" || process.env.GMB_ONBOARDING_ENABLED !== "true") return reply({ error: "Business onboarding is not enabled yet." }, 503);
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || request.headers.get("origin") !== new URL(site).origin ||
      (request.headers.get("sec-fetch-site") !== null && request.headers.get("sec-fetch-site") !== "same-origin") ||
      request.headers.get("x-rankpulse-action") !== "gmb-onboarding") return reply({ error: "Forbidden origin." }, 403);
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);
    const input = parseInput(await body(request));
    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id").eq("owner_id", user.id).maybeSingle<{ id: string }>();
    if (workspaceError || !workspace) return reply({ error: "Unable to verify your workspace." }, 409);
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) return reply({ error: "Business onboarding is not configured." }, 503);
    const admin = createAdmin(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    const { data: connection, error: connectionError } = await admin.from("gmb_connections").select("id,refresh_token_ciphertext,granted_scope,updated_at").eq("workspace_id", workspace.id).eq("status", "connected").maybeSingle<Connection>();
    if (connectionError || !connection?.refresh_token_ciphertext || connection.granted_scope !== GMB_SCOPE) return reply({ error: "Connect your Google Business Profile first." }, 409);
    const { data: reserved, error: reserveError } = await admin.rpc("reserve_gmb_onboarding", { p_workspace_id: workspace.id, p_action: input.action });
    if (reserveError) return reply({ error: "Onboarding limits are unavailable. Try later." }, 503);
    if (reserved !== true) return reply({ error: "Please wait before repeating this action." }, 429);
    let version = connection.updated_at;
    let tokens;
    try { tokens = await refreshGmbAccessToken(workspace.id, connection.refresh_token_ciphertext); }
    catch (e) {
      if (e instanceof GmbOAuthError && (e.code === "invalid_grant" || e.code === "missing_scope")) {
        await admin.from("gmb_connections").update({ status: "reconnect_required", refresh_token_ciphertext: null, updated_at: new Date().toISOString() }).eq("id", connection.id).eq("workspace_id", workspace.id).eq("updated_at", version);
        return reply({ error: "Google access expired. Reconnect first." }, 409);
      }
      throw e;
    }
    if (tokens.refreshToken) {
      const { data: changed, error } = await admin.from("gmb_connections").update({ refresh_token_ciphertext: encryptGmbRefreshToken(workspace.id, tokens.refreshToken), updated_at: new Date().toISOString() }).eq("id", connection.id).eq("workspace_id", workspace.id).eq("status", "connected").eq("updated_at", version).select("updated_at").maybeSingle<{ updated_at: string }>();
      if (error || !changed) return reply({ error: "Your Google connection changed. Try again." }, 409);
      version = changed.updated_at;
    }
    const fresh = async () => {
      if (request.signal.aborted) return false;
      const { data: { user: current }, error: currentError } = await supabase.auth.getUser();
      if (currentError || current?.id !== user.id) return false;
      const { data: currentWorkspace, error: ownerError } = await supabase.from("workspaces").select("id").eq("id", workspace.id).eq("owner_id", user.id).maybeSingle<{ id: string }>();
      if (ownerError || !currentWorkspace) return false;
      const { data: conn, error } = await supabase.from("gmb_connections").select("id").eq("id", connection.id).eq("workspace_id", workspace.id).eq("status", "connected").eq("updated_at", version).maybeSingle<{ id: string }>();
      return !error && !!conn && !request.signal.aborted;
    };
    const result = await performOnboarding(tokens.accessToken, input, fresh);
    if (!await fresh()) return reply({ error: "Connection changed. Check Google to confirm the outcome." }, 409);
    return reply(result, 200);
  } catch (error) {
    if (error instanceof OnboardingError) return reply({ error: error.message }, error.status);
    if (error instanceof GmbApiError || error instanceof GmbOAuthError) return reply({ error: "Google access or request failed. Check your connection and status before retrying." }, 409);
    Sentry.captureException(new Error("GBP onboarding request failed."));
    return reply({ error: "Unable to confirm the action. Check Google before retrying." }, 502);
  }
}
export async function POST(request: Request) {
  return Sentry.withScope(scope => {
    scope.addEventProcessor(event => { delete event.request; delete event.breadcrumbs; delete event.extra; delete event.user; return event; });
    return handle(request);
  });
}
