import * as Sentry from "@sentry/nextjs";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { matchesContactFingerprint, verifiedContactFingerprints } from "@/lib/marketing/contact-identity";

export const metadata: Metadata = { title: "Trial and messaging preferences | RankPulse", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

const PAGE = "/settings/marketing";
const CHANNELS = [
  { id: "email", label: "Email" },
  { id: "whatsapp", label: "WhatsApp" },
  { id: "rcs", label: "RCS" },
  { id: "sms", label: "SMS" },
] as const;

type Channel = typeof CHANNELS[number]["id"];
type Trial = { started_at: string; ends_at: string; ended_at: string | null };
type Preference = { channel: Channel; granted: boolean; verified_at: string | null; changed_at: string; consent_version: string };
type StoredContact = { channel: Channel; changed_at: string; destination_fingerprint: string | null };
type Campaign = { channel: Channel; audited_at: string; created_at: string; consent_changed_at: string; drafts: unknown };
type DraftPreview = { stage: "audit" | "improvement" | "upgrade"; proposedAt: string; message: string };

const STAGE_LABELS = { audit: "Audit findings", improvement: "Improvement follow-up", upgrade: "Premium plan reminder" } as const;

function parseDrafts(value: unknown): DraftPreview[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) return null;
  const results: DraftPreview[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if ((row.stage !== "audit" && row.stage !== "improvement" && row.stage !== "upgrade") ||
        typeof row.proposedAt !== "string" || !Number.isFinite(Date.parse(row.proposedAt)) ||
        typeof row.message !== "string" || !row.message.startsWith("RankPulse: ") || row.message.length > 600 ||
        row.status !== "draft" || row.sent !== false || results.some(existing => existing.stage === row.stage)) return null;
    results.push({ stage: row.stage, proposedAt: row.proposedAt, message: row.message });
  }
  return results;
}

function trialDays(): number | null {
  const value = process.env.LEAD_TRIAL_DAYS ?? "";
  if (process.env.LEAD_TRIAL_ENABLED !== "true" || !/^[1-9][0-9]?$/.test(value)) return null;
  const days = Number(value);
  return days <= 30 ? days : null;
}

async function getWorkspace() {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return { status: "unauthenticated" } as const;
  const { data: workspace, error } = await supabase.from("workspaces").select("id").eq("owner_id", user.id).maybeSingle<{ id: string }>();
  if (error) throw new Error("Marketing workspace lookup failed.");
  if (!workspace) return { status: "no_workspace" } as const;
  return { status: "ready", supabase, workspaceId: workspace.id, user } as const;
}

async function startTrial() {
  "use server";

  let destination = PAGE + "?result=unavailable";
  try {
    const days = trialDays();
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (days !== null && url && key) {
      const context = await getWorkspace();
      if (context.status === "unauthenticated") destination = "/login";
      else if (context.status === "no_workspace") destination = "/dashboard";
      else {
        const { data: subscription, error: billingError } = await context.supabase.from("subscriptions").select("id").eq("workspace_id", context.workspaceId).maybeSingle<{ id: string }>();
        if (billingError) throw new Error("Trial subscription lookup failed.");
        if (subscription) destination = PAGE + "?result=not-eligible";
        else {
          const admin = createAdminClient(url, key, {
            auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
          });
          const now = Date.now();
          const { data: created, error } = await admin.from("lead_trials").upsert({
            workspace_id: context.workspaceId,
            started_at: new Date(now).toISOString(),
            ends_at: new Date(now + days * 86400000).toISOString(),
          }, { onConflict: "workspace_id", ignoreDuplicates: true }).select("workspace_id").maybeSingle<{ workspace_id: string }>();
          if (error) throw new Error("Trial creation failed.");
          destination = PAGE + (created ? "?result=trial-started" : "?result=trial-exists");
        }
      }
    }
  } catch {
    Sentry.captureException(new Error("Unable to start lead trial."));
  }
  redirect(destination);
}

async function savePreference(formData: FormData) {
  "use server";

  let destination = PAGE + "?result=unavailable";
  try {
    const channel = formData.get("channel");
    const granted = formData.get("granted");
    if (typeof channel !== "string" || !CHANNELS.some(item => item.id === channel) ||
        (granted !== "true" && granted !== "false")) {
      destination = PAGE + "?result=invalid";
    } else {
      const context = await getWorkspace();
      if (context.status === "unauthenticated") destination = "/login";
      else if (context.status === "no_workspace") destination = "/dashboard";
      else {
        const fingerprint = granted === "true" ? verifiedContactFingerprints(context.user, context.workspaceId)[channel as Channel] : undefined;
        const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (fingerprint && url && key) {
          const admin = createAdminClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
          const { data, error } = await admin.rpc("record_verified_lead_marketing_preference", {
            p_workspace_id: context.workspaceId,
            p_owner_id: context.user.id,
            p_channel: channel,
            p_destination_fingerprint: fingerprint,
          });
          if (error || data !== true) throw new Error("Verified marketing preference write failed.");
          destination = PAGE + "?result=verified";
        } else {
          const { error } = await context.supabase.rpc("record_lead_marketing_preference", {
            p_channel: channel,
            p_granted: granted === "true",
          });
          if (error) throw new Error("Marketing preference write failed.");
          destination = PAGE + "?result=" + (granted === "true" ? "allowed" : "revoked");
        }
      }
    }
  } catch {
    Sentry.captureException(new Error("Unable to save marketing preference."));
  }
  redirect(destination);
}

async function loadSettings() {
  try {
    const context = await getWorkspace();
    if (context.status !== "ready") return context;
    const { supabase, workspaceId } = context;
    const [trial, preferences, subscription, campaign] = await Promise.all([
      supabase.from("lead_trials").select("started_at, ends_at, ended_at").eq("workspace_id", workspaceId).maybeSingle<Trial>(),
      supabase.from("lead_marketing_preferences").select("channel, granted, verified_at, changed_at, consent_version").eq("workspace_id", workspaceId).returns<Preference[]>(),
      supabase.from("subscriptions").select("id").eq("workspace_id", workspaceId).maybeSingle<{ id: string }>(),
      supabase.from("lead_campaigns").select("channel, audited_at, created_at, consent_changed_at, drafts").eq("workspace_id", workspaceId).maybeSingle<Campaign>(),
    ]);
    if (trial.error || preferences.error || subscription.error) throw new Error("Trial settings lookup failed.");
    if (campaign.error) Sentry.captureException(new Error("Unable to read lead campaign history."));
    const rows = preferences.data ?? [];
    const fingerprints = verifiedContactFingerprints(context.user, workspaceId);
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const availableContacts = url && key ? CHANNELS.filter(channel => Boolean(fingerprints[channel.id])).map(channel => channel.id) : [];
    let verifiedChannels: Channel[] = [];
    if (url && key && availableContacts.length && rows.some(row => row.granted && row.verified_at)) {
      try {
        const admin = createAdminClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
        const { data: stored, error } = await admin.from("lead_marketing_preferences")
          .select("channel, changed_at, destination_fingerprint").eq("workspace_id", workspaceId).returns<StoredContact[]>();
        if (error || !Array.isArray(stored)) throw new Error("Contact verification lookup failed.");
        verifiedChannels = rows.filter(row => row.granted && row.verified_at && row.consent_version === "rankpulse-trial-marketing-v1" &&
          stored.some(contact => contact.channel === row.channel && contact.changed_at === row.changed_at &&
            matchesContactFingerprint(fingerprints[row.channel], contact.destination_fingerprint))).map(row => row.channel);
      } catch {
        Sentry.captureException(new Error("Unable to confirm current contact verification."));
      }
    }
    return { status: "ready", trial: trial.data, preferences: rows.map(row => ({ ...row, verifiedCurrent: verifiedChannels.includes(row.channel) })), availableContacts, hasSubscription: Boolean(subscription.data), campaign: campaign.error ? null : campaign.data, campaignUnavailable: Boolean(campaign.error) } as const;
  } catch {
    Sentry.captureException(new Error("Unable to load trial and messaging preferences."));
    return { status: "error" } as const;
  }
}

function dateLabel(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
  }).format(time) + " IST" : "Unavailable";
}

function trialStatus(trial: Trial | null): string {
  if (!trial) return "Not started";
  const start = Date.parse(trial.started_at);
  const end = Date.parse(trial.ends_at);
  const now = Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "Unavailable";
  if (trial.ended_at !== null || now >= end) return "Ended";
  return now < start ? "Scheduled" : "Active";
}

const notices = {
  allowed: "Preference saved. A confirmed account contact is required before verification.",
  verified: "Permission is linked to your verified account contact. Message delivery is not active.",
  revoked: "Preference withdrawn.",
  "trial-started": "Your trial has started. No payment was collected.",
  "trial-exists": "This workspace already has a trial record.",
  "not-eligible": "A subscription record already exists for this workspace.",
  unavailable: "The request could not be completed. Please try again later.",
  invalid: "Invalid preference request.",
} as const;

export default async function MarketingSettings({ searchParams }: { searchParams: Promise<{ result?: string }> }) {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) redirect("/login?error=configuration");
  const [loaded, params] = await Promise.all([loadSettings(), searchParams]);
  if (loaded.status === "unauthenticated") redirect("/login");
  if (loaded.status === "no_workspace") redirect("/dashboard");
  const days = trialDays();
  const campaign = loaded.status === "ready" ? loaded.campaign : null;
  const drafts = campaign ? parseDrafts(campaign.drafts) : null;
  const channelLabel = campaign ? CHANNELS.find(channel => channel.id === campaign.channel)?.label : null;
  const currentConsent = loaded.status === "ready" && campaign ? loaded.preferences.find(preference => preference.channel === campaign.channel) : undefined;
  const consentUnchanged = Boolean(currentConsent?.granted && currentConsent.verifiedCurrent && campaign && currentConsent.changed_at === campaign.consent_changed_at);
  const notice = typeof params.result === "string" && Object.hasOwn(notices, params.result) ? notices[params.result as keyof typeof notices] : null;

  return (
    <main className="min-h-screen">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-8">
          <Link href="/" className="text-xl font-semibold">RankPulse</Link>
          <Link href="/dashboard" className="text-sm font-medium text-primary hover:underline">Dashboard</Link>
        </div>
      </header>
      <section className="mx-auto max-w-5xl px-5 py-10 sm:px-8">
        <h1 className="text-3xl font-semibold tracking-tight">Trial and messaging preferences</h1>
        {notice && <p role="status" className="mt-5 rounded-lg border bg-card p-4 text-sm">{notice}</p>}
        {loaded.status === "error" ? <p role="alert" className="mt-6 rounded-xl border bg-card p-5 text-sm">These settings are temporarily unavailable. Please try again later.</p> : (
          <div className="mt-6 grid gap-5">
            <section className="rounded-xl border bg-card p-5 sm:p-7" aria-labelledby="trial-heading">
              <h2 id="trial-heading" className="text-lg font-semibold">Free trial</h2>
              <p className="mt-3 font-medium">{trialStatus(loaded.trial)}</p>
              {loaded.trial ? (
                <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
                  <div><dt className="text-muted-foreground">Started</dt><dd className="mt-1 font-medium">{dateLabel(loaded.trial.started_at)}</dd></div>
                  <div><dt className="text-muted-foreground">Scheduled end</dt><dd className="mt-1 font-medium">{dateLabel(loaded.trial.ends_at)}</dd></div>
                </dl>
              ) : loaded.hasSubscription ? <p className="mt-3 text-sm text-muted-foreground">A subscription record already exists for this workspace.</p> :
                days !== null && process.env.SUPABASE_SERVICE_ROLE_KEY ? (
                  <><p className="mt-3 text-sm text-muted-foreground">{days}-day trial enrollment for audit follow-ups. No payment is required. Existing feature limits stay in place.</p>
                    <form action={startTrial} className="mt-4"><button className="rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground" type="submit">Start free trial</button></form></>
                ) : <p className="mt-3 text-sm text-muted-foreground">Trial enrollment is not available yet.</p>}
            </section>
            <section className="rounded-xl border bg-card p-5 sm:p-7" aria-labelledby="preference-heading">
              <h2 id="preference-heading" className="text-lg font-semibold">Optional marketing messages</h2>
              <p className="mt-2 max-w-2xl text-sm text-muted-foreground">Choose where RankPulse may send personalized audit improvement tips, follow-up reminders and premium offers. This is optional and does not affect your account or free audit. You can withdraw permission at any time.</p>
              <div className="mt-5 divide-y">
                {CHANNELS.map(channel => {
                  const preference = loaded.preferences.find(item => item.channel === channel.id);
                  const allowed = preference?.granted === true;
                  const verified = allowed && preference?.verifiedCurrent === true;
                  const canVerify = loaded.availableContacts.includes(channel.id);
                  return (
                    <div key={channel.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
                      <div><p className="font-medium">{channel.label}</p><p className="mt-1 text-sm text-muted-foreground">{allowed ? verified ? "Allowed; current account contact verified" : canVerify ? "Allowed; reconfirm permission for current contact" : "Allowed; verified contact unavailable" : "Not allowed"}</p></div>
                      <div className="flex flex-wrap gap-2">
                        {allowed && !verified && canVerify && <form action={savePreference}>
                          <input name="channel" type="hidden" value={channel.id} />
                          <input name="granted" type="hidden" value="true" />
                          <button type="submit" className="rounded-lg border px-4 py-2 text-sm font-medium hover:bg-muted">Reconfirm permission<span className="sr-only"> via {channel.label}</span></button>
                        </form>}
                        <form action={savePreference}>
                          <input name="channel" type="hidden" value={channel.id} />
                          <input name="granted" type="hidden" value={allowed ? "false" : "true"} />
                          <button type="submit" className="rounded-lg border px-4 py-2 text-sm font-medium hover:bg-muted">{allowed ? "Withdraw permission" : "Allow promotional messages"}<span className="sr-only"> via {channel.label}</span></button>
                        </form>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="mt-4 text-sm text-muted-foreground">Delivery is not active. Email uses your confirmed account email; phone channels require a confirmed account phone. Changing the contact requires renewed permission. Phone OTP enrollment is not available here yet.</p>
            </section>
            <section className="rounded-xl border bg-card p-5 sm:p-7" aria-labelledby="campaign-heading">
              <h2 id="campaign-heading" className="text-lg font-semibold">Campaign draft history</h2>
              {loaded.campaignUnavailable || (campaign && (!drafts || !channelLabel)) ? (
                <p role="alert" className="mt-3 text-sm text-muted-foreground">Campaign history is temporarily unavailable.</p>
              ) : campaign && drafts && channelLabel ? (
                <>
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-sm"><span className="rounded-full bg-muted px-3 py-1 font-medium">Draft only</span><span>{channelLabel}</span><span className="text-muted-foreground">Audit: {dateLabel(campaign.audited_at)}</span></div>
                  <p className="mt-3 text-sm text-muted-foreground">{consentUnchanged ? "Eligibility and consent must be rechecked before any future delivery." : "Consent has changed or is unverified. These drafts are not eligible for delivery."} No messages have been sent.</p>
                  <ol className="mt-5 space-y-3">
                    {drafts.map(draft => (
                      <li key={draft.stage} className="rounded-lg border p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2"><p className="font-medium">{STAGE_LABELS[draft.stage]}</p><p className="text-xs text-muted-foreground">Proposed: {dateLabel(draft.proposedAt)}</p></div>
                        <p className="mt-3 break-words text-sm">{draft.message}</p>
                      </li>
                    ))}
                  </ol>
                </>
              ) : <p className="mt-3 text-sm text-muted-foreground">No campaign drafts yet. Drafts require a completed GBP audit, an active trial and verified marketing permission.</p>}
            </section>
          </div>
        )}
      </section>
    </main>
  );
}
