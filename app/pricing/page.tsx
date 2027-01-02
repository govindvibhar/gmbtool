import type { Metadata } from "next";
import Link from "next/link";
import { Activity, Check } from "lucide-react";
import { billingPlans, formatMonthlyPrice, type BillingPlan } from "@/lib/billing/plans";
import { BillingActionButton } from "@/components/billing-action-button";

export const metadata: Metadata = {
  title: "Pricing | RankPulse",
  description: "Preview RankPulse subscription pricing and implemented SEO tools.",
};

export const dynamic = "force-dynamic";

const planDetails: Record<BillingPlan, { description: string; features: string[] }> = {
  starter: {
    description: "For local businesses getting started with search optimization.",
    features: ["Website SEO audits (up to 10 pages per run)", "Technical SEO score, issue list and PDF report", "Connected Google Business Profile audit (requires Google API access)"],
  },
  pro: {
    description: "For growing businesses and agencies managing local visibility.",
    features: ["Starter tools", "Answer and AI search readiness reports", "Optimization suggestions and editable drafts", "Review management and owner-approved post tools (requires Google API access)"],
  },
};

const planOrder: BillingPlan[] = ["starter", "pro"];

export default function PricingPage() {
  const key = process.env.STRIPE_SECRET_KEY;
  const testMode = Boolean(key && /^(sk|rk)_test_/.test(key));
  const checkoutEnabled = process.env.STRIPE_CHECKOUT_ENABLED === "true" && testMode && Boolean(process.env.STRIPE_PRICE_STARTER && process.env.STRIPE_PRICE_PRO && process.env.STRIPE_WEBHOOK_SECRET && process.env.SUPABASE_SERVICE_ROLE_KEY);
  return (
    <main className="min-h-screen">
      <header className="mx-auto flex max-w-6xl items-center justify-between border-b px-6 py-5">
        <Link href="/" className="flex items-center gap-2 text-xl font-semibold tracking-tight">
          <Activity className="size-7 text-primary" aria-hidden="true" />
          RankPulse
        </Link>
        <Link href="/login" className="text-sm font-medium text-primary hover:underline">Sign in</Link>
      </header>
      <section className="mx-auto max-w-4xl px-6 py-14 sm:py-20">
        <div className="mx-auto max-w-2xl text-center">
          <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Subscription preview</h1>
          <p className="mt-4 text-base leading-7 text-muted-foreground">Proposed monthly pricing in Indian rupees. We are testing subscriptions and plan availability before launch.</p>
        </div>
        <div className="mt-10 grid gap-5 sm:grid-cols-2">
          {planOrder.map((plan) => (
            <article key={plan} className={`flex flex-col rounded-2xl border bg-card p-6 sm:p-8 ${plan === "pro" ? "border-primary" : ""}`}>
              <h2 className="text-xl font-semibold">{billingPlans[plan].name}</h2>
              <p className="mt-2 min-h-12 text-sm leading-6 text-muted-foreground">{planDetails[plan].description}</p>
              <p className="mt-6 flex items-baseline gap-2"><span className="text-4xl font-semibold tracking-tight">{formatMonthlyPrice(plan)}</span><span className="text-sm text-muted-foreground">/ month</span></p>
              <h3 className="mt-7 text-sm font-semibold">Implemented tools in this plan preview</h3>
              <ul className="mt-4 flex-1 space-y-3">
                {planDetails[plan].features.map((feature) => (
                  <li key={feature} className="flex items-start gap-3 text-sm"><Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />{feature}</li>
                ))}
              </ul>
              <div className="mt-8 space-y-3">
                <BillingActionButton kind="checkout" plan={plan} enabled={checkoutEnabled} />
                <Link href="/signup" className="block text-center text-sm font-medium text-primary hover:underline">Create an account</Link>
              </div>
            </article>
          ))}
        </div>
        <p className="mt-6 text-center text-sm leading-6 text-muted-foreground">Some implemented tools are still disabled or require a configured provider and live verification. Planned introductory offer: one website audit and one Google Business Profile audit per new account. Availability and limits will be confirmed before launch.</p>
        <p role="status" className="mt-4 text-center text-sm text-muted-foreground">{checkoutEnabled ? "Test checkout is enabled. No real payment will be collected. Sign in and open your dashboard before choosing a plan." : "Subscriptions are not yet available. No payment is collected when you create an account."}</p>
      </section>
    </main>
  );
}
