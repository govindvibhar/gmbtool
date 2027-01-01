import * as Sentry from "@sentry/nextjs";
import { createHash } from "node:crypto";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { GmbApiError } from "@/lib/gmb/client";
import { GmbPostRepublishError, parseGmbPostRepublishInput, republishRejectedGmbPost, type GmbPostRepublishInput } from "@/lib/gmb/post-republish";
import { encryptGmbRefreshToken, GmbOAuthError, GMB_SCOPE, refreshGmbAccessToken } from "@/lib/gmb/oauth";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BODY_BYTES = 8192;
const WINDOW_MS = 60000;
const WORKSPACE_COOLDOWN_MS = 10000;
const MAX_REQUESTS_PER_WINDOW = 6;
const DEDUP_WINDOW_MS = 60 * 60 * 1000;
const MAX_CONCURRENT = 2;

const recent: { workspaceId: string; at: number }[] = [];
const active = new Set<string>();
const attempted = new Map<string, number>();

type Connection = {
  id: string;
  refresh_token_ciphertext: string | null;
  granted_scope: string | null;
  updated_at: string;
};

class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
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

function report(message: string) {
  Sentry.captureException(new Error(message));
}

function takeQuota(workspaceId: string): boolean {
  const now = Date.now();
  while (recent.length && recent[0].at <= now - WINDOW_MS) recent.shift();
  if (active.size >= MAX_CONCURRENT || active.has(workspaceId) ||
      recent.length >= MAX_REQUESTS_PER_WINDOW ||
      recent.some((entry) => entry.workspaceId === workspaceId && entry.at > now - WORKSPACE_COOLDOWN_MS)) return false;
  recent.push({ workspaceId, at: now });
  active.add(workspaceId);
  return true;
}

async function republishInputFrom(request: Request): Promise<GmbPostRepublishInput> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    throw new RequestError("Request is too large.", 413);
  }
  if (request.signal.aborted) throw new RequestError("Request was cancelled.", 400);
  if (!request.body) throw new RequestError("Post update request is required.", 400);

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RequestError("Request is too large.", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    return parseGmbPostRepublishInput(data);
  } catch (error) {
    if (error instanceof RequestError || error instanceof GmbApiError || error instanceof GmbPostRepublishError) throw error;
    throw new RequestError("Invalid JSON request.", 400);
  } finally {
    reader.releaseLock();
  }
}

async function handleRepublish(request: Request) {
  let acquired: string | null = null;

  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site) return reply({ error: "Google Business Profile is not configured." }, 503);
    let origin: URL;
    try {
      origin = new URL(site);
    } catch {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }
    const local = process.env.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if ((origin.protocol !== "https:" && !(local && origin.protocol === "http:")) ||
        origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== origin.origin ||
        (fetchSite !== null && fetchSite !== "same-origin") ||
        request.headers.get("x-rankpulse-action") !== "republish-rejected-gmb-post") {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);

    if (process.env.GMB_ENABLED !== "true" || process.env.GMB_POST_REPUBLISH_ENABLED !== "true") {
      return reply({ error: "Google rejected post update is not enabled.", code: "republish_disabled" }, 503);
    }

    const selection = await republishInputFrom(request);
    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();

    if (workspaceError) {
      report("GBP rejected post update workspace lookup failed.");
      return reply({ error: "Unable to verify your workspace." }, 503);
    }
    if (!workspace) return reply({ error: "Open your dashboard to create a workspace." }, 409);

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }

    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { data: connection, error: connectionError } = await admin
      .from("gmb_connections")
      .select("id, refresh_token_ciphertext, granted_scope, updated_at")
      .eq("workspace_id", workspace.id)
      .eq("status", "connected")
      .maybeSingle<Connection>();

    if (connectionError) {
      report("GBP rejected post update connection lookup failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }

    if (!connection?.refresh_token_ciphertext || connection.granted_scope !== GMB_SCOPE) {
      return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);
    }

    const now = Date.now();
    for (const [key, at] of attempted) {
      if (at <= now - DEDUP_WINDOW_MS) attempted.delete(key);
    }
    const attemptKey = createHash("sha256").update(JSON.stringify([workspace.id, selection.accountName, selection.locationName, selection.postId, selection.expectedUpdatedAt])).digest("hex");
    if (attempted.has(attemptKey)) {
      return reply({ error: "An update of this version of the post was recently attempted. Check Google before starting another request.", code: "duplicate_attempt" }, 409);
    }
    if (!takeQuota(workspace.id)) {
      return reply({ error: "Please wait before updating another post.", code: "rate_limit" }, 429, 10);
    }
    acquired = workspace.id;

    let connectionVersion = connection.updated_at;
    let tokens;
    try {
      tokens = await refreshGmbAccessToken(workspace.id, connection.refresh_token_ciphertext);
    } catch (error) {
      if (!(error instanceof GmbOAuthError) ||
          (error.code !== "invalid_grant" && error.code !== "missing_scope")) throw error;

      const { data: changed, error: changeError } = await admin
        .from("gmb_connections")
        .update({
          status: "reconnect_required",
          refresh_token_ciphertext: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", connection.id)
        .eq("workspace_id", workspace.id)
        .eq("status", "connected")
        .eq("updated_at", connectionVersion)
        .select("id")
        .maybeSingle<{ id: string }>();

      if (changeError) {
        report("GBP rejected post update reconnect state update failed.");
        return reply({ error: "Unable to verify your Google connection." }, 503);
      }

      if (!changed) return reply({ error: "Your Google connection changed. Try again.", code: "connection_changed" }, 409);
      return reply({ error: "Google access has expired or changed. Reconnect your profile.", code: "reconnect_required" }, 409);
    }

    if (tokens.refreshToken) {
      const { data: updated, error: updateError } = await admin
        .from("gmb_connections")
        .update({
          refresh_token_ciphertext: encryptGmbRefreshToken(workspace.id, tokens.refreshToken),
          updated_at: new Date().toISOString(),
        })
        .eq("id", connection.id)
        .eq("workspace_id", workspace.id)
        .eq("status", "connected")
        .eq("updated_at", connectionVersion)
        .select("updated_at")
        .maybeSingle<{ updated_at: string }>();

      if (updateError) {
        report("GBP rejected post update token rotation failed.");
        return reply({ error: "Unable to update your Google connection." }, 503);
      }
      if (!updated) return reply({ error: "Your Google connection changed. Try again.", code: "connection_changed" }, 409);
      connectionVersion = updated.updated_at;
    }

    const updatedPost = await republishRejectedGmbPost(tokens.accessToken, selection, async () => {
      if (request.signal.aborted || process.env.GMB_ENABLED !== "true" || process.env.GMB_POST_REPUBLISH_ENABLED !== "true") return false;
      const { data: { user: currentUser }, error: currentAuthError } = await supabase.auth.getUser();
      if (currentAuthError || currentUser?.id !== user.id) return false;
      const { data: currentWorkspace, error: ownerError } = await supabase
        .from("workspaces")
        .select("id")
        .eq("id", workspace.id)
        .eq("owner_id", user.id)
        .maybeSingle<{ id: string }>();
      if (ownerError || !currentWorkspace) return false;
      const { data: current, error: verifyError } = await supabase
        .from("gmb_connections")
        .select("id, updated_at")
        .eq("id", connection.id)
        .eq("workspace_id", workspace.id)
        .eq("status", "connected")
        .eq("updated_at", connectionVersion)
        .maybeSingle<{ id: string; updated_at: string }>();
      if (verifyError) report("GBP rejected post update final connection verification failed.");
      if (verifyError || !current || request.signal.aborted) return false;
      if (attempted.has(attemptKey)) return false;
      attempted.set(attemptKey, Date.now());
      return true;
    });

    return reply({
      status: updatedPost.status,
      accountName: selection.accountName,
      locationName: selection.locationName,
      postId: updatedPost.postId,
      state: updatedPost.state,
      updatedAt: updatedPost.updatedAt,
    }, 200);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    if (error instanceof GmbPostRepublishError) {
      switch (error.code) {
        case "consent_required":
          return reply({ error: "Explicit approval of the corrected post text is required.", code: error.code }, 400);
        case "connection_changed":
          return reply({ error: "Your session or Google connection changed. This request did not update the post.", code: error.code }, 409);
        case "post_changed":
          return reply({ error: "This post changed since you reviewed it. Refresh the posts and review it again.", code: error.code }, 409);
        case "unchanged_summary":
          return reply({ error: "The corrected text is unchanged. Edit and review it before submitting.", code: error.code }, 409);
        case "not_rejected":
          return reply({ error: "Google no longer reports this post as rejected. It was not updated.", code: error.code }, 409);
        case "update_unconfirmed":
          return reply({ error: "Google did not confirm the update. Check the post in Google before trying again.", code: error.code }, 502);
      }
    }
    if (error instanceof GmbApiError) {
      switch (error.code) {
        case "forbidden":
        case "not_found":
          return reply({ error: "The selected post or location is unavailable or updating is not permitted for your connected Google account.", code: "location_unavailable" }, 404);
        case "unauthorized":
          return reply({ error: "Google authorization could not be verified. Check your connection.", code: "authorization_failed" }, 409);
        case "rate_limit":
          return reply({ error: "Google request limit reached. Check the post before submitting again.", code: "rate_limit" }, 429, error.retryAfter ?? 60);
        case "timeout":
          return reply({ error: "Google took too long to respond. Check the post before submitting again.", code: "timeout" }, 504);
        case "disabled":
          return reply({ error: "Google Business Profile integration is unavailable." }, 503);
        case "invalid_input":
          return reply({ error: "The update request is invalid or Google did not accept the corrected text." }, 400);
      }
    }
    if (error instanceof GmbOAuthError) {
      switch (error.code) {
        case "disabled":
        case "not_configured":
          return reply({ error: "Google Business Profile is not configured." }, 503);
        case "rate_limit":
          return reply({ error: "Google request limit reached. Check the post before submitting again.", code: "rate_limit" }, 429, 60);
        case "timeout":
          return reply({ error: "Google took too long to respond. Check the post before submitting again.", code: "timeout" }, 504);
      }
    }
    report("GBP rejected post update request failed.");
    return reply({ error: "Unable to confirm the update. Check your posts in Google before submitting again.", code: "update_unconfirmed" }, 502);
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

    return handleRepublish(request);
  });
}
