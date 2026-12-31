import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Workspace = { id: string };
type Customer = { stripe_customer_id: string | null; stripe_livemode: boolean };

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site) return reply({ error: "Billing is unavailable" }, 503);
    const origin = new URL(site);
    if (origin.username || origin.password || (origin.protocol !== "https:" && !(origin.protocol === "http:" && origin.hostname === "localhost")) || request.headers.get("origin") !== origin.origin) return reply({ error: "Forbidden origin" }, 403);

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to manage billing" }, 401);

    const key = process.env.STRIPE_SECRET_KEY;
    if (process.env.STRIPE_CHECKOUT_ENABLED !== "true" || !key || !/^(sk|rk)_(test|live)_/.test(key)) return reply({ error: "Billing is not available yet" }, 503);

    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id").eq("owner_id", user.id).maybeSingle<Workspace>();
    if (workspaceError) throw workspaceError;
    if (!workspace) return reply({ error: "Workspace unavailable" }, 409);

    const { data: billing, error: billingError } = await supabase.from("subscriptions").select("stripe_customer_id, stripe_livemode").eq("workspace_id", workspace.id).maybeSingle<Customer>();
    if (billingError) throw billingError;
    if (!billing?.stripe_customer_id || !/^cus_[A-Za-z0-9]+$/.test(billing.stripe_customer_id) || billing.stripe_livemode !== /^(sk|rk)_live_/.test(key)) return reply({ error: "No matching billing account" }, 409);

    const form = new URLSearchParams({ customer: billing.stripe_customer_id, return_url: `${origin.origin}/settings` });
    const response = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Billing portal request failed (HTTP ${response.status})`);
    const session: unknown = await response.json();
    if (typeof session !== "object" || session === null || !("url" in session) || typeof session.url !== "string") throw new Error("Invalid billing portal response");
    const portal = new URL(session.url);
    if (portal.protocol !== "https:" || portal.hostname !== "billing.stripe.com" || portal.username || portal.password || portal.port) throw new Error("Invalid billing portal URL");

    return reply({ url: portal.toString() }, 200);
  } catch (error) {
    Sentry.captureException(error);
    return reply({ error: "Unable to open billing portal. Please try again later." }, 500);
  }
}
