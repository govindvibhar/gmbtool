import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { isBillingPlan } from "@/lib/billing/plans";
import { createCheckoutSession } from "@/lib/billing/stripe";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Workspace = { id: string };
type Subscription = { status: string };
type Reservation = { idempotency_key: string; plan: string };

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || request.headers.get("origin") !== new URL(site).origin) return reply({ error: "Forbidden origin" }, 403);
    if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return reply({ error: "Expected JSON request" }, 415);

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue" }, 401);

    if (process.env.STRIPE_CHECKOUT_ENABLED !== "true" || !process.env.STRIPE_SECRET_KEY || !process.env.STRIPE_WEBHOOK_SECRET) {
      return reply({ error: "Checkout is not available yet" }, 503);
    }

    let body: unknown;
    try {
      const content = await request.text();
      if (content.length > 512) return reply({ error: "Request too large" }, 413);
      body = JSON.parse(content);
    } catch {
      return reply({ error: "Invalid request" }, 400);
    }
    if (typeof body !== "object" || body === null || !("plan" in body) || !isBillingPlan(body.plan)) return reply({ error: "Invalid plan" }, 400);
    const plan = body.plan;

    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id").eq("owner_id", user.id).maybeSingle<Workspace>();
    if (workspaceError) throw workspaceError;
    if (!workspace) return reply({ error: "Open your dashboard to create a workspace" }, 409);

    const { data: subscription, error: subscriptionError } = await supabase.from("subscriptions").select("status").eq("workspace_id", workspace.id).maybeSingle<Subscription>();
    if (subscriptionError) throw subscriptionError;
    if (subscription && !["canceled", "incomplete_expired"].includes(subscription.status)) {
      return reply({ error: "Manage your existing subscription in settings" }, 409);
    }

    const { data: reservation, error: reservationError } = await supabase.rpc("reserve_billing_checkout", { p_workspace_id: workspace.id, p_plan: plan }).single<Reservation>();
    if (reservationError || !reservation) throw reservationError ?? new Error("Checkout reservation unavailable");
    if (reservation.plan !== plan) return reply({ error: "Another checkout is already pending for this workspace" }, 409);

    const session = await createCheckoutSession({ workspaceId: workspace.id, plan, idempotencyKey: reservation.idempotency_key });
    return reply({ url: session.url }, 200);
  } catch (error) {
    Sentry.captureException(error);
    return reply({ error: "Unable to start checkout. Please try again later." }, 500);
  }
}
