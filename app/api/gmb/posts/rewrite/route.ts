import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { generateGmbPostRewrite, parseGmbPostRewritePreferences, type GmbPostRewritePreferences } from "@/lib/gmb/post-rewrite";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_BODY_BYTES = 1024;
const HOUR_MS = 60 * 60 * 1000;
const WORKSPACE_COOLDOWN_MS = 5000;
const MAX_WORKSPACE_REQUESTS = 10;
const MAX_GLOBAL_REQUESTS = 30;
const MAX_CONCURRENT = 2;
const requests: { workspaceId: string; at: number }[] = [];
const active = new Set<string>();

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
  while (requests.length && requests[0].at <= now - HOUR_MS) requests.shift();
  if (active.size >= MAX_CONCURRENT || active.has(workspaceId) || requests.length >= MAX_GLOBAL_REQUESTS) return false;
  const own = requests.filter((entry) => entry.workspaceId === workspaceId);
  if (own.length >= MAX_WORKSPACE_REQUESTS || own.some((entry) => entry.at > now - WORKSPACE_COOLDOWN_MS)) return false;
  requests.push({ workspaceId, at: now });
  active.add(workspaceId);
  return true;
}

async function readPreferences(request: Request): Promise<GmbPostRewritePreferences> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  if (!request.body) throw new RequestError("Choose a supported post type, language and policy checklist categories.", 400);
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    throw new RequestError("Request is too large.", 413);
  }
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
    try {
      return parseGmbPostRewritePreferences(data);
    } catch {
      throw new RequestError("Choose a supported post type, language and policy checklist categories. Do not send original post content.", 400);
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid JSON request.", 400);
  } finally {
    reader.releaseLock();
  }
}

async function handleDraft(request: Request) {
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
    if (request.headers.get("origin") !== origin.origin || (fetchSite !== null && fetchSite !== "same-origin") ||
        request.headers.get("x-rankpulse-action") !== "rewrite-gmb-post") {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);
    if (process.env.GMB_ENABLED !== "true") {
      return reply({ error: "Google Business Profile integration is not available yet." }, 503);
    }

    const preferences = await readPreferences(request);
    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();
    if (workspaceError) {
      report("GBP post rewrite workspace lookup failed.");
      return reply({ error: "Unable to verify your workspace." }, 503);
    }
    if (!workspace) return reply({ error: "Open your dashboard to create a workspace." }, 409);

    const { data: connection, error: connectionError } = await supabase
      .from("gmb_connections")
      .select("id, updated_at")
      .eq("workspace_id", workspace.id)
      .eq("status", "connected")
      .maybeSingle<{ id: string; updated_at: string }>();
    if (connectionError) {
      report("GBP post rewrite connection lookup failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }
    if (!connection) {
      return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);
    }

    if (!takeQuota(workspace.id)) {
      return reply({ error: "Rewrite limit reached or another request is running. Try again later.", code: "rate_limit" }, 429, 60);
    }
    acquired = workspace.id;

    if (request.signal.aborted) return reply({ error: "Request cancelled." }, 409);
    const draft = await generateGmbPostRewrite(preferences);

    const { data: { user: currentUser }, error: currentAuthError } = await supabase.auth.getUser();
    if (currentAuthError || currentUser?.id !== user.id) return reply({ error: "Sign in to continue." }, 401);

    const { data: currentWorkspace, error: currentWorkspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("id", workspace.id)
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();
    if (currentWorkspaceError || !currentWorkspace) {
      if (currentWorkspaceError) report("GBP post rewrite final workspace verification failed.");
      return reply({ error: "Unable to verify your workspace." }, 409);
    }

    const { data: current, error: verifyError } = await supabase
      .from("gmb_connections")
      .select("id")
      .eq("workspace_id", workspace.id)
      .eq("id", connection.id)
      .eq("status", "connected")
      .eq("updated_at", connection.updated_at)
      .maybeSingle<{ id: string }>();
    if (verifyError) {
      report("GBP post rewrite final connection verification failed.");
      return reply({ error: "Unable to verify your Google connection." }, 503);
    }
    if (!current || request.signal.aborted) {
      return reply({ error: "Your Google connection changed. Refresh and try again.", code: "connection_changed" }, 409);
    }

    if (process.env.GMB_ENABLED !== "true") return reply({ error: "Google Business Profile integration is unavailable." }, 503);

    return reply({ ...draft, status: "completed" }, 200);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    report("GBP post rewrite request failed.");
    return reply({ error: "Unable to generate a rewrite template. Try again later." }, 500);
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
    return handleDraft(request);
  });
}
