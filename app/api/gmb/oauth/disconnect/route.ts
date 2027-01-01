import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/connections";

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

function configuredOrigin(): URL | null {
  try {
    const origin = new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "");
    const local = process.env.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if ((origin.protocol !== "https:" && !(local && origin.protocol === "http:")) ||
        origin.username || origin.password || origin.pathname !== "/" ||
        origin.search || origin.hash) return null;
    return origin;
  } catch {
    return null;
  }
}

function report(message: string) {
  Sentry.captureException(new Error(message));
}

async function handleDisconnect(request: Request) {
  try {
    const origin = configuredOrigin();
    if (!origin) return reply({ error: "Google Business Profile is not configured." }, 503);

    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== origin.origin ||
        (fetchSite !== null && fetchSite !== "same-origin") ||
        request.headers.get("x-rankpulse-action") !== "disconnect-gmb") {
      return reply({ error: "Forbidden request." }, 403);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);

    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();

    if (workspaceError) {
      report("GBP disconnect workspace lookup failed.");
      return reply({ error: "Unable to verify your workspace." }, 503);
    }

    if (!workspace) return reply({ error: "Workspace not found." }, 409);

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }

    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { error: stateError } = await admin
      .from("gmb_oauth_states")
      .delete()
      .eq("workspace_id", workspace.id);

    if (stateError) {
      report("GBP disconnect pending state cleanup failed.");
      return reply({ error: "Unable to disconnect Google. Please try again." }, 503);
    }

    const { error: disconnectError } = await admin
      .from("gmb_connections")
      .upsert({
        workspace_id: workspace.id,
        status: "disconnected",
        refresh_token_ciphertext: null,
        granted_scope: null,
        connected_at: null,
        updated_at: new Date().toISOString(),
      }, { onConflict: "workspace_id" });

    if (disconnectError) {
      report("GBP disconnect connection removal failed.");
      return reply({ error: "Unable to disconnect Google. Please try again." }, 503);
    }

    const response = reply({
      status: "disconnected",
      googlePermissionRevoked: false,
      googlePermissionsUrl: GOOGLE_PERMISSIONS_URL,
      message: "RankPulse has removed this workspace's connection. To remove Google-side permissions for the entire app, use your Google Account settings.",
    }, 200);

    const secure = origin.protocol === "https:";
    response.cookies.set(
      secure ? "__Host-rankpulse-gmb-state" : "rankpulse-gmb-state",
      "",
      { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: 0 },
    );

    return response;
  } catch {
    report("GBP disconnect request failed.");
    return reply({ error: "Unable to disconnect Google. Please try again." }, 500);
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

    return handleDisconnect(request);
  });
}
