"use client";

import { isAiProvider, isAiProviderModel } from "@/lib/ai/models";

import * as Sentry from "@sentry/nextjs";
import { CheckCircle2, ChevronDown, Copy, ExternalLink, Flag, LoaderCircle, MapPin, MessageSquare, Search, ShieldCheck, Sparkles, Star, Unplug } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { GmbPostScheduler } from "@/components/gmb-post-scheduler";
import { GmbCreateProfile, GmbVerifyProfile } from "@/components/gmb-onboarding";
import { GmbPostManager } from "@/components/gmb-post-manager";
import { GmbProfileCompleteness } from "@/components/gmb-profile-completeness";
import { GmbReviewShare } from "@/components/gmb-review-share";
import { validatedGoogleReviewUri } from "@/lib/gmb/review-link";
import { GmbPerformance } from "@/components/gmb-performance";
import { GmbPerformanceReport } from "@/components/gmb-performance-report";
import { GmbLocationDirectory } from "@/components/gmb-location-directory";
import { GmbRankTracker } from "@/components/gmb-rank-tracker";
import { GmbActionChecklist, parseGmbActionPlan } from "@/components/gmb-action-checklist";
import type { GmbActionPlan } from "@/lib/gmb/action-plan";
import type { GmbAuditCheck, GmbAuditResult, GmbCheckStatus, GmbSeverity } from "@/lib/gmb/audit";
import type { GmbAccount, GmbLocationSummary, GmbPage } from "@/lib/gmb/client";
import type { GmbFixDraft, GmbFixField } from "@/lib/gmb/fix-draft";
import type { GmbReview, GmbReviewPage } from "@/lib/gmb/reviews";
import type { GmbReplyLanguage, GmbReplyTone, GmbReviewReplyDraft } from "@/lib/gmb/review-reply";

type ConnectionStatus = "connected" | "disconnected" | "reconnect_required" | "unavailable";
type Action = "connect" | "disconnect" | "accounts" | "locations" | "audit" | "fix" | "reviews" | "review-draft" | "review-publish";
type ReviewEditor = {
  reviewId: string;
  tone: GmbReplyTone;
  language: GmbReplyLanguage;
  draft: GmbReviewReplyDraft | null;
  copied: boolean | null;
  approvedText: string | null;
};
type ReviewsResponse = GmbReviewPage & { fetchedAt: string; alerts: { state: "baseline" | "checked" | "unavailable"; newIds: string[] } | null };
type ReplyFilter = "all" | "replied" | "unreplied";
type RatingFilter = "all" | "1" | "2" | "3" | "4" | "5" | "unknown";
type AuditResponse = { locationName: string; audit: GmbAuditResult; reviewUri: string | null; auditedAt: string; actionPlan: GmbActionPlan | null };
type PageKind = "accounts" | "locations";

interface GmbDashboardProps {
  enabled: boolean;
  connectionStatus: ConnectionStatus;
  callbackStatus?: string;
  performanceEnabled?: boolean;
  replyPublishEnabled?: boolean;
  postScheduleEnabled?: boolean;
  postDeleteEnabled?: boolean;
  postRepublishEnabled?: boolean;
  onboardingEnabled?: boolean;
  rankEnabled?: boolean;
}

const buttonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";
const secondaryClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-4 py-2.5 text-sm font-medium transition hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";
const selectClass = "min-h-11 w-full appearance-none rounded-lg border bg-card py-2.5 pl-3 pr-9 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60";
const fixFields = new Set<string>(["primary_category", "description", "regular_hours", "special_hours"]);
const draftReasons = new Set<string>(["disabled", "not_configured", "rate_limit", "timeout", "provider_error", "invalid_response"]);
const GOOGLE_REVIEWS_TOOL_URL = "https://support.google.com/business/workflow/9945796";
const GOOGLE_REVIEW_HELP_URL = "https://support.google.com/business/answer/4596773";
const GOOGLE_REVIEW_POLICY_URL = "https://support.google.com/contributionpolicy/answer/7400114";
const reportReasons = {
  fake_engagement: { label: "Suspected fake engagement", guidance: "Identify reliable evidence that the feedback does not reflect a real experience or involves paid or coordinated activity. A missing customer record alone is not proof." },
  spam: { label: "Spam or promotion", guidance: "Identify irrelevant advertising, repeated promotional material or another specific spam indicator." },
  off_topic: { label: "Off-topic content", guidance: "Explain how the content is unrelated to an experience at this location." },
  harassment: { label: "Harassment or offensive content", guidance: "Identify the relevant policy and describe the offending behavior without repeating abusive language." },
  privacy: { label: "Personal information", guidance: "Describe the privacy issue without copying or revealing the personal information itself." },
  conflict: { label: "Conflict of interest", guidance: "Explain the verified relationship or other factual evidence of bias. Do not assume a reviewer is a competitor." },
} as const;
type ReportReason = keyof typeof reportReasons;
type ReportMode = "report" | "appeal";
const GOOGLE_PERMISSIONS_URL = "https://myaccount.google.com/connections";
const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const checkIds = new Set([
  "business_name", "primary_category", "phone", "website", "address_service_area", "regular_hours",
  "special_hours", "description", "services", "merchant_voice", "operating_status", "listing_health",
]);
const statuses: Record<GmbCheckStatus, { label: string; style: string }> = {
  pass: { label: "Passed", style: "bg-accent text-accent-foreground" },
  issue: { label: "Needs fix", style: "bg-destructive/10 text-destructive" },
  review: { label: "Review", style: "bg-amber-50 text-amber-800" },
  unknown: { label: "Not verified", style: "bg-muted text-muted-foreground" },
  not_applicable: { label: "Not applicable", style: "bg-muted text-muted-foreground" },
};
const severityOrder: Record<GmbSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

const callbackMessages: Record<string, string> = {
  connected: "Google Business Profile connected successfully.",
  already_connected: "Your Google account is already connected.",
  connection_changed: "Your Google connection changed. Refresh and try again.",
  denied: "Google permissions were declined. You can connect again when ready.",
  expired: "The Google connection attempt expired. Please start a new connection.",
  invalid_request: "The Google connection request could not be verified. Please try again.",
  sign_in_required: "Sign in again before connecting your Google account.",
  workspace_required: "Open the dashboard to create your workspace first.",
  unavailable: "Google Business Profile is currently unavailable.",
  permission_required: "The required Google permissions were not granted. Connect again and review the permission screen.",
  retry: "Google could not complete the connection. Please try again.",
  failed: "The Google connection could not be saved. Please try again.",
};

class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function nullableText(value: unknown, max: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid GBP response text.");
  return value;
}

function parsePage<T>(data: unknown, kind: PageKind, parseItem: (value: unknown) => T): GmbPage<T> {
  const value = object(data);
  if (!value || value.kind !== kind || !Array.isArray(value.items) ||
      value.items.length > (kind === "accounts" ? 20 : 50)) throw new Error("Invalid GBP selection response.");
  const token = value.nextPageToken;
  if (token !== null && (typeof token !== "string" || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token))) {
    throw new Error("Invalid GBP page token.");
  }
  return { items: value.items.map(parseItem), nextPageToken: token };
}

function parseAccount(value: unknown): GmbAccount {
  const account = object(value);
  if (!account || typeof account.name !== "string" || !ACCOUNT.test(account.name)) throw new Error("Invalid GBP account.");
  return {
    name: account.name,
    accountName: nullableText(account.accountName, 512),
    type: nullableText(account.type, 64),
    role: nullableText(account.role, 64),
  };
}

function parseLocation(value: unknown): GmbLocationSummary {
  const location = object(value);
  if (!location || typeof location.name !== "string" || !LOCATION.test(location.name)) throw new Error("Invalid GBP location.");
  return { name: location.name, title: nullableText(location.title, 512) };
}

function parseCheck(value: unknown): GmbAuditCheck {
  const check = object(value);
  if (!check || typeof check.id !== "string" || !checkIds.has(check.id) ||
      typeof check.label !== "string" || check.label.length > 100 ||
      typeof check.status !== "string" || !Object.hasOwn(statuses, check.status) ||
      typeof check.weight !== "number" || !Number.isInteger(check.weight) || check.weight <= 0 || check.weight > 100 ||
      typeof check.evidence !== "string" || check.evidence.length > 1000 ||
      (check.severity !== null && (typeof check.severity !== "string" || !Object.hasOwn(severityOrder, check.severity)))) {
    throw new Error("Invalid GBP audit check.");
  }
  return {
    id: check.id as GmbAuditCheck["id"],
    label: check.label,
    status: check.status as GmbCheckStatus,
    weight: check.weight,
    evidence: check.evidence,
    severity: check.severity as GmbSeverity | null,
    fix: nullableText(check.fix, 2000),
  };
}

function integer(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) throw new Error("Invalid GBP audit metric.");
  return value;
}

function parseAudit(data: unknown, expectedName: string): AuditResponse {
  const value = object(data);
  const audit = object(value?.audit);
  if (!value || value.locationName !== expectedName || typeof value.auditedAt !== "string" ||
      !Number.isFinite(Date.parse(value.auditedAt)) || !audit || audit.version !== 1 ||
      audit.totalChecks !== 12 || !Array.isArray(audit.checks) || audit.checks.length !== 12) {
    throw new Error("Invalid GBP audit response.");
  }
  const checks = audit.checks.map(parseCheck);
  const count = (status: GmbCheckStatus) => checks.filter((check) => check.status === status).length;
  if (new Set(checks.map((check) => check.id)).size !== 12 || checks.reduce((sum, check) => sum + check.weight, 0) !== 100) {
    throw new Error("Invalid GBP audit checks.");
  }
  const issues = checks.filter((check) => check.status === "issue" || check.status === "review").sort((a, b) =>
    Number(a.status === "review") - Number(b.status === "review") ||
    severityOrder[a.severity ?? "low"] - severityOrder[b.severity ?? "low"] || b.weight - a.weight);
  const parsedAudit: GmbAuditResult = {
    version: 1,
    score: audit.score === null ? null : integer(audit.score, 100),
    coveragePercent: integer(audit.coveragePercent, 100),
    assessedChecks: count("pass") + count("issue"),
    totalChecks: 12,
    passedChecks: count("pass"),
    issueCount: count("issue"),
    reviewCount: count("review"),
    unknownCount: count("unknown"),
    notApplicableCount: count("not_applicable"),
    checks,
    issues,
  };
  return {
    locationName: expectedName,
    auditedAt: value.auditedAt,
    reviewUri: validatedGoogleReviewUri(value.reviewUri),
    audit: parsedAudit,
    actionPlan: value.actionPlanStatus === "ready" ? parseGmbActionPlan(value.actionPlan, parsedAudit, value.auditedAt) : null,
  };
}

function isFixField(field: string): field is GmbFixField {
  return fixFields.has(field);
}

function parseFixDraft(data: unknown, field: GmbFixField): GmbFixDraft {
  const value = object(data);
  const clean = (item: unknown, max: number): item is string =>
    typeof item === "string" && Boolean(item.trim()) && item.length <= max &&
    !/[<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)/i.test(item);
  if (!value || value.status !== "completed" || value.field !== field || value.requiresReview !== true ||
      !clean(value.instructions, 800) || !clean(value.draft, 750) || !clean(value.verification, 500)) {
    throw new Error("Invalid GBP fix draft response.");
  }
  const draft = { field, instructions: value.instructions, draft: value.draft, verification: value.verification, requiresReview: true as const };
  if (isAiProvider(value.source) && isAiProviderModel(value.source, value.model)) {
    return { ...draft, source: value.source, model: value.model };
  }
  if (value.source === "template" && typeof value.reason === "string" && draftReasons.has(value.reason)) {
    return { ...draft, source: "template", reason: value.reason as Extract<GmbFixDraft, { source: "template" }>["reason"] };
  }
  throw new Error("Invalid GBP draft source.");
}

function isReplyTone(value: unknown): value is GmbReplyTone {
  return value === "appreciative" || value === "balanced" || value === "concerned";
}

function isReplyLanguage(value: unknown): value is GmbReplyLanguage {
  return value === "en" || value === "hi";
}

function parseReviewDraft(data: unknown, tone: GmbReplyTone, language: GmbReplyLanguage): GmbReviewReplyDraft {
  const value = object(data);
  if (!value || value.status !== "completed" || value.tone !== tone || value.language !== language ||
      value.requiresReview !== true || typeof value.draft !== "string" || !value.draft.trim() ||
      value.draft.length > 600 || /[<>\x00-\x1f\x7f]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)/i.test(value.draft)) {
    throw new Error("Invalid GBP review reply draft.");
  }
  const draft = { tone, language, draft: value.draft, requiresReview: true as const };
  if (isAiProvider(value.source) && isAiProviderModel(value.source, value.model)) {
    return { ...draft, source: value.source, model: value.model };
  }
  if (value.source === "template" && typeof value.reason === "string" && draftReasons.has(value.reason)) {
    return { ...draft, source: "template", reason: value.reason as Extract<GmbReviewReplyDraft, { source: "template" }>["reason"] };
  }
  throw new Error("Invalid GBP review draft source.");
}

function validPublishText(value: string): boolean {
  return Boolean(value.trim()) && value === value.trim() && value.length <= 600 &&
    new TextEncoder().encode(value).byteLength <= 4096 &&
    !/[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)/i.test(value);
}

function parsePublishedReply(data: unknown, accountName: string, locationName: string, reviewId: string, approvedText: string): NonNullable<GmbReview["reply"]> {
  const value = object(data);
  const reply = object(value?.reply);
  if (!value || value.status !== "published" || value.accountName !== accountName ||
      value.locationName !== locationName || value.reviewId !== reviewId ||
      !reply || reply.comment !== approvedText) {
    throw new Error("Google reply publishing could not be confirmed.");
  }
  return { comment: approvedText, updatedAt: dateText(reply.updatedAt) };
}

function dateText(value: unknown): string {
  if (typeof value !== "string" || value.length > 40 || !Number.isFinite(Date.parse(value))) {
    throw new Error("Invalid GBP review date.");
  }
  return value;
}

function parseReviews(data: unknown, accountName: string, locationName: string): ReviewsResponse {
  const value = object(data);
  if (!value || value.kind !== "reviews" || value.accountName !== accountName || value.locationName !== locationName ||
      !Array.isArray(value.items) || value.items.length > 20 ||
      typeof value.totalReviewCount !== "number" || !Number.isSafeInteger(value.totalReviewCount) ||
      value.totalReviewCount < value.items.length ||
      (value.averageRating !== null && (typeof value.averageRating !== "number" || !Number.isFinite(value.averageRating) ||
        value.averageRating < 1 || value.averageRating > 5 || value.totalReviewCount === 0)) ||
      (value.nextPageToken !== null && (typeof value.nextPageToken !== "string" ||
        value.nextPageToken.length > 4096 || !/^[\x21-\x7e]+$/.test(value.nextPageToken)))) {
    throw new Error("Invalid GBP reviews response.");
  }
  const items: GmbReview[] = value.items.map((item) => {
    const review = object(item);
    if (!review || typeof review.reviewId !== "string" || !/^[A-Za-z0-9_-]{1,512}={0,2}$/.test(review.reviewId) ||
        (review.rating !== null && (typeof review.rating !== "number" || !Number.isInteger(review.rating) ||
          review.rating < 1 || review.rating > 5))) {
      throw new Error("Invalid GBP review.");
    }
    let reply: GmbReview["reply"] = null;
    if (review.reply !== null) {
      const raw = object(review.reply);
      if (!raw || typeof raw.comment !== "string" || !raw.comment.trim() || raw.comment.length > 4096) {
        throw new Error("Invalid GBP reply.");
      }
      reply = { comment: raw.comment, updatedAt: dateText(raw.updatedAt) };
    }
    return {
      reviewId: review.reviewId,
      rating: review.rating as GmbReview["rating"],
      comment: nullableText(review.comment, 16384),
      createdAt: dateText(review.createdAt),
      updatedAt: dateText(review.updatedAt),
      reply,
    };
  });
  if (new Set(items.map((item) => item.reviewId)).size !== items.length) throw new Error("Duplicate GBP reviews.");
  const alerts = value.alerts == null ? null : object(value.alerts);
  if (value.alerts != null && (!alerts || !["baseline", "checked", "unavailable"].includes(String(alerts.state)) ||
      !Array.isArray(alerts.newIds) || alerts.newIds.length > items.length ||
      alerts.newIds.some((id) => typeof id !== "string" || !items.some((item) => item.reviewId === id)))) {
    throw new Error("Invalid GBP review alerts.");
  }
  return {
    items,
    alerts: alerts ? { state: alerts.state as NonNullable<ReviewsResponse["alerts"]>["state"], newIds: alerts.newIds as string[] } : null,
    averageRating: value.averageRating,
    totalReviewCount: value.totalReviewCount,
    nextPageToken: value.nextPageToken,
    fetchedAt: dateText(value.fetchedAt),
  };
}

function formatReviewDate(value: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
  }).format(new Date(value)) + " IST";
}

function mergeItems<T extends { name: string }>(previous: T[], next: T[]): T[] {
  return [...new Map([...previous, ...next].map((item) => [item.name, item])).values()].slice(0, 1000);
}

async function post(path: string, body: Record<string, unknown> | null, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(path === "/api/gmb/oauth/disconnect" ? { "X-RankPulse-Action": "disconnect-gmb" } : {}),
      ...(path === "/api/gmb/reviews/publish" ? { "X-RankPulse-Action": "publish-gmb-reply" } : {}),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
    cache: "no-store",
    redirect: "error",
    signal,
  });
  let data: unknown = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const error = object(data);
    const message = typeof error?.error === "string" && error.error.length <= 300
      ? error.error : "The request could not be completed. Try again later.";
    throw new ApiError(message, response.status, typeof error?.code === "string" ? error.code : null);
  }
  if (data === null) throw new Error("Invalid GBP response.");
  return data;
}

function isReportReason(value: unknown): value is ReportReason {
  return typeof value === "string" && Object.hasOwn(reportReasons, value);
}

function makeReportDraft(reason: ReportReason, mode: ReportMode, evidence: string): string {
  const facts = evidence.trim();
  if (!facts || facts.length > 800 || !isReportReason(reason) || (mode !== "report" && mode !== "appeal")) {
    throw new Error("Invalid review report details.");
  }
  return [
    mode === "appeal" ? "I request reconsideration of the decision on my previously reported review." : "I request a policy review of this Google Business Profile review.",
    `Possible policy concern: ${reportReasons[reason].label}.`,
    `Relevant facts and evidence: ${facts}`,
    "Please assess the evidence against Google Maps content policies and remove the review only if it violates those policies. Thank you.",
  ].join("\n\n");
}

function ReviewReportAssistant({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  const id = useId();
  const [reason, setReason] = useState<ReportReason | "">("");
  const [mode, setMode] = useState<ReportMode>("report");
  const [evidence, setEvidence] = useState("");
  const [policyChecked, setPolicyChecked] = useState(false);
  const [factsChecked, setFactsChecked] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState<boolean | null>(null);
  const ready = reason !== "" && Boolean(evidence.trim()) && policyChecked && factsChecked;

  function resetDraft() {
    setDraft("");
    setCopied(null);
  }

  function generate() {
    if (!ready || busy) return;
    try {
      setDraft(makeReportDraft(reason, mode, evidence));
      setCopied(null);
    } catch {
      Sentry.captureException(new Error("GBP review report draft generation failed."));
    }
  }

  async function copy() {
    if (!ready || !draft.trim() || busy) return;
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section aria-label="Review reporting assistant" className="min-w-0 space-y-4 rounded-lg border bg-background p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-2 text-sm font-semibold"><Flag className="size-4 text-primary" aria-hidden="true" /> Report a policy violation</h4>
        <button type="button" className={secondaryClass} onClick={onClose} disabled={busy}>Close</button>
      </div>
      <p className="text-sm text-muted-foreground">A negative rating is not evidence of a fake review. Report only when you have a genuine policy concern. RankPulse does not determine whether a review is fake.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={id + "-mode"} className="block text-sm font-medium">Action</label>
          <select id={id + "-mode"} value={mode} disabled={busy} className={`${selectClass} appearance-auto pr-3`} onChange={(event) => {
            const value = event.target.value;
            if (value === "report" || value === "appeal") { setMode(value); resetDraft(); }
          }}><option value="report">New report</option><option value="appeal">One-time appeal (if eligible)</option></select>
        </div>
        <div className="space-y-1">
          <label htmlFor={id + "-reason"} className="block text-sm font-medium">Policy concern</label>
          <select id={id + "-reason"} value={reason} disabled={busy} className={`${selectClass} appearance-auto pr-3`} onChange={(event) => {
            const value = event.target.value;
            if (value === "" || isReportReason(value)) { setReason(value); setFactsChecked(false); resetDraft(); }
          }}><option value="">Choose a concern</option>{Object.entries(reportReasons).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}</select>
        </div>
      </div>
      {reason !== "" && <p className="rounded-lg bg-muted p-3 text-sm">{reportReasons[reason].guidance}</p>}
      {mode === "appeal" && <p className="text-sm text-muted-foreground">Check the Google decision first. Submit an appeal only if Google shows that the review is eligible and you can explain why the decision should be reconsidered.</p>}
      <div className="space-y-1">
        <label htmlFor={id + "-evidence"} className="block text-sm font-medium">Evidence summary</label>
        <textarea id={id + "-evidence"} value={evidence} maxLength={800} rows={4} disabled={busy}
          className="w-full resize-y rounded-lg border bg-card p-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
          placeholder="Describe specific verified facts and supporting evidence. Do not include private customer information."
          onChange={(event) => { setEvidence(event.target.value); setFactsChecked(false); resetDraft(); }} />
        <p className="text-right text-xs tabular-nums text-muted-foreground">{evidence.length}/800</p>
      </div>
      <div className="space-y-3">
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={policyChecked} disabled={busy} onChange={(event) => { setPolicyChecked(event.target.checked); resetDraft(); }} /><span>I reviewed the <a href={GOOGLE_REVIEW_POLICY_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline">Google Maps content policies</a>.</span></label>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={factsChecked} disabled={busy} onChange={(event) => { setFactsChecked(event.target.checked); resetDraft(); }} /><span>My report is based on factual evidence, not simply disagreement with a customer or a low rating.</span></label>
      </div>
      {!draft ? <button type="button" className={buttonClass} disabled={busy || !ready} onClick={generate}>Prepare {mode === "appeal" ? "appeal" : "report"} draft</button> : (
        <div className="space-y-2">
          <label htmlFor={id + "-draft"} className="block text-sm font-medium">Draft for reference</label>
          <textarea id={id + "-draft"} value={draft} readOnly rows={7} className="w-full resize-y rounded-lg border bg-card p-3 text-sm" />
          <button type="button" className={secondaryClass} disabled={busy || !ready} onClick={() => void copy()}><Copy className="size-4" aria-hidden="true" /> Copy draft</button>
          {copied !== null && <p role="status" className="text-xs text-muted-foreground">{copied ? "Draft copied." : "Clipboard unavailable. Select and copy manually."}</p>}
        </div>
      )}
      <div className="space-y-2 border-t pt-3">
        <a href={GOOGLE_REVIEWS_TOOL_URL} target="_blank" rel="noopener noreferrer" className={secondaryClass}>Open Google Reviews Management Tool <ExternalLink className="size-4" aria-hidden="true" /></a>
        <p className="text-xs text-muted-foreground">Select the correct business and review on Google. Choose the matching reason or eligible appeal, and submit yourself. The draft is for reference if Google asks for details. Check the decision in the same tool. RankPulse does not submit, store, or track this report; Google decides whether removal is warranted.</p>
        <a href={GOOGLE_REVIEW_HELP_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-primary underline">Reporting and appeal instructions <ExternalLink className="size-3" aria-hidden="true" /></a>
      </div>
    </section>
  );
}

function Score({ audit }: { audit: GmbAuditResult }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <div className="rounded-xl border bg-background p-4">
        <p className="text-sm font-medium text-muted-foreground">Profile health</p>
        <p className="mt-2 text-3xl font-semibold tabular-nums">{audit.score ?? "—"}{audit.score !== null && <span className="text-base font-normal text-muted-foreground"> / 100</span>}</p>
        {audit.score !== null && <div role="progressbar" aria-label="Profile health score" aria-valuemin={0} aria-valuemax={100} aria-valuenow={audit.score} className="mt-3 h-2 overflow-hidden rounded-full bg-muted"><div className={`h-full rounded-full ${audit.score >= 80 ? "bg-primary" : audit.score >= 50 ? "bg-amber-500" : "bg-destructive"}`} style={{ width: `${audit.score}%` }} /></div>}
        {audit.score === null && <p className="mt-2 text-xs text-muted-foreground">Not enough verified information to score.</p>}
      </div>
      <div className="rounded-xl border bg-background p-4">
        <p className="text-sm font-medium text-muted-foreground">Data coverage</p>
        <p className="mt-2 text-3xl font-semibold tabular-nums">{audit.coveragePercent}%</p>
        <p className="mt-2 text-xs text-muted-foreground">{audit.assessedChecks} of 12 checks scored</p>
      </div>
      <div className="rounded-xl border bg-background p-4">
        <p className="text-sm font-medium text-muted-foreground">Needs attention</p>
        <p className="mt-2 text-3xl font-semibold tabular-nums">{audit.issueCount + audit.reviewCount}</p>
        <p className="mt-2 text-xs text-muted-foreground">{audit.issueCount} fixes · {audit.reviewCount} reviews</p>
      </div>
    </div>
  );
}

export function GmbDashboard({ enabled, connectionStatus, callbackStatus, performanceEnabled = false, replyPublishEnabled = false, postScheduleEnabled = false, postDeleteEnabled = false, postRepublishEnabled = false, onboardingEnabled = false, rankEnabled = false }: GmbDashboardProps) {
  const router = useRouter();
  const accountId = useId();
  const locationId = useId();
  const inFlight = useRef(false);
  const schedulerInFlight = useRef(false);
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  const postManagerInFlight = useRef(false);
  const [postManagerBusy, setPostManagerBusy] = useState(false);
  const performanceInFlight = useRef(false);
  const [performanceBusy, setPerformanceBusy] = useState(false);
  const checklistInFlight = useRef(false);
  const [checklistBusy, setChecklistBusy] = useState(false);
  const [override, setOverride] = useState<ConnectionStatus | null>(null);
  const status = override ?? connectionStatus;
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<GmbAccount[]>([]);
  const [locations, setLocations] = useState<GmbLocationSummary[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [locationsLoaded, setLocationsLoaded] = useState(false);
  const [locationDirectoryVersion, setLocationDirectoryVersion] = useState(0);
  const [accountName, setAccountName] = useState("");
  const [locationName, setLocationName] = useState("");
  const [accountCursor, setAccountCursor] = useState<string | null>(null);
  const [locationCursor, setLocationCursor] = useState<string | null>(null);
  const [result, setResult] = useState<AuditResponse | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnectedNotice, setDisconnectedNotice] = useState(false);
  const [drafts, setDrafts] = useState<Partial<Record<GmbFixField, GmbFixDraft>>>({});
  const [draftField, setDraftField] = useState<GmbFixField | null>(null);
  const [copyStatus, setCopyStatus] = useState<{ field: GmbFixField; success: boolean } | null>(null);
  const [reviews, setReviews] = useState<ReviewsResponse | null>(null);
  const [reviewsPage, setReviewsPage] = useState(1);
  const [replyFilter, setReplyFilter] = useState<ReplyFilter>("all");
  const [ratingFilter, setRatingFilter] = useState<RatingFilter>("all");
  const reviewRatingId = useId();
  const reviewReplyId = useId();
  const reviewEditorId = useId();
  const [reviewEditor, setReviewEditor] = useState<ReviewEditor | null>(null);
  const [reportReviewId, setReportReviewId] = useState<string | null>(null);
  const [publishAttempted, setPublishAttempted] = useState<Set<string>>(() => new Set());
  const [publishNotice, setPublishNotice] = useState<string | null>(null);

  function clearReviews() {
    setReviews(null);
    setReviewEditor(null);
    setReportReviewId(null);
    setPublishAttempted(new Set());
    setPublishNotice(null);
    setReviewsPage(1);
    setReplyFilter("all");
    setRatingFilter("all");
  }

  function clearDrafts() {
    setDrafts({});
    setDraftField(null);
    setCopyStatus(null);
  }

  function clearLocations() {
    setLocations([]);
    setLocationsLoaded(false);
    setLocationName("");
    setLocationCursor(null);
    setResult(null);
    setShowAll(false);
    clearDrafts();
    clearReviews();
  }

  function clearSelections() {
    setAccounts([]);
    setAccountsLoaded(false);
    setAccountName("");
    setAccountCursor(null);
    clearLocations();
  }

  function onSchedulerBusyChange(next: boolean) {
    schedulerInFlight.current = next;
    setSchedulerBusy(next);
  }

  function onPostManagerBusyChange(next: boolean) {
    postManagerInFlight.current = next;
    setPostManagerBusy(next);
  }

  function onPerformanceBusyChange(next: boolean) {
    performanceInFlight.current = next;
    setPerformanceBusy(next);
  }

  function onChecklistBusyChange(next: boolean) {
    checklistInFlight.current = next;
    setChecklistBusy(next);
  }

  function onPerformanceConnectionChanged() {
    clearSelections();
    setOverride("unavailable");
    setError("Your Google connection changed or needs attention. Refresh the connection status and reconnect if needed.");
    router.refresh();
  }

  function onPostConnectionChanged() {
    clearSelections();
    setOverride("unavailable");
    setError("Your Google connection changed. Check your posts in Google and refresh the connection status before making another post request.");
    router.refresh();
  }

  async function execute(action: Action, job: (signal: AbortSignal) => Promise<void>) {
    if (!enabled || inFlight.current || schedulerInFlight.current || postManagerInFlight.current || performanceInFlight.current || checklistInFlight.current) return;
    inFlight.current = true;
    setPending(action);
    setError(null);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), action === "review-publish" ? 65000 : 32000);
    try {
      await job(controller.signal);
    } catch (failure) {
      if (action === "disconnect") {
        clearSelections();
        setConfirmDisconnect(false);
        setOverride("unavailable");
        router.refresh();
      }
      if (failure instanceof ApiError) {
        if (failure.status === 401) {
          clearSelections();
          router.push("/login");
          return;
        }
        if (failure.code === "connection_required" || failure.code === "reconnect_required" || failure.code === "connection_changed") {
          clearSelections();
          setOverride(failure.code === "reconnect_required" ? "reconnect_required" : "unavailable");
          router.refresh();
        }
        setError(failure.message);
      } else if (controller.signal.aborted) {
        setError(action === "review-publish" ? "Publishing was not confirmed. Refresh reviews and check Google before trying again." : "The request timed out. Please try again.");
      } else {
        Sentry.captureException(new Error("GBP dashboard request failed."));
        setError(action === "review-publish" ? "Publishing was not confirmed. Refresh reviews and check Google before trying again." : "Unable to complete the request. Please try again.");
      }
    } finally {
      window.clearTimeout(timeout);
      inFlight.current = false;
      setPending(null);
    }
  }

  function connect() {
    if (status !== "disconnected" && status !== "reconnect_required") return;
    void execute("connect", async (signal) => {
      const data = object(await post("/api/gmb/oauth/connect", null, signal));
      if (typeof data?.authorizationUrl !== "string") throw new Error("Invalid Google authorization response.");
      const target = new URL(data.authorizationUrl);
      if (target.origin !== "https://accounts.google.com" || target.pathname !== "/o/oauth2/v2/auth" ||
          target.username || target.password || target.hash) throw new Error("Invalid Google authorization URL.");
      window.location.assign(target.href);
    });
  }

  function disconnect() {
    if (!confirmDisconnect || (status !== "connected" && status !== "reconnect_required")) return;
    void execute("disconnect", async (signal) => {
      const data = object(await post("/api/gmb/oauth/disconnect", null, signal));
      if (data?.status !== "disconnected" || data.googlePermissionRevoked !== false ||
          data.googlePermissionsUrl !== GOOGLE_PERMISSIONS_URL) {
        throw new Error("Invalid GBP disconnect response.");
      }
      clearSelections();
      setConfirmDisconnect(false);
      setOverride("disconnected");
      setDisconnectedNotice(true);
      router.refresh();
    });
  }

  function loadAccounts(append = false) {
    if (status !== "connected" || (append && !accountCursor)) return;
    void execute("accounts", async (signal) => {
      const page = parsePage(await post("/api/gmb/locations", { kind: "accounts", ...(append ? { pageToken: accountCursor } : {}) }, signal), "accounts", parseAccount);
      setAccounts((previous) => mergeItems(append ? previous : [], page.items));
      setAccountCursor(page.nextPageToken);
      setAccountsLoaded(true);
      if (!append || accounts.length === 0) {
        setAccountName(page.items[0]?.name ?? "");
        clearLocations();
      }
    });
  }

  function selectLocation(next: string) {
    if (status !== "connected" || !enabled || confirmDisconnect || inFlight.current || schedulerInFlight.current ||
        postManagerInFlight.current || performanceInFlight.current || checklistInFlight.current || !LOCATION.test(next) || next === locationName ||
        !locations.some((location) => location.name === next)) return;
    setLocationName(next);
    setResult(null);
    setShowAll(false);
    clearDrafts();
    clearReviews();
    setError(null);
  }

  function loadLocations(append = false) {
    if (status !== "connected" || !ACCOUNT.test(accountName) || (append && (!locationCursor || locations.length >= 1000))) return;
    void execute("locations", async (signal) => {
      const page = parsePage(await post("/api/gmb/locations", { kind: "locations", accountName, ...(append ? { pageToken: locationCursor } : {}) }, signal), "locations", parseLocation);
      setLocations((previous) => mergeItems(append ? previous : [], page.items));
      setLocationCursor(page.nextPageToken);
      setLocationsLoaded(true);
      if (!append) setLocationDirectoryVersion((version) => version + 1);
      if (!append || locations.length === 0) {
        setLocationName(page.items[0]?.name ?? "");
        setResult(null);
        setShowAll(false);
        clearDrafts();
        clearReviews();
      }
    });
  }

  function runAudit() {
    if (status !== "connected" || !enabled || confirmDisconnect || inFlight.current || schedulerInFlight.current ||
        postManagerInFlight.current || performanceInFlight.current || checklistInFlight.current ||
        !LOCATION.test(locationName) || !locations.some((location) => location.name === locationName)) return;
    setResult(null);
    setShowAll(false);
    clearDrafts();
    void execute("audit", async (signal) => {
      setResult(parseAudit(await post("/api/gmb/audit", { locationName }, signal), locationName));
    });
  }

  function loadReviews(next = false) {
    if (status !== "connected" || inFlight.current || !ACCOUNT.test(accountName) ||
        !LOCATION.test(locationName) || !locations.some((location) => location.name === locationName) ||
        (next && !reviews?.nextPageToken)) return;
    void execute("reviews", async (signal) => {
      const page = parseReviews(await post("/api/gmb/reviews", {
        accountName, locationName, ...(next ? { pageToken: reviews?.nextPageToken } : {}),
      }, signal), accountName, locationName);
      setReviewEditor(null);
      setReportReviewId(null);
      setPublishAttempted(new Set());
      setPublishNotice(null);
      setReviews(page);
      setReviewsPage(next ? reviewsPage + 1 : 1);
    });
  }

  function openReviewDraft(reviewId: string) {
    if (status !== "connected" || inFlight.current || reviewEditor ||
        !reviews?.items.some((review) => review.reviewId === reviewId && !review.reply)) return;
    setReviewEditor({ reviewId, tone: "balanced", language: "en", draft: null, copied: null, approvedText: null });
  }

  function generateReviewDraft() {
    const editor = reviewEditor;
    if (status !== "connected" || inFlight.current || !editor || editor.draft ||
        !reviews?.items.some((review) => review.reviewId === editor.reviewId && !review.reply)) return;
    const { reviewId, tone, language } = editor;
    void execute("review-draft", async (signal) => {
      const draft = parseReviewDraft(await post("/api/gmb/reviews/draft", { tone, language }, signal), tone, language);
      setReviewEditor((current) => current?.reviewId === reviewId && current.tone === tone && current.language === language
        ? { ...current, draft, copied: null, approvedText: null } : current);
    });
  }

  async function copyReviewDraft() {
    const editor = reviewEditor;
    if (status !== "connected" || inFlight.current || !editor?.draft?.draft.trim()) return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(editor.draft.draft);
      copied = true;
    } catch {
      copied = false;
    }
    setReviewEditor((current) => current === editor ? { ...current, copied } : current);
  }

  function publishReviewReply(review: GmbReview) {
    const editor = reviewEditor;
    if (!enabled || !replyPublishEnabled || status !== "connected" || inFlight.current ||
        !editor?.draft || editor.reviewId !== review.reviewId || review.reply ||
        publishAttempted.has(review.reviewId) || !ACCOUNT.test(accountName) || !LOCATION.test(locationName) ||
        !reviews?.items.some((item) => item.reviewId === review.reviewId && !item.reply && item.updatedAt === review.updatedAt)) return;
    const approvedReply = editor.draft.draft;
    if (editor.approvedText !== approvedReply || !validPublishText(approvedReply)) return;
    setPublishAttempted((previous) => new Set([...previous, review.reviewId]));
    setPublishNotice(null);
    setReviewEditor({ ...editor, approvedText: null });
    void execute("review-publish", async (signal) => {
      const published = parsePublishedReply(await post("/api/gmb/reviews/publish", {
        accountName, locationName, reviewId: review.reviewId, expectedUpdatedAt: review.updatedAt,
        approvedReply, confirmed: true,
      }, signal), accountName, locationName, review.reviewId, approvedReply);
      setReviews((current) => current ? {
        ...current,
        items: current.items.map((item) => item.reviewId === review.reviewId ? { ...item, reply: published } : item),
      } : current);
      setReviewEditor(null);
      setPublishNotice("Google confirmed your reply was published. Refresh reviews to see the latest provider data.");
    });
  }

  function renderReviewDraft(review: GmbReview) {
    if (review.reply) return null;
    const editor = reviewEditor?.reviewId === review.reviewId ? reviewEditor : null;
    if (!editor) return (
      <button type="button" className={secondaryClass} disabled={busy || reviewEditor !== null} onClick={() => openReviewDraft(review.reviewId)}>
        <Sparkles className="size-4 text-primary" aria-hidden="true" /> AI reply
      </button>
    );
    const loading = pending === "review-draft";
    return (
      <section aria-label="Review reply editor" className="min-w-0 space-y-3 rounded-lg border bg-background p-3 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" aria-hidden="true" /> Reply assistant</h4>
          <button type="button" className={secondaryClass} disabled={busy} onClick={() => setReviewEditor(null)}>Close draft</button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={reviewEditorId + "-tone"} className="block text-sm font-medium">Tone</label>
            <select id={reviewEditorId + "-tone"} className={`${selectClass} appearance-auto pr-3`} disabled={busy} value={editor.tone}
              onChange={(event) => { const tone = event.target.value; if (isReplyTone(tone)) setReviewEditor({ ...editor, tone, draft: null, copied: null, approvedText: null }); }}>
              <option value="appreciative">Appreciative</option>
              <option value="balanced">Balanced</option>
              <option value="concerned">Concerned / complaint</option>
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor={reviewEditorId + "-language"} className="block text-sm font-medium">Language</label>
            <select id={reviewEditorId + "-language"} className={`${selectClass} appearance-auto pr-3`} disabled={busy} value={editor.language}
              onChange={(event) => { const language = event.target.value; if (isReplyLanguage(language)) setReviewEditor({ ...editor, language, draft: null, copied: null, approvedText: null }); }}>
              <option value="en">English</option><option value="hi">हिंदी</option>
            </select>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">Choose a tone that fits the feedback. Only your selected tone and language are sent to the draft service, not the review.</p>
        {!editor.draft ? (
          <button type="button" className={buttonClass} disabled={busy} onClick={generateReviewDraft}>
            {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Sparkles className="size-4" aria-hidden="true" />}
            {loading ? "Generating reply…" : "Generate reply"}
          </button>
        ) : (
          <div className="space-y-3">
            <p role="status" className="text-xs font-medium text-muted-foreground">{editor.draft.source !== "template" ? `AI-generated draft · ${editor.draft.source}` : "Standard reply template · AI unavailable"}</p>
            <label htmlFor={reviewEditorId + "-text"} className="block text-sm font-medium">Edit reply</label>
            <textarea id={reviewEditorId + "-text"} value={editor.draft.draft} maxLength={600} rows={5} disabled={busy}
              className="w-full resize-y rounded-lg border bg-card p-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
              onChange={(event) => { if (editor.draft) setReviewEditor({ ...editor, draft: { ...editor.draft, draft: event.target.value }, copied: null, approvedText: null }); }} />
            <p className="text-right text-xs tabular-nums text-muted-foreground">{editor.draft.draft.length}/600</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={secondaryClass} disabled={busy || !editor.draft.draft.trim()} onClick={() => void copyReviewDraft()}><Copy className="size-4" aria-hidden="true" /> Copy reply</button>
              <button type="button" className={secondaryClass} disabled={busy} onClick={() => setReviewEditor({ ...editor, draft: null, copied: null, approvedText: null })}>New draft</button>
            </div>
            {editor.copied !== null && <p role="status" className="text-xs text-muted-foreground">{editor.copied ? "Reply copied." : "Clipboard unavailable. Select and copy the text manually."}</p>}
            {replyPublishEnabled && (
              <div className="space-y-3 rounded-lg border bg-card p-3">
                <p className="text-sm font-semibold">Publish on Google</p>
                <p className="text-xs text-muted-foreground">This reply will be publicly visible on the selected business review. Check the wording, facts and Google content policies first. Do not include private customer details.</p>
                {publishAttempted.has(review.reviewId) ? (
                  <p role="status" className="text-sm text-muted-foreground">{pending === "review-publish" ? "Waiting for Google to confirm…" : "A publish attempt was made. Refresh reviews and verify the reply on Google before attempting again."}</p>
                ) : (
                  <>
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" disabled={busy || !validPublishText(editor.draft.draft)}
                        checked={editor.approvedText === editor.draft.draft}
                        onChange={(event) => setReviewEditor({ ...editor, approvedText: event.target.checked ? editor.draft?.draft ?? null : null })} />
                      <span>I am authorized by this business to publish this exact reply to this review, and have verified the wording.</span>
                    </label>
                    {Boolean(editor.draft.draft.trim()) && !validPublishText(editor.draft.draft) && <p className="text-xs text-destructive">Use plain text up to 600 characters, without links, HTML, or leading and trailing whitespace.</p>}
                    <button type="button" className={buttonClass}
                      disabled={busy || editor.approvedText !== editor.draft.draft || !validPublishText(editor.draft.draft)}
                      onClick={() => publishReviewReply(review)}>
                      <CheckCircle2 className="size-4" aria-hidden="true" /> Approve &amp; Publish
                    </button>
                  </>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{replyPublishEnabled ? "Drafts are cleared when you close this editor or change the review list." : "Live publishing is not enabled. Review the text and verify facts before posting manually. Drafts are cleared when you close this editor or change the review list."}</p>
          </div>
        )}
      </section>
    );
  }

  function generateFix(field: GmbFixField) {
    if (status !== "connected" || inFlight.current || drafts[field] || !result?.audit.issues.some((check) => check.id === field)) return;
    setDraftField(field);
    setCopyStatus(null);
    void execute("fix", async (signal) => {
      const draft = parseFixDraft(await post("/api/gmb/fix", { field }, signal), field);
      setDrafts((previous) => ({ ...previous, [field]: draft }));
    });
  }

  async function copyDraft(field: GmbFixField) {
    const draft = drafts[field]?.draft;
    if (!draft || inFlight.current || status !== "connected") return;
    try {
      await navigator.clipboard.writeText(draft);
      setCopyStatus({ field, success: true });
    } catch {
      setCopyStatus({ field, success: false });
    }
  }

  function renderFix(check: GmbAuditCheck) {
    if (!isFixField(check.id) || (check.status !== "issue" && check.status !== "review")) return null;
    const field = check.id;
    const draft = drafts[field];
    const loading = pending === "fix" && draftField === field;
    const copy = copyStatus?.field === field ? copyStatus : null;
    return (
      <div className="space-y-3">
        {!draft ? (
          <button type="button" className={secondaryClass} disabled={busy} onClick={() => generateFix(field)}>
            {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Sparkles className="size-4 text-primary" aria-hidden="true" />}
            {loading ? "Generating draft…" : "Generate AI fix"}
          </button>
        ) : (
          <section aria-label={`${check.label} fix draft`} className="space-y-3 rounded-lg border bg-background p-3 sm:p-4">
            <h6 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" aria-hidden="true" />{draft.source !== "template" ? `AI fix draft · ${draft.source}` : "Standard fix template"}</h6>
            {draft.source === "template" && <p className="text-xs text-muted-foreground">AI is unavailable. Use this standard template instead.</p>}
            <p className="whitespace-pre-wrap break-words text-sm">{draft.instructions}</p>
            <label className="block text-xs font-medium" htmlFor={`${locationId}-draft-${field}`}>Editable draft</label>
            <textarea id={`${locationId}-draft-${field}`} value={draft.draft} rows={field === "regular_hours" ? 7 : 4} maxLength={750}
              disabled={busy} className="w-full resize-y rounded-lg border bg-card p-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
              onChange={(event) => {
                const text = event.target.value;
                setDrafts((previous) => ({ ...previous, [field]: { ...draft, draft: text } }));
                setCopyStatus(null);
              }} />
            <button type="button" className={secondaryClass} disabled={busy || !draft.draft.trim()} onClick={() => void copyDraft(field)}>
              <Copy className="size-4" aria-hidden="true" /> Copy draft
            </button>
            {copy && <p role="status" className="text-xs text-muted-foreground">{copy.success ? "Draft copied." : "Clipboard unavailable. Select and copy the text manually."}</p>}
            <p className="whitespace-pre-wrap break-words text-sm"><strong>Verify: </strong>{draft.verification}</p>
            <p className="text-xs text-muted-foreground">Replace all bracketed placeholders and verify the facts before publishing. No changes have been made to your Google profile.</p>
          </section>
        )}
      </div>
    );
  }

  const busy = pending !== null || schedulerBusy || postManagerBusy || performanceBusy || checklistBusy;
  const notice = disconnectedNotice ? "Google Business Profile disconnected from this workspace." :
    callbackStatus && Object.hasOwn(callbackMessages, callbackStatus) &&
      ((callbackStatus !== "connected" && callbackStatus !== "already_connected") || status === "connected")
      ? callbackMessages[callbackStatus] : null;
  const canDisconnect = enabled && (status === "connected" || status === "reconnect_required");
  const selectedLocation = locations.find((location) => location.name === locationName);
  const filteredReviews = (reviews?.items ?? []).filter((review) =>
    (replyFilter === "all" || (replyFilter === "replied") === Boolean(review.reply)) &&
    (ratingFilter === "all" || (ratingFilter === "unknown" ? review.rating === null : String(review.rating) === ratingFilter)));


  return (
    <section aria-labelledby="gmb-dashboard-title" aria-busy={busy} className="min-w-0 rounded-xl border bg-card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent text-primary"><MapPin className="size-5" aria-hidden="true" /></div>
          <div className="min-w-0">
            <h2 id="gmb-dashboard-title" className="text-lg font-semibold">Google Business Profile</h2>
            <p className="mt-1 text-sm text-muted-foreground">Manage your authorized business locations, audits, reviews, posts and reports.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {enabled && status === "connected" && <span className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-xs font-semibold text-accent-foreground"><ShieldCheck className="size-4" aria-hidden="true" /> Connected</span>}
          {canDisconnect && !confirmDisconnect && <button type="button" className={secondaryClass} disabled={busy} onClick={() => { setError(null); setConfirmDisconnect(true); }}><Unplug className="size-4" aria-hidden="true" /> Disconnect Google</button>}
        </div>
      </div>

      {notice && <p role="status" className="mt-4 rounded-lg border bg-background p-3 text-sm">{notice}</p>}
      {error && <p role="alert" className="mt-4 break-words rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}

      {canDisconnect && confirmDisconnect ? (
        <div className="mt-5 space-y-3 rounded-xl border border-destructive/30 bg-background p-4" role="group" aria-labelledby="gmb-disconnect-title">
          <h3 id="gmb-disconnect-title" className="font-semibold">Disconnect this workspace?</h3>
          <p className="text-sm text-muted-foreground">RankPulse will remove its saved Google connection and clear your current business selection and audit results. Your Google Business Profile itself will not be deleted or changed.</p>
          <p className="text-sm text-muted-foreground">To remove the app&apos;s Google permissions entirely, visit your Google Account settings after disconnecting. This may affect other connections to the same Google app.</p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <button type="button" className={secondaryClass} disabled={busy} onClick={() => setConfirmDisconnect(false)}>Keep connected</button>
            <button type="button" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-destructive px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50" disabled={busy} onClick={disconnect}>
              {pending === "disconnect" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Unplug className="size-4" aria-hidden="true" />} {pending === "disconnect" ? "Disconnecting…" : "Confirm disconnect"}
            </button>
          </div>
        </div>
      ) : !enabled ? <p className="mt-5 rounded-lg bg-muted p-4 text-sm text-muted-foreground">Google Business Profile integration is not enabled yet.</p> :
        status === "unavailable" ? <div className="mt-5 space-y-3"><p className="text-sm text-muted-foreground">Connection status is unavailable. Reload to check your Google connection.</p><button type="button" className={secondaryClass} onClick={() => { clearSelections(); setOverride(null); setError(null); router.refresh(); }}>Refresh connection status</button></div> :
        status !== "connected" ? (
          <div className="mt-5 rounded-xl border bg-background p-4">
            <p className="text-sm font-medium">{status === "reconnect_required" ? "Reconnect your Google account" : "Connect your Google account"}</p>
            <p className="mt-2 text-sm text-muted-foreground">Choose the Google account you use to manage your Business Profile. RankPulse will request permission to access the listings you manage. This audit does not edit your profile.</p>
            <button type="button" onClick={connect} disabled={busy} className={`mt-4 w-full sm:w-auto ${buttonClass}`}>{pending === "connect" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <ExternalLink className="size-4" aria-hidden="true" />}{status === "reconnect_required" ? "Reconnect Google" : "Connect Google"}</button>
            <p className="mt-3 text-xs text-muted-foreground"><a href={GOOGLE_PERMISSIONS_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4">Manage Google app permissions <ExternalLink className="size-3" aria-hidden="true" /></a></p>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm font-medium">Choose your business account</p>
              <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadAccounts()}>{pending === "accounts" && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}{accountsLoaded ? "Reload accounts" : "Load Google accounts"}</button>
            </div>
            {accountsLoaded && accounts.length === 0 && <p role="status" className="text-sm text-muted-foreground">{accountCursor ? "No accounts were returned on this page." : "No accounts were found for this Google connection."}</p>}
            {accountCursor && accounts.length === 0 && <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadAccounts(true)}>More accounts</button>}
            {accounts.length > 0 && (
              <div className="space-y-3">
                <label className="block text-sm font-medium" htmlFor={accountId}>Google Business account</label>
                <div className="relative"><select id={accountId} value={accountName} disabled={busy} className={selectClass} onChange={(event) => { setAccountName(event.target.value); clearLocations(); setError(null); }}>
                  <option value="">Choose an account</option>
                  {accounts.map((account) => <option key={account.name} value={account.name}>{account.accountName || account.name}{account.type ? ` · ${account.type.replaceAll("_", " ").toLowerCase()}` : ""}</option>)}
                </select><ChevronDown className="pointer-events-none absolute right-3 top-3.5 size-4 text-muted-foreground" aria-hidden="true" /></div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={secondaryClass} disabled={busy || !accountName} onClick={() => loadLocations()}>{pending === "locations" && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />} {locationsLoaded ? "Reload locations" : "Load locations"}</button>
                  {accountCursor && accounts.length < 1000 && <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadAccounts(true)}>More accounts</button>}
                </div>
              </div>
            )}
            {onboardingEnabled && ACCOUNT.test(accountName) && <GmbCreateProfile key={"create:" + accountName} accountName={accountName} />}
            {accountCursor && accounts.length >= 1000 && <p className="text-xs text-muted-foreground">The account selection list is limited to 1,000 entries.</p>}
            {ACCOUNT.test(accountName) && (locationsLoaded || pending === "locations") && (
              <GmbLocationDirectory
                key={accountName + ":" + locationDirectoryVersion}
                locations={locations}
                selectedLocationName={locationName}
                hasMore={locationCursor !== null}
                loading={pending === "locations"}
                disabled={busy || confirmDisconnect}
                onSelect={selectLocation}
                onLoadMore={() => loadLocations(true)}
              />
            )}
            {selectedLocation && (
              <button type="button" disabled={busy} onClick={runAudit} className={`w-full sm:w-auto ${buttonClass}`}>{pending === "audit" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Search className="size-4" aria-hidden="true" />} {pending === "audit" ? "Auditing profile…" : "Run 12-point audit"}</button>
            )}
            {performanceEnabled && selectedLocation && ACCOUNT.test(accountName) && LOCATION.test(locationName) && (
              <GmbPerformanceReport
                key={"performance:" + accountName + "/" + locationName}
                locationName={locationName}
                locationTitle={selectedLocation.title || "Selected business"}
                disabled={pending !== null || schedulerBusy || postManagerBusy || checklistBusy || confirmDisconnect}
                onBusyChange={onPerformanceBusyChange}
                onConnectionChanged={onPerformanceConnectionChanged}
              />
            )}
            {rankEnabled && selectedLocation && LOCATION.test(locationName) && (
              <GmbRankTracker key={"rank:" + accountName + "/" + locationName} locationName={locationName} />
            )}
            {onboardingEnabled && selectedLocation && <GmbVerifyProfile key={"verify:" + accountName + "/" + locationName} accountName={accountName} locationName={locationName} locationTitle={selectedLocation.title || "Selected business"} />}
            {postScheduleEnabled && selectedLocation && ACCOUNT.test(accountName) && LOCATION.test(locationName) && (
              <GmbPostScheduler
                key={"scheduler:" + accountName + "/" + locationName}
                enabled={postScheduleEnabled}
                accountName={accountName}
                locationName={locationName}
                locationTitle={selectedLocation.title || "Selected business"}
                disabled={pending !== null || postManagerBusy || performanceBusy || checklistBusy || confirmDisconnect}
                onBusyChange={onSchedulerBusyChange}
                onConnectionChanged={onPostConnectionChanged}
              />
            )}
            {selectedLocation && ACCOUNT.test(accountName) && LOCATION.test(locationName) && (
              <GmbPostManager
                key={"manager:" + accountName + "/" + locationName}
                accountName={accountName}
                locationName={locationName}
                locationTitle={selectedLocation.title || "Selected business"}
                deleteEnabled={postDeleteEnabled}
                republishEnabled={postRepublishEnabled}
                disabled={pending !== null || schedulerBusy || performanceBusy || checklistBusy || confirmDisconnect}
                onBusyChange={onPostManagerBusyChange}
                onConnectionChanged={onPostConnectionChanged}
              />
            )}
            {performanceEnabled && selectedLocation && LOCATION.test(locationName) && <GmbPerformance key={locationName} locationName={locationName} />}
            {selectedLocation && (
              <section className="space-y-4 border-t pt-5" aria-label="Google reviews">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="flex items-center gap-2 text-base font-semibold"><MessageSquare className="size-5 text-primary" aria-hidden="true" /> Reviews</h3>
                    <p className="mt-1 text-sm text-muted-foreground">Latest reviews for {selectedLocation.title || "this business"}.</p>
                  </div>
                  <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadReviews()}>
                    {pending === "reviews" && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
                    {reviews ? "Refresh latest reviews" : "Load reviews"}
                  </button>
                </div>
                {!reviews && <p className="text-xs text-muted-foreground">Load reviews from Google for this verified location. Review content is not stored. The first check starts a private in-app alert baseline; later checks flag new reviews among the latest page. No background or external messages are sent.</p>}
                {reviews && (
                  <div className="space-y-4">
                    {reviews.alerts && <p role="status" className="rounded-lg border bg-muted p-3 text-sm">{reviews.alerts.state === "baseline" ? "Review alert baseline started. Refresh later to check for newly created reviews." : reviews.alerts.state === "unavailable" ? "Review alert history is unavailable. The reviews below are still available." : reviews.alerts.newIds.length ? `${reviews.alerts.newIds.length} new review(s) since your last successful check on this loaded page. You can draft replies below.` : "No reviews created since your last successful check were detected on this loaded page."} Alerts cover at most the latest 20 reviews ordered by update time, not continuous monitoring. Delayed or older reviews may be missed. A baseline expires after 30 days without a check.</p>}
                    {publishNotice && <p role="status" className="rounded-lg border bg-background p-3 text-sm">{publishNotice}</p>}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <article className="rounded-xl border bg-background p-4"><p className="text-sm text-muted-foreground">Google rating</p><p className="mt-2 flex items-center gap-2 text-3xl font-semibold tabular-nums"><Star className="size-6 fill-amber-400 text-amber-500" aria-hidden="true" />{reviews.averageRating === null ? "—" : reviews.averageRating.toFixed(1)}{reviews.averageRating !== null && <span className="text-sm font-normal text-muted-foreground">/ 5</span>}</p></article>
                      <article className="rounded-xl border bg-background p-4"><p className="text-sm text-muted-foreground">Total reviews</p><p className="mt-2 text-3xl font-semibold tabular-nums">{reviews.totalReviewCount.toLocaleString("en-IN")}</p></article>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>Page {reviewsPage} · {reviews.items.length} reviews loaded</span>
                      <span>Fetched <time dateTime={reviews.fetchedAt}>{formatReviewDate(reviews.fetchedAt)}</time></span>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1"><label htmlFor={reviewRatingId} className="block text-sm font-medium">Rating</label><select id={reviewRatingId} value={ratingFilter} disabled={busy} className={`${selectClass} appearance-auto pr-3`} onChange={(event) => { const value = event.target.value; if (["all", "1", "2", "3", "4", "5", "unknown"].includes(value)) { setRatingFilter(value as RatingFilter); setReviewEditor(null); setReportReviewId(null); } }}><option value="all">All ratings</option>{[5, 4, 3, 2, 1].map((rating) => <option key={rating} value={String(rating)}>{rating} star{rating === 1 ? "" : "s"}</option>)}<option value="unknown">Rating unavailable</option></select></div>
                      <div className="space-y-1"><label htmlFor={reviewReplyId} className="block text-sm font-medium">Reply status</label><select id={reviewReplyId} value={replyFilter} disabled={busy} className={`${selectClass} appearance-auto pr-3`} onChange={(event) => { const value = event.target.value; if (value === "all" || value === "replied" || value === "unreplied") { setReplyFilter(value); setReviewEditor(null); setReportReviewId(null); } }}><option value="all">All reviews</option><option value="unreplied">Needs reply</option><option value="replied">Replied</option></select></div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-muted-foreground">Filters apply to this loaded page, not all reviews.</p>
                      <a href={GOOGLE_REVIEWS_TOOL_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-primary underline">Check report status on Google <ExternalLink className="size-3" aria-hidden="true" /></a>
                    </div>
                    {filteredReviews.length === 0 ? <p role="status" className="rounded-lg bg-muted p-3 text-sm">{reviews.items.length === 0 ? "No reviews were returned on this page." : "No reviews match these filters."}</p> : (
                      <ul className="divide-y rounded-xl border px-4">
                        {filteredReviews.map((review) => (
                          <li key={review.reviewId} className="space-y-3 py-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1 text-sm font-semibold"><Star className="size-4 fill-amber-400 text-amber-500" aria-hidden="true" />{review.rating === null ? "Rating unavailable" : `${review.rating} / 5`}</span>
                              {reviews.alerts?.newIds.includes(review.reviewId) && <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">New</span>}
                              <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${review.reply ? "bg-accent text-accent-foreground" : "bg-amber-50 text-amber-800"}`}>{review.reply ? "Replied" : "Needs reply"}</span>
                            </div>
                            <time className="block text-xs text-muted-foreground" dateTime={review.updatedAt}>{formatReviewDate(review.updatedAt)}</time>
                            <p className="whitespace-pre-wrap break-words text-sm">{review.comment ?? "Rating only; no written review."}</p>
                            {review.reply && <div className="space-y-1 rounded-lg border bg-background p-3"><p className="text-xs font-semibold text-muted-foreground">Business reply</p><p className="whitespace-pre-wrap break-words text-sm">{review.reply.comment}</p><time dateTime={review.reply.updatedAt} className="block text-xs text-muted-foreground">{formatReviewDate(review.reply.updatedAt)}</time></div>}
                            <div className="space-y-3">
                              {renderReviewDraft(review)}
                              {reportReviewId === review.reviewId ? (
                                <ReviewReportAssistant key={review.reviewId} busy={busy} onClose={() => setReportReviewId(null)} />
                              ) : (
                                <button type="button" className={secondaryClass} disabled={busy || reportReviewId !== null} onClick={() => setReportReviewId(review.reviewId)}>
                                  <Flag className="size-4" aria-hidden="true" /> Report suspicious review
                                </button>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {reviewsPage > 1 && <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadReviews()}>Back to latest</button>}
                      {reviews.nextPageToken && <button type="button" className={secondaryClass} disabled={busy} onClick={() => loadReviews(true)}>Next review page</button>}
                    </div>
                  </div>
                )}
              </section>
            )}
            {result && (
              <div className="space-y-4 border-t pt-5" aria-live="polite">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0"><h3 className="text-base font-semibold">Audit results</h3><p className="mt-1 break-words text-sm text-muted-foreground">{selectedLocation?.title ?? "Selected business"}</p></div>
                  <time dateTime={result.auditedAt} className="text-xs text-muted-foreground">{new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata" }).format(new Date(result.auditedAt))} IST</time>
                </div>
                <Score audit={result.audit} />
                {result.actionPlan ? (
                  <GmbActionChecklist
                    key={accountName + ":" + locationName + ":" + result.auditedAt}
                    locationName={result.locationName}
                    plan={result.actionPlan}
                    disabled={pending !== null || schedulerBusy || postManagerBusy || performanceBusy || confirmDisconnect}
                    onReaudit={runAudit}
                    onBusyChange={onChecklistBusyChange}
                    onConnectionChanged={onPerformanceConnectionChanged}
                  />
                ) : <p className="rounded-lg border p-3 text-xs text-muted-foreground">Action plan tracking is temporarily unavailable. Audit recommendations are still available below.</p>}
                <p className="text-xs text-muted-foreground">RankPulse scores only assessed checks. Coverage shows how much could be assessed; this is not a Google Maps ranking or guarantee.</p>

                <GmbProfileCompleteness checks={result.audit.checks} />
                <GmbReviewShare key={result.locationName + ":" + (result.reviewUri ?? "")} reviewUri={result.reviewUri} />
                <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold text-sm">{showAll ? "All 12 checks" : "Recommended improvements"}</h4><button type="button" className={secondaryClass} onClick={() => setShowAll(!showAll)}>{showAll ? "Show improvements" : "Show all checks"}</button></div>
                {!showAll && result.audit.issues.length === 0 && <p className="flex items-start gap-2 rounded-lg bg-accent p-3 text-sm text-accent-foreground"><CheckCircle2 className="size-5 shrink-0" aria-hidden="true" />No fixes or review items were identified in the assessed data. Check coverage before drawing conclusions.</p>}
                <ul className="divide-y rounded-xl border px-4">
                  {(showAll ? result.audit.checks : result.audit.issues).map((check) => <li key={check.id} className="space-y-2 py-4">
                    <div className="flex flex-wrap items-center justify-between gap-2"><h5 className="text-sm font-semibold">{check.label}</h5><span className={`rounded-full px-2.5 py-1 text-xs font-medium ${statuses[check.status].style}`}>{statuses[check.status].label}{check.severity ? ` · ${check.severity}` : ""}</span></div>
                    <p className="text-sm text-muted-foreground">{check.evidence}</p>
                    {check.fix && <p className="break-words text-sm"><span className="font-medium">Recommended action: </span>{check.fix}</p>}
                    {renderFix(check)}
                  </li>)}
                </ul>
              </div>
            )}
          </div>
        )}
    </section>
  );
}
