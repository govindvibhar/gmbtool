import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { GmbApiError } from "@/lib/gmb/client";
import { listGmbPosts } from "@/lib/gmb/post-list";
import { encryptGmbRefreshToken, GmbOAuthError, GMB_SCOPE, refreshGmbAccessToken } from "@/lib/gmb/oauth";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ACCOUNT_NAME = /^accounts\/[0-9]{1,100}$/;
const LOCATION_NAME = /^locations\/[0-9]{1,100}$/;
const MAX_BODY_BYTES = 8192;
const WINDOW_MS = 60000;
const WORKSPACE_COOLDOWN_MS = 5000;
const MAX_REQUESTS_PER_WINDOW = 20;
const MAX_CONCURRENT = 3;

const recent: { workspaceId: string; at: number }[] = [];
const active = new Set<string>();

type PostsRequest = { accountName: string; locationName: string; pageToken?: string };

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

async function postsFrom(request: Request): Promise<PostsRequest> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    throw new RequestError("Request is too large.", 413);
  }
  if (!request.body) throw new RequestError("Post list request is required.", 400);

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
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new RequestError("Invalid post list request.", 400);
    }
    const value = data as Record<string, unknown>;
    const pageToken = value.pageToken;
    if (pageToken !== undefined &&
        (typeof pageToken !== "string" || pageToken.length > 4096 || !/^[\x21-\x7e]+$/.test(pageToken))) {
      throw new RequestError("Invalid page token.", 400);
    }
    if (Object.keys(value).every((key) => ["accountName", "locationName", "pageToken"].includes(key)) &&
        typeof value.accountName === "string" && ACCOUNT_NAME.test(value.accountName) &&
        typeof value.locationName === "string" && LOCATION_NAME.test(value.locationName)) {
      return { accountName: value.accountName, locationName: value.locationName, pageToken };
    }
    throw new RequestError("Choose a valid Google Business account and location.", 400);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid JSON request.", 400);
  } finally {
    reader.releaseLock();
  }
}

async function handlePosts(request: Request) {
  let acquired: string | null = null;

  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site) return reply({ error: "Google Business Profile is not configured." }, 503);
    const origin = new URL(site);
    const local = process.env.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if ((origin.protocol !== "https:" && !(local && origin.protocol === "http:")) ||
        origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== origin.origin ||
        (fetchSite !== null && fetchSite !== "same-origin") ||
        request.headers.get("x-rankpulse-action") !== "list-gmb-posts") {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);

    if (process.env.GMB_ENABLED !== "true") {
      return reply({ error: "Google Business Profile integration is not available yet." }, 503);
    }

    const selection = await postsFrom(request);
    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();

    if (workspaceError) {
      report("GBP post list workspace lookup failed.");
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
      report("GBP post list connection lookup failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }

    if (!connection?.refresh_token_ciphertext || connection.granted_scope !== GMB_SCOPE) {
      return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);
    }

    if (!takeQuota(workspace.id)) {
      return reply({ error: "Please wait a moment before loading more Google posts.", code: "rate_limit" }, 429, 5);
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
        report("GBP post list reconnect state update failed.");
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
        report("GBP post list token rotation failed.");
        return reply({ error: "Unable to update your Google connection." }, 503);
      }
      if (!updated) return reply({ error: "Your Google connection changed. Try again.", code: "connection_changed" }, 409);
      connectionVersion = updated.updated_at;
    }

    const { data: beforeRead, error: beforeReadError } = await supabase
      .from("gmb_connections")
      .select("id")
      .eq("id", connection.id)
      .eq("workspace_id", workspace.id)
      .eq("status", "connected")
      .eq("updated_at", connectionVersion)
      .maybeSingle<{ id: string }>();

    if (beforeReadError) {
      report("GBP post list pre-read connection verification failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }
    if (!beforeRead || request.signal.aborted) {
      return reply({ error: "Your Google connection changed. Try again.", code: "connection_changed" }, 409);
    }

    const page = await listGmbPosts(
      tokens.accessToken,
      selection.accountName,
      selection.locationName,
      selection.pageToken,
    );

    const { data: { user: currentUser }, error: currentAuthError } = await supabase.auth.getUser();
    if (currentAuthError || currentUser?.id !== user.id) return reply({ error: "Sign in to continue." }, 401);

    const { data: currentWorkspace, error: currentWorkspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("id", workspace.id)
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();
    if (currentWorkspaceError || !currentWorkspace) {
      if (currentWorkspaceError) report("GBP post list final workspace verification failed.");
      return reply({ error: "Unable to verify your workspace." }, 409);
    }

    const { data: current, error: verifyError } = await supabase
      .from("gmb_connections")
      .select("id, updated_at")
      .eq("id", connection.id)
      .eq("workspace_id", workspace.id)
      .eq("status", "connected")
      .eq("updated_at", connectionVersion)
      .maybeSingle<{ id: string; updated_at: string }>();

    if (verifyError) {
      report("GBP post list final connection verification failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }

    if (!current || request.signal.aborted) return reply({ error: "Your Google connection changed. Try again.", code: "connection_changed" }, 409);

    if (process.env.GMB_ENABLED !== "true") return reply({ error: "Google Business Profile integration is unavailable." }, 503);

    return reply({
      kind: "posts",
      accountName: selection.accountName,
      locationName: selection.locationName,
      items: page.items,
      nextPageToken: page.nextPageToken,
      fetchedAt: new Date().toISOString(),
    }, 200);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    if (error instanceof GmbApiError) {
      switch (error.code) {
        case "forbidden":
        case "not_found":
          return reply({ error: "Posts are not available to your connected Google account. Verify that you manage this location and that Google has verified it.", code: "location_unavailable" }, 404);
        case "unauthorized":
          return reply({ error: "Google authorization could not be verified. Check your connection.", code: "authorization_failed" }, 409);
        case "rate_limit":
          return reply({ error: "Google request limit reached. Try again later.", code: "rate_limit" }, 429, error.retryAfter ?? 60);
        case "timeout":
          return reply({ error: "Google took too long to respond. Try again.", code: "timeout" }, 504);
        case "disabled":
          return reply({ error: "Google Business Profile integration is unavailable." }, 503);
        case "invalid_input":
          return reply({ error: "Invalid Google Business post list request." }, 400);
      }
    }
    if (error instanceof GmbOAuthError) {
      switch (error.code) {
        case "disabled":
        case "not_configured":
          return reply({ error: "Google Business Profile is not configured." }, 503);
        case "rate_limit":
          return reply({ error: "Google request limit reached. Try again later.", code: "rate_limit" }, 429, 60);
        case "timeout":
          return reply({ error: "Google took too long to respond. Try again.", code: "timeout" }, 504);
      }
    }
    report("GBP post list request failed.");
    return reply({ error: "Unable to load Google Business Profile posts." }, 502);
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

    return handlePosts(request);
  });
}
