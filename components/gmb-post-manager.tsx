"use client";

import { isAiProvider, isAiProviderModel, type AiProvider } from "@/lib/ai/models";

import * as Sentry from "@sentry/nextjs";
import { Copy, ExternalLink, FileText, LoaderCircle, RefreshCw, Send, Sparkles, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import type { GmbPostPage, GmbPostSummary } from "@/lib/gmb/post-list";
import type { GmbPostDeleteInput } from "@/lib/gmb/post-delete";
import type { GmbPostRepublishInput, GmbPostRepublishResult } from "@/lib/gmb/post-republish";
import type { GmbPostState } from "@/lib/gmb/posts";
import type { GmbPostRewritePreferences, GmbPostRewriteFallback } from "@/lib/gmb/post-rewrite";
import { assessRejectedGmbPost, createGmbPostFixDraft, GMB_POST_HELP_URL, GMB_POST_POLICY_URL, hasUnfilledPostPlaceholders, type GmbPostFixLanguage, type GmbPostFixTopic } from "@/lib/gmb/post-fix";

type Props = {
  accountName: string;
  locationName: string;
  locationTitle: string;
  deleteEnabled?: boolean;
  republishEnabled?: boolean;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onConnectionChanged?: () => void;
};

type Filter = "all" | "unknown" | GmbPostState;
type PostsPage = GmbPostPage & { fetchedAt: string };
type RewriteIssue = GmbPostRewritePreferences["issues"][number];
type RewriteResult = { source: AiProvider; draft: string } | { source: "local_template"; reason: GmbPostRewriteFallback };
const fallbackReasons = new Set<string>(["disabled", "not_configured", "rate_limit", "timeout", "provider_error", "invalid_response"]);

const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const states: Record<GmbPostState, { label: string; color: string }> = {
  REJECTED: { label: "Rejected", color: "bg-destructive/10 text-destructive" },
  LIVE: { label: "Live", color: "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" },
  PROCESSING: { label: "Processing", color: "bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200" },
  SCHEDULED: { label: "Scheduled", color: "bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-200" },
  RECURRING: { label: "Recurring", color: "bg-violet-50 text-violet-800 dark:bg-violet-950 dark:text-violet-200" },
};
const topics: Record<NonNullable<GmbPostSummary["topic"]>, string> = { STANDARD: "Update", OFFER: "Offer", EVENT: "Event", ALERT: "Alert" };
const secondaryClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-4 py-2.5 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";
const buttonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";
const dangerClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-destructive px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";
const connectionCodes = new Set(["connection_required", "connection_changed", "reconnect_required", "authorization_failed"]);

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid post response.");
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 40 || !TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("Invalid post timestamp.");
  return value;
}

function optionalText(value: unknown, max: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Error("Invalid post text.");
  return value;
}

function parsePage(data: unknown, accountName: string, locationName: string): PostsPage {
  const page = record(data);
  if (page.kind !== "posts" || page.accountName !== accountName || page.locationName !== locationName ||
      !Array.isArray(page.items) || page.items.length > 20) throw new Error("Invalid post page.");
  const fetchedAt = timestamp(page.fetchedAt);
  if (!fetchedAt) throw new Error("Invalid fetch time.");
  const items = page.items.map((value: unknown): GmbPostSummary => {
    const item = record(value);
    if (typeof item.postId !== "string" || !POST_ID.test(item.postId) ||
        (item.state !== null && (typeof item.state !== "string" || !Object.hasOwn(states, item.state))) ||
        (item.topic !== null && (typeof item.topic !== "string" || !Object.hasOwn(topics, item.topic))) ||
        typeof item.hasMedia !== "boolean") throw new Error("Invalid post.");
    return {
      postId: item.postId,
      state: item.state as GmbPostSummary["state"],
      topic: item.topic as GmbPostSummary["topic"],
      summary: optionalText(item.summary, 16384),
      languageCode: optionalText(item.languageCode, 64),
      createdAt: timestamp(item.createdAt),
      updatedAt: timestamp(item.updatedAt),
      scheduledAt: timestamp(item.scheduledAt),
      hasMedia: item.hasMedia,
    };
  });
  if (new Set(items.map((item) => item.postId)).size !== items.length ||
      (page.nextPageToken !== null && (typeof page.nextPageToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(page.nextPageToken)))) throw new Error("Invalid post pagination.");
  return { items, fetchedAt, nextPageToken: page.nextPageToken as string | null };
}

function parseDeleted(data: unknown, input: GmbPostDeleteInput): void {
  const result = record(data);
  if (result.status !== "deleted" || result.accountName !== input.accountName || result.locationName !== input.locationName ||
      result.postId !== input.postId) throw new Error("Deletion was not confirmed.");
}

function parseRepublished(data: unknown, input: GmbPostRepublishInput): GmbPostRepublishResult {
  const result = record(data);
  const updatedAt = timestamp(result.updatedAt);
  if (result.status !== "updated" || result.accountName !== input.accountName || result.locationName !== input.locationName ||
      result.postId !== input.postId || !updatedAt || updatedAt === input.expectedUpdatedAt ||
      (result.state !== null && (typeof result.state !== "string" || !Object.hasOwn(states, result.state)))) throw new Error("Post update was not confirmed.");
  return { status: "updated", postId: input.postId, updatedAt, state: result.state as GmbPostState | null };
}

function versionKey(post: GmbPostSummary): string {
  return `${post.postId}:${post.updatedAt ?? ""}`;
}

function canDelete(post: GmbPostSummary): boolean {
  return post.state === "REJECTED" && post.updatedAt !== null && POST_ID.test(post.postId);
}

function canRepublish(post: GmbPostSummary): boolean {
  return canDelete(post) && (post.topic === "STANDARD" || post.topic === "OFFER" || post.topic === "EVENT");
}

function validReplacement(summary: string, post: GmbPostSummary): boolean {
  return Boolean(summary) && summary === summary.trim() && summary.length <= 1500 &&
    summary !== post.summary?.trim() && !hasUnfilledPostPlaceholders(summary) &&
    !/[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(summary);
}

function displayTime(value: string): string {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

async function api(path: "list" | "delete" | "rewrite" | "republish", payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`/api/gmb/posts/${path}`, {
    method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
    headers: { "Content-Type": "application/json", "X-RankPulse-Action": path === "list" ? "list-gmb-posts" : path === "delete" ? "delete-rejected-gmb-post" : path === "republish" ? "republish-rejected-gmb-post" : "rewrite-gmb-post" },
    signal, body: JSON.stringify(payload),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    const root = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
    const message = typeof root.error === "string" && root.error.length <= 300 ? root.error : "Google did not confirm the request.";
    throw new ApiError(response.status, typeof root.code === "string" ? root.code : "", message);
  }
  return data;
}

function parseRewrite(data: unknown, preferences: GmbPostRewritePreferences): RewriteResult {
  const result = record(data);
  if (result.status !== "completed" || result.topic !== preferences.topic || result.language !== preferences.language ||
      result.requiresReview !== true || typeof result.draft !== "string" || result.draft.length > 1500) throw new Error("Invalid rewrite response.");
  const template = createGmbPostFixDraft(preferences.topic, preferences.language).draft;
  if (result.source === "local_template") {
    if (result.draft !== template || typeof result.reason !== "string" || !fallbackReasons.has(result.reason)) throw new Error("Invalid fallback response.");
    return { source: "local_template", reason: result.reason as GmbPostRewriteFallback };
  }
  const draft = result.draft.trim();
  const placeholders = (text: string) => (text.match(/\[[^\[\]\r\n]+\]/g) ?? []).sort();
  const outside = draft.replace(/\[[^\[\]\r\n]+\]/g, "");
  if (!isAiProvider(result.source) || !isAiProviderModel(result.source, result.model) || !outside.trim() ||
      JSON.stringify(placeholders(draft)) !== JSON.stringify(placeholders(template)) || /[\[\]]/.test(outside) ||
      /[<>@{}`*#\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]|(?:https?:\/\/|www\.|mailto:|javascript:|data:)|\p{N}/iu.test(draft)) throw new Error("Invalid AI rewrite template.");
  return { source: result.source, draft };
}

function PostFixEditor({ post, locationTitle, busy, rewriting, republishing, republishEnabled, onClose, onRewrite, onRepublish }: {
  post: GmbPostSummary;
  locationTitle: string;
  busy: boolean;
  rewriting: boolean;
  republishing: boolean;
  republishEnabled: boolean;
  onRepublish: (post: GmbPostSummary, summary: string, confirmed: true) => void;
  onClose: () => void;
  onRewrite: (preferences: GmbPostRewritePreferences, receive: (result: RewriteResult) => void) => void;
}) {
  const editorId = useId();
  const topic: GmbPostFixTopic | null = post.topic === "STANDARD" || post.topic === "EVENT" || post.topic === "OFFER" ? post.topic : null;
  const [language, setLanguage] = useState<GmbPostFixLanguage>(() => /^hi(?:-|$)/i.test(post.languageCode ?? "") ? "hi" : "en");
  const [draft, setDraft] = useState(() => topic ? createGmbPostFixDraft(topic, language).draft : "");
  const [verified, setVerified] = useState(false);
  const [publishApproved, setPublishApproved] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const [selectedIssues, setSelectedIssues] = useState<RewriteIssue[]>([]);
  const [aiResult, setAiResult] = useState<RewriteResult | null>(null);
  const [draftSource, setDraftSource] = useState<"local_template" | AiProvider>("local_template");
  const assessment = assessRejectedGmbPost(post);
  const verification = topic ? createGmbPostFixDraft(topic, language).verification : [];
  const complete = Boolean(draft.trim()) && draft.trim().length <= 1500 &&
    !hasUnfilledPostPlaceholders(draft) && !/[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(draft);
  const canCopy = !busy && complete && verified;
  const eligibleToRepublish = republishEnabled && canRepublish(post);
  const canSubmit = canCopy && eligibleToRepublish && publishApproved && validReplacement(draft.trim(), post);

  function changeLanguage(next: GmbPostFixLanguage) {
    if (busy || !topic || next === language) return;
    setLanguage(next);
    setDraft(createGmbPostFixDraft(topic, next).draft);
    setDraftSource("local_template");
    setAiResult(null);
    setVerified(false);
    setPublishApproved(false);
    setCopyStatus(null);
  }

  function generateAi() {
    if (busy || !topic) return;
    setAiResult(null);
    onRewrite({ topic, language, issues: selectedIssues }, setAiResult);
  }

  function useAi() {
    if (busy || !aiResult || aiResult.source === "local_template") return;
    setDraft(aiResult.draft);
    setDraftSource(aiResult.source);
    setAiResult(null);
    setVerified(false);
    setPublishApproved(false);
    setCopyStatus(null);
  }

  async function copyDraft() {
    if (!canCopy) return;
    try {
      await navigator.clipboard.writeText(draft.trim());
      setCopyStatus("copied");
    } catch {
      Sentry.captureException(new Error("GBP post rewrite clipboard unavailable."));
      setCopyStatus("failed");
    }
  }

  return (
    <section aria-label="Rejected post fix and rewrite" className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" aria-hidden="true" /> Fix &amp; rewrite</h4>
        <button type="button" className={secondaryClass} onClick={onClose} disabled={busy}>Close rewrite</button>
      </div>
      <p className="text-xs text-muted-foreground">Local policy checks only. Google does not provide the exact rejection reason here. Optional AI template generation sends only the selected checklist categories, language and post type; never the original post or your edited draft. Generating or copying a draft does not change Google.</p>
      <div className="space-y-2">
        <h5 className="text-sm font-semibold">Potential issues and review checklist</h5>
        <ul className="space-y-2">
          {assessment.issues.map((issue) => <li key={issue.id} className="space-y-1 rounded-lg border bg-background p-3">
            <div className="flex flex-wrap items-center gap-2"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${issue.severity === "high" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}>{issue.severity === "high" ? "Priority check" : "Review"}</span><span className="text-sm font-medium">{issue.label}</span></div>
            <p className="text-xs leading-relaxed text-muted-foreground">{issue.guidance}</p>
            {topic && issue.id !== "unsupported_topic" && <label className="flex items-center gap-2 text-xs"><input type="checkbox" className="size-4 shrink-0 accent-primary" disabled={busy}
              checked={selectedIssues.includes(issue.id as RewriteIssue)} onChange={(event) => { const selected = issue.id as RewriteIssue; setSelectedIssues((current) => event.target.checked ? [...new Set([...current, selected])] : current.filter((item) => item !== selected)); setAiResult(null); }} /><span>Include this category in AI template request</span></label>}
          </li>)}
        </ul>
        <div className="flex flex-wrap gap-3 text-xs"><a href={GMB_POST_POLICY_URL} target="_blank" rel="noopener noreferrer" className="text-primary underline">Google post policies</a><a href={GMB_POST_HELP_URL} target="_blank" rel="noopener noreferrer" className="text-primary underline">Post management guidance</a></div>
      </div>
      {topic ? <div className="space-y-3 border-t pt-3">
        <div className="space-y-1">
          <h5 className="text-sm font-semibold">Editable replacement draft</h5>
          <p className="text-xs text-muted-foreground">Start from a generic template and enter only verified facts. This is not a guarantee of Google approval. Changing language resets the draft.</p>
        </div>
        <div className="space-y-1">
          <label htmlFor={editorId + "-language"} className="block text-sm font-medium">Draft language</label>
          <select id={editorId + "-language"} value={language} disabled={busy} className="min-h-11 w-full rounded-lg border bg-background px-3 py-2 text-sm" onChange={(event) => { if (event.target.value === "en" || event.target.value === "hi") changeLanguage(event.target.value); }}>
            <option value="en">English</option><option value="hi">हिंदी</option>
          </select>
        </div>
        <div className="space-y-3 rounded-lg border bg-background p-3">
          <p className="text-xs text-muted-foreground">Selected categories: {selectedIssues.length}. Generate a separate generic AI template without replacing your current draft.</p>
          <button type="button" className={secondaryClass} disabled={busy} onClick={generateAi}>{rewriting ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Sparkles className="size-4 text-primary" aria-hidden="true" />}{rewriting ? "Generating template…" : "Rewrite with AI"}</button>
          {aiResult?.source === "local_template" && <p role="status" className="text-sm text-muted-foreground">AI is unavailable or returned an invalid template. Your current draft is unchanged; the local editor still works.</p>}
          {aiResult && aiResult.source !== "local_template" && <div className="space-y-2">
            <p className="text-sm font-medium">AI template preview · {aiResult.source}</p>
            <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">{aiResult.draft}</p>
            <p className="text-xs text-muted-foreground">Using this template replaces the current draft. Fill the placeholders and review it again before copying or submitting.</p>
            <button type="button" className={buttonClass} disabled={busy} onClick={useAi}>Use AI template</button>
            <button type="button" className={secondaryClass} disabled={busy} onClick={() => setAiResult(null)}>Discard AI template</button>
          </div>}
        </div>
        <div className="space-y-1">
          <label htmlFor={editorId + "-draft"} className="block text-sm font-medium">Post draft <span className="font-normal text-muted-foreground">({draftSource !== "local_template" ? `AI template · ${draftSource}` : "Local template"})</span></label>
          <textarea id={editorId + "-draft"} value={draft} maxLength={1500} rows={6} disabled={busy}
            className="w-full resize-y rounded-lg border bg-background p-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2"
            onChange={(event) => { setDraft(event.target.value); setVerified(false); setPublishApproved(false); setCopyStatus(null); }} />
          <p className="text-right text-xs text-muted-foreground">{draft.length}/1500</p>
        </div>
        {hasUnfilledPostPlaceholders(draft) && <p className="text-xs font-medium text-amber-700 dark:text-amber-300">Replace all bracketed placeholders before copying or submitting the finished post.</p>}
        {!complete && !hasUnfilledPostPlaceholders(draft) && <p className="text-xs text-muted-foreground">Enter valid plain text, from 1 to 1,500 characters.</p>}
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">{verification.map((item) => <li key={item}>{item}</li>)}</ul>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={verified} disabled={busy || !complete} onChange={(event) => { setVerified(event.target.checked); setPublishApproved(false); setCopyStatus(null); }} /><span>I checked the facts and relevant Google policies, replaced the placeholders, and reviewed this draft.</span></label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <button type="button" className={buttonClass} disabled={!canCopy} onClick={() => void copyDraft()}><Copy className="size-4" aria-hidden="true" /> Copy finished draft</button>
          <a href="https://business.google.com/" target="_blank" rel="noopener noreferrer" className={secondaryClass}>Open Google to review <ExternalLink className="size-4" aria-hidden="true" /></a>
        </div>
        {republishEnabled && !eligibleToRepublish && <p className="text-xs text-muted-foreground">Direct updating requires a supported rejected post with a verified version.</p>}
        {eligibleToRepublish && <div className="space-y-3 rounded-lg border bg-background p-3">
          <h5 className="text-sm font-semibold">Fix &amp; republish</h5>
          <p className="break-words text-sm">Business: <strong>{locationTitle}</strong>. Post reference: <span className="break-all">{post.postId}</span>.</p>
          <p className="text-xs text-muted-foreground">Send the reviewed text to Google to update this existing post. Its media, action links, event or offer details are unchanged. Check the full post in Google first. Editing may affect an active appeal. Google may still reject the update; approval is not guaranteed. Avoid editing the same post in Google at the same time.</p>
          {complete && draft.trim() === post.summary?.trim() && <p className="text-xs text-muted-foreground">Change the original post text before submitting.</p>}
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={publishApproved} disabled={!canCopy || !validReplacement(draft.trim(), post)} onChange={(event) => setPublishApproved(event.target.checked)} /><span>I manage this business, reviewed the full post in Google including unchanged content, and approve sending this exact corrected text to Google.</span></label>
          <button type="button" className={buttonClass + " w-full sm:w-auto"} disabled={!canSubmit} onClick={() => { if (canSubmit) { setPublishApproved(false); onRepublish(post, draft.trim(), true); } }}>
            {republishing ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Send className="size-4" aria-hidden="true" />}{republishing ? "Updating in Google…" : "Fix & republish"}
          </button>
        </div>}
        {copyStatus && <p role="status" className="text-xs text-muted-foreground">{copyStatus === "copied" ? "Draft copied. Review the complete post, including media and action links, in Google before publishing." : "Clipboard unavailable. Select the text and copy it manually."}</p>}
      </div> : <p className="rounded-lg border bg-background p-3 text-sm text-muted-foreground">This post type is not supported by the rewrite editor. Review and correct it directly in Google.</p>}
    </section>
  );
}

export function GmbPostManager({ accountName, locationName, locationTitle, deleteEnabled = false, republishEnabled = false, disabled = false, onBusyChange, onConnectionChanged }: Props) {
  const id = useId();
  const router = useRouter();
  const [page, setPage] = useState<PostsPage | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [filter, setFilter] = useState<Filter>("all");
  const [pending, setPending] = useState<"list" | "delete" | "rewrite" | "republish" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [fixVersion, setFixVersion] = useState<string | null>(null);
  const [approved, setApproved] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [attempted, setAttempted] = useState<Set<string>>(() => new Set());
  const inFlight = useRef(false);
  const validSelection = ACCOUNT.test(accountName) && LOCATION.test(locationName);
  const busy = disabled || pending !== null || !validSelection;

  function clearApproval() {
    setSelectedVersion(null);
    setApproved(false);
  }

  async function execute(action: "list" | "delete" | "rewrite" | "republish", run: (signal: AbortSignal) => Promise<void>) {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setPending(action);
    setError(null);
    setNotice(null);
    onBusyChange?.(true);
    const controller = new AbortController();
    const mutating = action === "delete" || action === "republish";
    const timeout = window.setTimeout(() => controller.abort(), mutating ? 65000 : 40000);
    try {
      await run(controller.signal);
    } catch (failure) {
      if (mutating) setNeedsRefresh(true);
      if (failure instanceof ApiError) {
        if (failure.status === 401) {
          setPage(null);
          router.push("/login");
          return;
        }
        if (connectionCodes.has(failure.code)) {
          setPage(null);
          onConnectionChanged?.();
        }
        setError(mutating ? `${failure.message} Verify the post directly in Google before making another change.` : failure.message);
      } else {
        Sentry.captureException(new Error(action === "delete" ? "GBP post deletion response unconfirmed." : action === "republish" ? "GBP post update response unconfirmed." : action === "rewrite" ? "GBP post rewrite request failed." : "GBP post list request failed."));
        setError(action === "delete" ? "Deletion was not confirmed. Check Google before making another request." : action === "republish" ? "Update was not confirmed. Check Google before making another request." : action === "rewrite" ? "Unable to generate an AI template. Your current draft is unchanged." : "Unable to load Google posts. Please try again.");
      }
    } finally {
      window.clearTimeout(timeout);
      inFlight.current = false;
      setPending(null);
      onBusyChange?.(false);
    }
  }

  function rewrite(preferences: GmbPostRewritePreferences, receive: (result: RewriteResult) => void) {
    if (busy || inFlight.current || needsRefresh || !fixVersion ||
        !page?.items.some((item) => versionKey(item) === fixVersion && item.state === "REJECTED" && item.topic === preferences.topic)) return;
    void execute("rewrite", async (signal) => {
      const result = parseRewrite(await api("rewrite", { topic: preferences.topic, language: preferences.language, issues: preferences.issues }, signal), preferences);
      receive(result);
    });
  }

  function load(next = false) {
    if (busy || inFlight.current || (next && (!page?.nextPageToken || needsRefresh))) return;
    const cursor = next ? page?.nextPageToken : undefined;
    const nextNumber = next ? pageNumber + 1 : 1;
    clearApproval();
    setFixVersion(null);
    setPage(null);
    void execute("list", async (signal) => {
      const result = parsePage(await api("list", { accountName, locationName, ...(cursor ? { pageToken: cursor } : {}) }, signal), accountName, locationName);
      setPage(result);
      setPageNumber(nextNumber);
      setNeedsRefresh(false);
    });
  }

  function remove(post: GmbPostSummary) {
    const version = versionKey(post);
    if (!deleteEnabled || busy || needsRefresh || inFlight.current || !approved || selectedVersion !== version ||
        fixVersion !== null || attempted.has(version) || !canDelete(post) || !post.updatedAt || !page?.items.some((item) => versionKey(item) === version && canDelete(item))) return;
    const input: GmbPostDeleteInput = { accountName, locationName, postId: post.postId, expectedUpdatedAt: post.updatedAt, confirmed: true };
    setAttempted((previous) => new Set(previous).add(version));
    clearApproval();
    void execute("delete", async (signal) => {
      parseDeleted(await api("delete", { ...input }, signal), input);
      setPage((current) => current ? { ...current, items: current.items.filter((item) => item.postId !== post.postId), nextPageToken: null } : null);
      setNeedsRefresh(true);
      setNotice("Google confirmed the post was deleted. Reload posts for the latest list.");
    });
  }

  function republish(post: GmbPostSummary, summary: string, confirmed: true) {
    const version = versionKey(post);
    if (!republishEnabled || busy || inFlight.current || needsRefresh || selectedVersion !== null ||
        fixVersion !== version || attempted.has(version) || confirmed !== true ||
        !canRepublish(post) || !post.updatedAt || !validReplacement(summary, post) ||
        (post.topic !== "STANDARD" && post.topic !== "EVENT" && post.topic !== "OFFER") ||
        !page?.items.some((item) => versionKey(item) === version && canRepublish(item) && item.topic === post.topic && item.summary === post.summary)) return;
    const input: GmbPostRepublishInput = { accountName, locationName, postId: post.postId, expectedUpdatedAt: post.updatedAt, expectedTopic: post.topic, approvedSummary: summary, confirmed: true };
    setAttempted((previous) => new Set(previous).add(version));
    void execute("republish", async (signal) => {
      const updated = parseRepublished(await api("republish", { ...input }, signal), input);
      setPage((current) => current ? { ...current, items: current.items.map((item) => versionKey(item) === version ? { ...item, state: updated.state, updatedAt: updated.updatedAt, summary } : item), nextPageToken: null } : null);
      setFixVersion(null);
      setFilter("all");
      setNeedsRefresh(true);
      setNotice(`Google confirmed the text update. Returned status: ${updated.state ? states[updated.state].label : "Unavailable"}. Reload posts for the latest status.`);
    });
  }

  const items = page?.items.filter((post) => filter === "all" || (filter === "unknown" ? post.state === null : post.state === filter)) ?? [];
  const rejectedCount = page?.items.filter((post) => post.state === "REJECTED").length ?? 0;

  if (!validSelection) return null;

  return (
    <section aria-label="Google Business posts" aria-busy={pending !== null} className="min-w-0 space-y-4 border-t pt-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-base font-semibold"><FileText className="size-5 text-primary" aria-hidden="true" /> Post manager</h3>
          <p className="mt-1 break-words text-sm text-muted-foreground">Google posts for {locationTitle}.</p>
        </div>
        <button type="button" className={secondaryClass} disabled={busy} onClick={() => load()}>
          {pending === "list" ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-4" aria-hidden="true" />}
          {page ? "Reload posts" : "Load posts"}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">Posts are retrieved from Google, not saved in RankPulse. Google reports the status but does not provide an exact rejection reason in this response.</p>
      {error && <p role="alert" className="break-words rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="rounded-lg border bg-background p-3 text-sm">{notice}</p>}
      {page && <>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border bg-background p-3">
            <p className="text-xs text-muted-foreground">Rejected on this page</p>
            <p className="mt-1 text-xl font-semibold tabular-nums">{rejectedCount} <span className="text-sm font-normal text-muted-foreground">of {page.items.length} posts</span></p>
          </div>
          <div className="space-y-1">
            <label htmlFor={id + "-filter"} className="block text-sm font-medium">Post status</label>
            <select id={id + "-filter"} className="min-h-11 w-full rounded-lg border bg-card px-3 py-2 text-sm" disabled={busy} value={filter}
              onChange={(event) => { const value = event.target.value; if (value === "all" || value === "unknown" || Object.hasOwn(states, value)) { setFilter(value as Filter); clearApproval(); setFixVersion(null); } }}>
              <option value="all">All statuses</option>
              {Object.entries(states).map(([value, state]) => <option key={value} value={value}>{state.label}</option>)}
              <option value="unknown">Status unavailable</option>
            </select>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">Page {pageNumber} · Loaded {displayTime(page.fetchedAt)}. Filters apply to this page only.</p>
        {needsRefresh && <p className="text-sm text-muted-foreground">Reload the list before changing another post or moving to the next page.</p>}
        {!items.length ? <p className="rounded-lg border bg-background p-4 text-sm text-muted-foreground">No matching posts on this page.</p> :
          <ul className="space-y-3">
            {items.map((post) => {
              const state = post.state ? states[post.state] : { label: "Status unavailable", color: "bg-muted text-muted-foreground" };
              const version = versionKey(post);
              const selected = selectedVersion === version;
              const eligible = canDelete(post);
              return (
                <li key={post.postId} className="min-w-0 space-y-3 rounded-xl border bg-background p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2"><span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${state.color}`}>{state.label}</span><span className="text-xs text-muted-foreground">{post.topic ? topics[post.topic] : "Type unavailable"}</span></div>
                  <p className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words text-sm">{post.summary ?? "Post text unavailable."}</p>
                  <ul className="grid gap-1 text-xs text-muted-foreground">
                    {post.createdAt && <li>Created: <time dateTime={post.createdAt}>{displayTime(post.createdAt)}</time></li>}
                    {post.updatedAt && <li>Updated: <time dateTime={post.updatedAt}>{displayTime(post.updatedAt)}</time></li>}
                    {post.scheduledAt && <li>Scheduled: <time dateTime={post.scheduledAt}>{displayTime(post.scheduledAt)}</time></li>}
                    {post.hasMedia && <li>Includes media. Review it in Google.</li>}
                    <li className="break-all">Post reference: {post.postId}</li>
                  </ul>
                  {post.state === "REJECTED" && <div className="space-y-2 border-t pt-3">
                    <p className="text-xs text-muted-foreground">Review the <a href="https://support.google.com/business/answer/7213077" target="_blank" rel="noopener noreferrer" className="text-primary underline">Google post policies</a> and inspect the full post before deciding whether to revise or delete it.</p>
                    <a href="https://business.google.com/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm font-medium text-primary underline">Check post in Google <ExternalLink className="size-3.5" aria-hidden="true" /></a>
                    {fixVersion !== version && <button type="button" className={secondaryClass} disabled={busy || needsRefresh || fixVersion !== null || selectedVersion !== null} onClick={() => setFixVersion(version)}><Sparkles className="size-4 text-primary" aria-hidden="true" /> Fix &amp; rewrite</button>}
                    {fixVersion === version && <PostFixEditor key={version} post={post} locationTitle={locationTitle} busy={busy || needsRefresh} rewriting={pending === "rewrite"} republishing={pending === "republish"} republishEnabled={republishEnabled && (!attempted.has(version) || pending === "republish")} onClose={() => setFixVersion(null)} onRewrite={rewrite} onRepublish={republish} />}
                    {deleteEnabled && !eligible && <p className="text-xs text-muted-foreground">Deletion is unavailable without a verified post version.</p>}
                    {(deleteEnabled || republishEnabled) && attempted.has(version) && <p className="text-xs text-muted-foreground">A change to this version was already attempted. Check the post in Google before taking further action.</p>}
                    {deleteEnabled && eligible && !attempted.has(version) && !selected && <button type="button" className={secondaryClass} disabled={busy || needsRefresh || selectedVersion !== null || fixVersion !== null} onClick={() => { setSelectedVersion(version); setApproved(false); }}><Trash2 className="size-4 text-destructive" aria-hidden="true" /> Review deletion</button>}
                    {deleteEnabled && eligible && selected && <div className="space-y-3 rounded-lg border border-destructive/40 p-3">
                      <h4 className="text-sm font-semibold">Permanently delete this rejected post?</h4>
                      <p className="break-words text-sm">Business: <strong>{locationTitle}</strong>. Post reference: <span className="break-all">{post.postId}</span>. Its full content and media may not be shown here. Deletion cannot be undone.</p>
                      <p className="text-xs text-muted-foreground">RankPulse rechecks the status and version before deletion. Google does not provide atomic conditional deletion, so changes made at the same time may not be detected.</p>
                      <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={approved} disabled={busy || needsRefresh} onChange={(event) => setApproved(event.target.checked)} /><span>I manage this business, reviewed this exact post in Google, and approve its permanent deletion.</span></label>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <button type="button" className={dangerClass} disabled={busy || !approved || needsRefresh} onClick={() => remove(post)}><Trash2 className="size-4" aria-hidden="true" /> Permanently delete</button>
                        <button type="button" className={secondaryClass} disabled={busy} onClick={clearApproval}>Cancel</button>
                      </div>
                    </div>}
                  </div>}
                </li>
              );
            })}
          </ul>}
        <div className="flex flex-wrap gap-2">
          {pageNumber > 1 && <button type="button" className={secondaryClass} disabled={busy} onClick={() => load()}>First page</button>}
          {page.nextPageToken && <button type="button" className={secondaryClass} disabled={busy || needsRefresh} onClick={() => load(true)}>Next page</button>}
          {needsRefresh && <button type="button" className={buttonClass} disabled={busy} onClick={() => load()}>Refresh posts</button>}
        </div>
      </>}
      {(pending === "delete" || pending === "republish") && <p role="status" className="flex items-center gap-2 text-sm"><LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> Waiting for Google confirmation…</p>}
      <a href="https://business.google.com/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-primary underline">Manage posts in Google <ExternalLink className="size-3.5" aria-hidden="true" /></a>
    </section>
  );
}
