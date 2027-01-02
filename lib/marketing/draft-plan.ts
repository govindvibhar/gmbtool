import type { GmbAuditResult, GmbCheckId } from "../gmb/audit";

type Channel = "email" | "whatsapp" | "rcs" | "sms";

type LeadContext = {
  now: number;
  trialStartedAt: number;
  trialEndsAt: number;
  trialStatus: "active" | "inactive" | "unknown";
  subscriptionStatus: "not_paid" | "paid" | "unknown";
  consent: { channel: Channel; granted: boolean; verified: boolean } | null;
  auditedAt: number;
  audit: GmbAuditResult;
};

type Draft = {
  stage: "audit" | "improvement" | "upgrade";
  channel: Channel;
  proposedAt: string;
  checkId: GmbCheckId;
  message: string;
  status: "draft";
  sent: false;
  requiresUnsubscribe: true;
  requiresEligibilityRecheck: true;
};

const DAY = 86400000;
const FINDINGS = [
  {
    id: "merchant_voice",
    finding: "Google reports that merchant control is missing for your profile.",
    tip: "Review verification and ownership in your Google Business Profile manager.",
  },
  {
    id: "listing_health",
    finding: "Google returned a duplicate-location reference for your profile.",
    tip: "Review the duplicate through Google's official support process before changing your listing.",
  },
  {
    id: "primary_category",
    finding: "Your audit did not receive a primary business category.",
    tip: "Check that your primary category accurately describes your main business.",
  },
  {
    id: "business_name",
    finding: "Your audit did not receive a business name.",
    tip: "Confirm the profile uses the real name of your business.",
  },
  {
    id: "description",
    finding: "Your audit flagged the description length or an apparent link.",
    tip: "Review your description and keep it factual, concise and free of links.",
  },
] as const satisfies ReadonlyArray<{ id: GmbCheckId; finding: string; tip: string }>;

export function buildLeadConversionDrafts(context: LeadContext): Draft[] {
  const { now, trialStartedAt, trialEndsAt, trialStatus, subscriptionStatus, consent, auditedAt, audit } = context;
  if (trialStatus !== "active" || subscriptionStatus !== "not_paid" ||
      !consent || consent.granted !== true || consent.verified !== true ||
      !["email", "whatsapp", "rcs", "sms"].includes(consent.channel) ||
      ![now, trialStartedAt, trialEndsAt, auditedAt].every(Number.isSafeInteger) ||
      trialStartedAt < 0 || trialStartedAt > auditedAt || auditedAt > now ||
      now >= trialEndsAt || now - auditedAt > DAY || trialEndsAt > 8640000000000000 ||
      audit.version !== 1) return [];

  const confirmed = FINDINGS.filter((finding) =>
    audit.checks.filter((check) => check.id === finding.id).length === 1 &&
    audit.checks.some((check) => check.id === finding.id && check.status === "issue"),
  );
  const first = confirmed[0];
  if (!first) return [];

  const drafts: Draft[] = [];
  const append = (stage: Draft["stage"], at: number, checkId: GmbCheckId, message: string) => {
    if (at < now || at >= trialEndsAt || (drafts.length > 0 &&
        at - Date.parse(drafts[drafts.length - 1].proposedAt) < 2 * DAY)) return;
    drafts.push({
      stage,
      channel: consent.channel,
      proposedAt: new Date(at).toISOString(),
      checkId,
      message: `RankPulse: ${message}`,
      status: "draft",
      sent: false,
      requiresUnsubscribe: true,
      requiresEligibilityRecheck: true,
    });
  };

  append("audit", now, first.id,
    `${first.finding} ${first.tip} Open your RankPulse audit for the details.`);

  const second = confirmed[1];
  if (second) {
    append("improvement", now + 2 * DAY, second.id,
      `Your recent audit also found: ${second.finding} ${second.tip} Review your RankPulse action plan.`);
  }

  append("upgrade", Math.min(now + 5 * DAY, trialEndsAt - DAY), first.id,
    "Want help tracking profile improvements? Recheck your RankPulse audit and explore the available premium options.");

  return drafts;
}
