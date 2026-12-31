import * as Sentry from "@sentry/nextjs";
import { Activity, Globe, LogOut, Settings, ShieldCheck } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { logout } from "@/app/auth/actions";

export const metadata: Metadata = { title: "Dashboard | RankPulse" };
export const dynamic = "force-dynamic";

type Workspace = { id: string; name: string };
type Site = { id: string; url: string };

async function loadDashboard() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return { status: "unauthenticated" } as const;

    const { error: createError } = await supabase.from("workspaces").upsert({ owner_id: user.id, name: "My workspace" }, { onConflict: "owner_id", ignoreDuplicates: true });
    if (createError) throw createError;

    const { data: workspace, error: workspaceError } = await supabase.from("workspaces").select("id, name").eq("owner_id", user.id).single<Workspace>();
    if (workspaceError || !workspace) throw workspaceError ?? new Error("Workspace not found");

    const { data: sites, error: sitesError } = await supabase.from("sites").select("id, url").eq("workspace_id", workspace.id).order("created_at", { ascending: false }).returns<Site[]>();
    if (sitesError) throw sitesError;

    return { status: "ready", workspace, sites: sites ?? [], email: user.email ?? "Account" } as const;
  } catch (error) {
    Sentry.captureException(error);
    return { status: "error" } as const;
  }
}

export default async function Dashboard({ searchParams }: { searchParams: Promise<{ error?: string; checkout?: string }> }) {
  const { error, checkout } = await searchParams;
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) redirect("/login?error=configuration");
  const result = await loadDashboard();
  if (result.status === "unauthenticated") redirect("/login");

  return (
    <main className="min-h-screen">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8">
          <Link href="/" className="flex items-center gap-2 text-xl font-semibold"><Activity className="size-6 text-primary" aria-hidden="true" />RankPulse</Link>
          <nav aria-label="Workspace navigation" className="flex flex-wrap items-center gap-3 sm:gap-5">
            <Link href="/pricing" className="text-sm font-medium text-primary hover:underline">Pricing</Link>
            <Link href="/settings" className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"><Settings className="size-4" aria-hidden="true" /> Billing settings</Link>
            <form action={logout}><button type="submit" className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium hover:bg-muted"><LogOut className="size-4" aria-hidden="true" /> Sign out</button></form>
          </nav>
        </div>
      </header>
      <section className="mx-auto max-w-6xl px-5 py-10 sm:px-8">
        {error === "logout" && <p role="alert" className="mb-4 rounded-lg border p-3 text-sm">Sign-out failed. Please try again.</p>}
        {checkout === "success" && <p role="status" className="mb-4 rounded-lg border bg-card p-4 text-sm">You have returned from checkout. Your subscription status is confirmed separately by Stripe. <Link href="/settings" className="font-medium text-primary underline">Check billing status</Link>.</p>}
        {result.status === "error" ? <div role="alert" className="rounded-xl border bg-card p-6"><h1 className="text-xl font-semibold">Workspace unavailable</h1><p className="mt-2 text-sm text-muted-foreground">Your workspace could not be loaded. Please try again later.</p></div> : <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div><p className="text-sm text-muted-foreground">Workspace</p><h1 className="mt-1 text-3xl font-semibold tracking-tight">{result.workspace.name}</h1><p className="mt-2 break-all text-sm text-muted-foreground">{result.email}</p></div>
            <span className="inline-flex items-center gap-2 rounded-full bg-accent px-3 py-2 text-xs font-medium text-accent-foreground"><ShieldCheck className="size-4" aria-hidden="true" /> Authenticated</span>
          </div>
          <div className="mt-8 grid gap-4 sm:grid-cols-2">
            <article className="rounded-xl border bg-card p-5"><Globe className="mb-4 size-6 text-primary" aria-hidden="true" /><p className="text-sm text-muted-foreground">Websites</p><p className="mt-2 text-3xl font-semibold tabular-nums">{result.sites.length}</p></article>
            <article className="rounded-xl border bg-card p-5"><Settings className="mb-4 size-6 text-primary" aria-hidden="true" /><p className="text-sm text-muted-foreground">Workspace status</p><p className="mt-2 text-lg font-semibold">Ready</p></article>
          </div>
          <section className="mt-6 rounded-xl border bg-card p-5 sm:p-6"><h2 className="text-lg font-semibold">Your websites</h2>{result.sites.length === 0 ? <p className="mt-3 text-sm text-muted-foreground">No websites added yet. Website management will be available with the audit module.</p> : <ul className="mt-4 divide-y">{result.sites.map(site => <li key={site.id} className="break-all py-3 text-sm">{site.url}</li>)}</ul>}</section>
        </>}
      </section>
    </main>
  );
}
