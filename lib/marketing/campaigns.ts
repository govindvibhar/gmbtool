import "server-only";
import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { GmbAuditResult } from "../gmb/audit";
import { buildLeadConversionDrafts } from "./draft-plan";
import { matchesContactFingerprint, type ContactFingerprints, type MarketingChannel } from "./contact-identity";

const CHANNEL_PRIORITY = ["email", "whatsapp", "rcs", "sms"] as const;
const CONSENT_VERSION = "rankpulse-trial-marketing-v1";
const DEADLINE_MS = 4000;

type TrialRecord = { started_at: string; ends_at: string; ended_at: string | null };
type Preference = {
  channel: MarketingChannel;
  granted: boolean;
  changed_at: string;
  verified_at: string | null;
  consent_version: string;
  destination_fingerprint: string | null;
};
type CampaignContext = {
  workspaceId: string;
  ownerId: string;
  profileId: string;
  connectionId: string;
  connectionVersion: string;
  auditedAt: string;
  audit: GmbAuditResult;
  contactFingerprints?: ContactFingerprints;
};

export type LeadCampaignStatus = "disabled" | "ineligible" | "created" | "exists" | "unavailable";

export async function persistLeadCampaignDrafts(admin: SupabaseClient, context: CampaignContext): Promise<LeadCampaignStatus> {
  if (process.env.LEAD_CAMPAIGN_DRAFTS_ENABLED !== "true") return "disabled";
  if (!CHANNEL_PRIORITY.some(channel => context.contactFingerprints?.[channel])) return "ineligible";

  try {
    const signal = AbortSignal.timeout(DEADLINE_MS);
    const [trial, preferences, subscription] = await Promise.all([
      admin.from("lead_trials").select("started_at, ends_at, ended_at")
        .eq("workspace_id", context.workspaceId).abortSignal(signal).maybeSingle<TrialRecord>(),
      admin.from("lead_marketing_preferences").select("channel, granted, changed_at, verified_at, consent_version, destination_fingerprint")
        .eq("workspace_id", context.workspaceId).abortSignal(signal).returns<Preference[]>(),
      admin.from("subscriptions").select("id").eq("workspace_id", context.workspaceId)
        .abortSignal(signal).maybeSingle<{ id: string }>(),
    ]);
    if (trial.error || preferences.error || subscription.error) throw new Error("Campaign eligibility lookup failed.");
    if (!trial.data || trial.data.ended_at !== null || subscription.data || !Array.isArray(preferences.data)) return "ineligible";

    const now = Date.now();
    const eligible = preferences.data.filter(preference => {
      const changed = Date.parse(preference.changed_at);
      const verified = preference.verified_at === null ? NaN : Date.parse(preference.verified_at);
      return preference.granted === true && preference.consent_version === CONSENT_VERSION &&
        Number.isFinite(changed) && Number.isFinite(verified) && changed <= verified && verified <= now &&
        matchesContactFingerprint(context.contactFingerprints?.[preference.channel], preference.destination_fingerprint);
    });
    const channel = CHANNEL_PRIORITY.find(candidate => eligible.filter(preference => preference.channel === candidate).length === 1);
    const preference = eligible.find(candidate => candidate.channel === channel);
    if (!channel || !preference) return "ineligible";

    const drafts = buildLeadConversionDrafts({
      now,
      trialStartedAt: Date.parse(trial.data.started_at),
      trialEndsAt: Date.parse(trial.data.ends_at),
      trialStatus: "active",
      subscriptionStatus: "not_paid",
      consent: { channel, granted: true, verified: true },
      auditedAt: Date.parse(context.auditedAt),
      audit: context.audit,
    });
    if (!drafts.length) return "ineligible";
    if (signal.aborted) return "unavailable";

    const { data, error } = await admin.rpc("save_lead_campaign_drafts", {
      p_workspace_id: context.workspaceId,
      p_owner_id: context.ownerId,
      p_profile_id: context.profileId,
      p_connection_id: context.connectionId,
      p_connection_version: context.connectionVersion,
      p_channel: channel,
      p_consent_changed_at: preference.changed_at,
      p_audited_at: context.auditedAt,
      p_drafts: drafts,
    }).abortSignal(signal);
    if (error || (data !== "created" && data !== "exists" && data !== "ineligible")) throw new Error("Campaign draft persistence failed.");
    return data;
  } catch {
    Sentry.captureException(new Error("Unable to prepare lead campaign drafts."));
    return "unavailable";
  }
}
