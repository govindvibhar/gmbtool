import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import {
  encryptGmbRefreshToken,
  exchangeGmbAuthorizationCode,
  GMB_SCOPE,
  GmbOAuthError,
  hashGmbOAuthState,
} from "@/lib/gmb/oauth";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HASH = /^[a-f0-9]{64}$/;
const RESPONSE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

type CallbackStatus =
  | "connected"
  | "already_connected"
  | "connection_changed"
  | "denied"
  | "expired"
  | "invalid_request"
  | "sign_in_required"
  | "workspace_required"
  | "unavailable"
  | "permission_required"
  | "retry"
  | "failed";

type PendingState = { code_verifier_ciphertext: string; created_at: string };
type Connection = {
  id: string;
  status: "connected" | "disconnected" | "reconnect_required";
  updated_at: string;
};

function configuredOrigin(): URL | null {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "");
    const local = process.env.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function matchesHash(expected: string | undefined, actual: string): boolean {
  return Boolean(expected && HASH.test(expected) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex")));
}

function redirectStatus(origin: URL, status: CallbackStatus, clearCookie = false) {
  const target = new URL(status === "sign_in_required" ? "/login" : "/dashboard", origin.origin);
  target.searchParams.set("gmb", status);
  const response = NextResponse.redirect(target, { status: 303, headers: RESPONSE_HEADERS });

  if (clearCookie) {
    const secure = origin.protocol === "https:";
    response.cookies.set(
      secure ? "__Host-rankpulse-gmb-state" : "rankpulse-gmb-state",
      "",
      { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: 0 },
    );
  }

  return response;
}

function capture(message: string) {
  Sentry.captureException(new Error(message));
}

async function handleCallback(request: NextRequest) {
  const origin = configuredOrigin();
  if (!origin) {
    return NextResponse.json({ error: "Google Business Profile is not configured." }, {
      status: 503,
      headers: RESPONSE_HEADERS,
    });
  }

  let matched = false;

  try {
    if (process.env.GMB_ENABLED !== "true") return redirectStatus(origin, "unavailable");

    const params = request.nextUrl.searchParams;
    if (request.nextUrl.search.length > 16384 || params.getAll("state").length !== 1 ||
        params.getAll("code").length > 1 || params.getAll("error").length > 1) {
      return redirectStatus(origin, "invalid_request");
    }

    const state = params.get("state");
    const code = params.get("code");
    const denied = params.get("error");

    if (!state || Boolean(code) === Boolean(denied) || (code !== null && denied !== null)) {
      return redirectStatus(origin, "invalid_request");
    }

    const stateHash = hashGmbOAuthState(state);
    const cookieName = origin.protocol === "https:" ? "__Host-rankpulse-gmb-state" : "rankpulse-gmb-state";

    if (!matchesHash(request.cookies.get(cookieName)?.value, stateHash)) {
      return redirectStatus(origin, "invalid_request");
    }

    matched = true;

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return redirectStatus(origin, "sign_in_required", true);

    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();

    if (workspaceError) {
      capture("GBP OAuth callback workspace verification failed.");
      return redirectStatus(origin, "failed", true);
    }

    if (!workspace) return redirectStatus(origin, "workspace_required", true);

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) return redirectStatus(origin, "unavailable", true);

    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { data: pending, error: stateError } = await admin
      .from("gmb_oauth_states")
      .delete()
      .eq("workspace_id", workspace.id)
      .eq("state_hash", stateHash)
      .gt("expires_at", new Date().toISOString())
      .select("code_verifier_ciphertext, created_at")
      .maybeSingle<PendingState>();

    if (stateError) {
      capture("GBP OAuth state consumption failed.");
      return redirectStatus(origin, "failed", true);
    }

    if (!pending) return redirectStatus(origin, "expired", true);
    if (denied) return redirectStatus(origin, denied === "access_denied" ? "denied" : "retry", true);
    if (!code) return redirectStatus(origin, "invalid_request", true);

    const { data: connection, error: connectionError } = await supabase
      .from("gmb_connections")
      .select("id, status, updated_at")
      .eq("workspace_id", workspace.id)
      .maybeSingle<Connection>();

    if (connectionError) {
      capture("GBP OAuth connection lookup failed.");
      return redirectStatus(origin, "failed", true);
    }

    if (connection?.status === "connected") return redirectStatus(origin, "already_connected", true);
    if (connection && Date.parse(connection.updated_at) > Date.parse(pending.created_at)) {
      return redirectStatus(origin, "connection_changed", true);
    }

    const tokens = await exchangeGmbAuthorizationCode(
      workspace.id,
      stateHash,
      pending.code_verifier_ciphertext,
      code,
    );

    if (!tokens.refreshToken || tokens.scope !== GMB_SCOPE) {
      return redirectStatus(origin, "permission_required", true);
    }

    const timestamp = new Date().toISOString();
    const values = {
      status: "connected",
      refresh_token_ciphertext: encryptGmbRefreshToken(workspace.id, tokens.refreshToken),
      granted_scope: GMB_SCOPE,
      connected_at: timestamp,
      updated_at: timestamp,
    };

    if (connection) {
      const { data: saved, error: saveError } = await admin
        .from("gmb_connections")
        .update(values)
        .eq("id", connection.id)
        .eq("workspace_id", workspace.id)
        .eq("status", connection.status)
        .eq("updated_at", connection.updated_at)
        .select("id")
        .maybeSingle<{ id: string }>();

      if (saveError) {
        capture("GBP OAuth reconnect persistence failed.");
        return redirectStatus(origin, "failed", true);
      }
      if (!saved) return redirectStatus(origin, "connection_changed", true);
    } else {
      const { error: saveError } = await admin
        .from("gmb_connections")
        .insert({ workspace_id: workspace.id, ...values });

      if (saveError) {
        if (saveError.code === "23505") return redirectStatus(origin, "connection_changed", true);
        capture("GBP OAuth connection persistence failed.");
        return redirectStatus(origin, "failed", true);
      }
    }

    return redirectStatus(origin, "connected", true);
  } catch (error) {
    if (error instanceof GmbOAuthError) {
      switch (error.code) {
        case "invalid_input":
          return redirectStatus(origin, "invalid_request", matched);
        case "missing_scope":
        case "missing_refresh_token":
          return redirectStatus(origin, "permission_required", matched);
        case "disabled":
        case "not_configured":
          return redirectStatus(origin, "unavailable", matched);
        case "invalid_grant":
        case "timeout":
        case "rate_limit":
          return redirectStatus(origin, "retry", matched);
      }
    }

    capture("GBP OAuth callback failed.");
    return redirectStatus(origin, "failed", matched);
  }
}

export async function GET(request: NextRequest) {
  return Sentry.withScope((scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });

    return handleCallback(request);
  });
}
