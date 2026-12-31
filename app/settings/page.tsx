import * as Sentry from "@sentry/nextjs";
import { Activity, CreditCard } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { billingPlans, formatMonthlyPrice, isBillingPlan } from "@/lib/billing/plans";
import { createClient } from "@/lib/supabase/server";
import { BillingActionButton } from "@/components/billing-action-button";

export const metadata: Metadata = { title: "Billing settings | RankPulse" };
export const dynamic = "force-dynamic";

type Workspace = { id: string; name: string };
type Subscription = { plan: string; status: string; current_period_end: string | null; stripe_livemode: boolean; stripe_customer_id: string | null };

async function loadSettings() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return { status: "unauthenticated" } as const;
    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id, name").eq("owner_id", user.id).maybeSingle<Workspace>();
    if (workspaceError) throw workspaceError;
    if (!workspace) return { status: "no_workspace" } as const;
    const { data: subscription, error: billingError } = await supabase.from("subscriptions").select("plan, status, current_period_end, stripe_livemode, stripe_customer_id").eq("workspace_id", workspace.id).maybeSingle<Subscription>();
    if (billingError) throw billingError;
    return { status: "ready", workspace, subscription } as const;
  } catch (error) {
    Sentry.captureException(error);
    return { status: "error" } as const;
  }
}

function periodLabel(value: string | null): string {
  if (!value) return "Not available";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat("en-IN", { dateStyle: "long", timeZone: "Asia/Kolkata" }).format(date) : "Not available";
}

export default async function SettingsPage() {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) redirect("/login?error=configuration");
  const result = await loadSettings();
  if (result.status === "unauthenticated") redirect("/login");
  if (result.status === "no_workspace") redirect("/dashboard");
  const subscription = result.status === "ready" ? result.subscription : null;
  const plan = subscription && isBillingPlan(subscription.plan) ? subscription.plan : null;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const portalEnabled = process.env.STRIPE_CHECKOUT_ENABLED === "true" && Boolean(stripeKey && /^(sk|rk)_test_/.test(stripeKey) && subscription?.stripe_customer_id && !subscription.stripe_livemode && process.env.STRIPE_WEBHOOK_SECRET && process.env.SUPABASE_SERVICE_ROLE_KEY);

  return (
    <main className="min-h-screen">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-5 py-4 sm:px-8">
          <Link href="/" className="flex items-center gap-2 text-xl font-semibold"><Activity className="size-6 text-primary" aria-hidden="true" />RankPulse</Link>
          <Link href="/dashboard" className="text-sm font-medium text-primary hover:underline">Dashboard</Link>
        </div>
      </header>
      <section className="mx-auto max-w-5xl px-5 py-10 sm:px-8">
        <h1 className="text-3xl font-semibold tracking-tight">Billing settings</h1>
        {result.status === "error" ? <p role="alert" className="mt-6 rounded-xl border bg-card p-5 text-sm">Unable to load billing details. Please try again later.</p> : (
          <section className="mt-6 rounded-xl border bg-card p-5 sm:p-7" aria-labelledby="subscription-heading">
            <div className="flex items-center gap-3"><CreditCard className="size-6 text-primary" aria-hidden="true" /><h2 id="subscription-heading" className="text-lg font-semibold">Your subscription</h2></div>
            <p className="mt-2 text-sm text-muted-foreground">{result.workspace.name}</p>
            {subscription && plan ? (
              <>
                <div className="mt-6 grid gap-5 sm:grid-cols-3">
                  <div><p className="text-sm text-muted-foreground">Current plan</p><p className="mt-1 text-lg font-semibold">{billingPlans[plan].name}</p><p className="mt-1 text-sm">{formatMonthlyPrice(plan)} / month</p></div>
                  <div><p className="text-sm text-muted-foreground">Status</p><p className="mt-1 font-medium capitalize">{subscription.status.replaceAll("_", " ")}</p>{!subscription.stripe_livemode && <p className="mt-1 text-sm text-muted-foreground">Test subscription</p>}</div>
                  <div><p className="text-sm text-muted-foreground">Current period ends</p><p className="mt-1 font-medium">{periodLabel(subscription.current_period_end)}</p></div>
                </div>
                <div className="mt-6 max-w-sm space-y-4">
                  <BillingActionButton kind="portal" enabled={portalEnabled} />
                  {portalEnabled && <p className="text-sm text-muted-foreground">Manage your test subscription, payment details and invoices in Stripe.</p>}
                  {["canceled", "incomplete_expired"].includes(subscription.status) && <Link href="/pricing" className="inline-flex text-sm font-medium text-primary hover:underline">View plans</Link>}
                </div>
              </>
            ) : (
              <div className="mt-6"><p className="font-medium">No subscription yet</p><p className="mt-2 text-sm text-muted-foreground">Explore the available plans for your workspace.</p><Link href="/pricing" className="mt-5 inline-flex rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground hover:opacity-90">View plans</Link></div>
            )}
          </section>
        )}
      </section>
    </main>
  );
}
