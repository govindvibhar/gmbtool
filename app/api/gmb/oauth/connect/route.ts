import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { createGmbOAuthAttempt, GmbOAuthError } from "@/lib/gmb/oauth";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function reply(body: Record<string, unknown>, status: number, retryAfter?: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      ...RESPONSE_HEADERS,
      ...(retryAfter === undefined ? {} : { "Retry-After": String(retryAfter) }),
    },
  });
}

export async function POST(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }

    const origin = new URL(site);
    const fetchSite = request.headers.get("sec-fetch-site");

    if (request.headers.get("origin") !== origin.origin ||
        (fetchSite !== null && fetchSite !== "same-origin")) {
      return reply({ error: "Forbidden origin." }, 403);
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return reply({ error: "Sign in to continue." }, 401);
    }

    if (process.env.GMB_ENABLED !== "true") {
      return reply({ error: "Google Business Profile integration is not available yet." }, 503);
    }

    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces")
      .select("id")
      .eq("owner_id", user.id)
      .maybeSingle<{ id: string }>();

    if (workspaceError) {
      Sentry.captureException(new Error("GBP OAuth workspace lookup failed."));
      return reply({ error: "Could not verify your workspace." }, 503);
    }

    if (!workspace) {
      return reply({ error: "Open your dashboard to create a workspace." }, 409);
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!supabaseUrl || !serviceKey) {
      return reply({ error: "Google Business Profile is not configured." }, 503);
    }

    const attempt = createGmbOAuthAttempt(workspace.id);
    const admin = createAdminClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    const { error: cleanupError } = await admin
      .from("gmb_oauth_states")
      .delete()
      .eq("workspace_id", workspace.id)
      .lte("expires_at", attempt.createdAt);

    if (cleanupError) {
      Sentry.captureException(new Error("GBP OAuth expired state cleanup failed."));
      return reply({ error: "Could not start Google connection." }, 503);
    }

    const { error: insertError } = await admin
      .from("gmb_oauth_states")
      .insert({
        workspace_id: workspace.id,
        state_hash: attempt.stateHash,
        code_verifier_ciphertext: attempt.codeVerifierCiphertext,
        created_at: attempt.createdAt,
        expires_at: attempt.expiresAt,
      });

    if (insertError) {
      if (insertError.code === "23505") {
        return reply({
          error: "A Google connection attempt is already active. Finish it or try again in 10 minutes.",
        }, 429, 600);
      }

      Sentry.captureException(new Error("GBP OAuth state persistence failed."));
      return reply({ error: "Could not start Google connection." }, 503);
    }

    const response = reply({ authorizationUrl: attempt.authorizationUrl }, 201);
    const secure = origin.protocol === "https:";

    response.cookies.set(
      secure ? "__Host-rankpulse-gmb-state" : "rankpulse-gmb-state",
      attempt.stateHash,
      {
        httpOnly: true,
        secure,
        path: "/",
        sameSite: "lax",
        maxAge: 600,
      },
    );

    return response;
  } catch (error) {
    if (error instanceof GmbOAuthError) {
      if (error.code === "disabled" || error.code === "not_configured") {
        return reply({ error: "Google Business Profile is not configured." }, 503);
      }
    }

    Sentry.captureException(new Error("GBP OAuth connect request failed."));
    return reply({ error: "Unable to start Google connection." }, 500);
  }
}
