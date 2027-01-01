"use client";

import * as Sentry from "@sentry/nextjs";
import { CalendarClock, CheckCircle2, ExternalLink, LoaderCircle } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { GmbPostLanguage, GmbPostScheduleInput, GmbPostState, GmbPostTopic, GmbScheduledPost } from "@/lib/gmb/posts";

type ActionType = "NONE" | "BOOK" | "ORDER" | "SHOP" | "LEARN_MORE" | "SIGN_UP" | "CALL";
type Form = {
  topic: GmbPostTopic;
  language: GmbPostLanguage;
  summary: string;
  scheduledLocal: string;
  eventTitle: string;
  startsLocal: string;
  endsLocal: string;
  couponCode: string;
  redeemOnlineUrl: string;
  termsConditions: string;
  action: ActionType;
  actionUrl: string;
};
type Props = {
  enabled: boolean;
  accountName: string;
  locationName: string;
  locationTitle: string;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onConnectionChanged?: () => void;
};

const inputClass = "min-h-11 w-full rounded-lg border bg-card px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60";
const buttonClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50";
const secondaryClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-4 py-2.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
const labels: Record<GmbPostTopic, string> = { STANDARD: "Business update", EVENT: "Event", OFFER: "Offer" };
const states: Record<GmbPostState, string> = {
  SCHEDULED: "Scheduled by Google",
  PROCESSING: "Google is processing the post",
  LIVE: "Google reports the post is live",
  REJECTED: "Google rejected the post",
  RECURRING: "Google reports a recurring post",
};
const actions: Record<ActionType, string> = {
  NONE: "No button", BOOK: "Book", ORDER: "Order", SHOP: "Shop",
  LEARN_MORE: "Learn more", SIGN_UP: "Sign up", CALL: "Call",
};

function initialForm(): Form {
  return { topic: "STANDARD", language: "en", summary: "", scheduledLocal: "", eventTitle: "", startsLocal: "", endsLocal: "", couponCode: "", redeemOnlineUrl: "", termsConditions: "", action: "NONE", actionUrl: "" };
}

function localDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (number: number) => String(number).padStart(2, "0");
  const actual = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return actual === value ? date : null;
}

function eventDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
  const date = new Date(value + ":00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value;
}

function clean(value: string, max: number): string {
  const result = value.trim();
  if (!result || result.length > max || /[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(result)) {
    throw new Error("Use valid plain text without HTML or control characters.");
  }
  return result;
}

function validHttps(value: string): string {
  const result = clean(value, 2048);
  let url: URL;
  try { url = new URL(result); } catch { throw new Error("Enter a valid HTTPS website link."); }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".") ||
      /^(?:localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/i.test(url.hostname) ||
      url.hostname.endsWith(".local") || url.hostname.endsWith(".internal")) {
    throw new Error("Enter a public HTTPS website link.");
  }
  return result;
}

function buildInput(form: Form, accountName: string, locationName: string, now = Date.now()): GmbPostScheduleInput {
  if (!/^accounts\/[0-9]{1,100}$/.test(accountName) || !/^locations\/[0-9]{1,100}$/.test(locationName)) {
    throw new Error("Choose a valid Google Business location.");
  }
  const date = localDate(form.scheduledLocal);
  if (!date || date.getTime() < now + 5 * 60 * 1000 || date.getTime() > now + 30 * 24 * 60 * 60 * 1000) {
    throw new Error("Choose a publishing time from 5 minutes to 30 days in the future.");
  }
  const base = { accountName, locationName, scheduledAt: date.toISOString(), language: form.language, summary: clean(form.summary, 1500), confirmed: true as const };
  const callToAction = form.topic === "OFFER" || form.action === "NONE" ? undefined : form.action === "CALL" ? { actionType: "CALL" as const } : { actionType: form.action, url: validHttps(form.actionUrl) };
  if (form.topic === "STANDARD") return { ...base, topic: "STANDARD", ...(callToAction ? { callToAction } : {}) };
  if (!eventDate(form.startsLocal) || !eventDate(form.endsLocal) || form.endsLocal <= form.startsLocal) {
    throw new Error("Choose valid event or offer start and end times in the business's local time zone.");
  }
  const event = { title: clean(form.eventTitle, 100), startsLocal: form.startsLocal, endsLocal: form.endsLocal };
  if (form.topic === "EVENT") return { ...base, topic: "EVENT", event, ...(callToAction ? { callToAction } : {}) };
  const offer = {
    ...(form.couponCode.trim() ? { couponCode: clean(form.couponCode, 100) } : {}),
    ...(form.redeemOnlineUrl.trim() ? { redeemOnlineUrl: validHttps(form.redeemOnlineUrl) } : {}),
    ...(form.termsConditions.trim() ? { termsConditions: clean(form.termsConditions, 1000) } : {}),
  };
  return { ...base, topic: "OFFER", event, offer };
}

function parseResult(value: unknown, expected: GmbPostScheduleInput): GmbScheduledPost {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Schedule could not be confirmed.");
  const result = value as Record<string, unknown>;
  if (result.status !== "accepted" || result.accountName !== expected.accountName || result.locationName !== expected.locationName ||
      result.topic !== expected.topic || result.scheduledAt !== expected.scheduledAt ||
      typeof result.postId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(result.postId) ||
      typeof result.state !== "string" || !Object.hasOwn(states, result.state)) throw new Error("Schedule could not be confirmed.");
  return { postId: result.postId, scheduledAt: expected.scheduledAt, state: result.state as GmbPostState };
}

export function GmbPostScheduler({ enabled, accountName, locationName, locationTitle, disabled = false, onBusyChange, onConnectionChanged }: Props) {
  const id = useId();
  const router = useRouter();
  const [form, setForm] = useState<Form>(initialForm);
  const [preview, setPreview] = useState<GmbPostScheduleInput | null>(null);
  const [approved, setApproved] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<GmbScheduledPost | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [checkedGoogle, setCheckedGoogle] = useState(false);
  const inFlight = useRef(false);
  const locked = disabled || pending || attempted || !enabled;
  const isOffer = form.topic === "OFFER";
  const hasEvent = form.topic !== "STANDARD";

  function update<K extends keyof Form>(key: K, value: Form[K]) {
    if (locked) return;
    setForm((current) => ({ ...current, [key]: value, ...(key === "topic" && value === "OFFER" ? { action: "NONE", actionUrl: "" } : {}) }));
    setPreview(null);
    setApproved(false);
    setError(null);
  }

  function prepare() {
    if (locked) return;
    try {
      const next = buildInput(form, accountName, locationName);
      setPreview(next);
      setApproved(false);
      setError(null);
    } catch (failure) {
      setPreview(null);
      setApproved(false);
      setError(failure instanceof Error ? failure.message : "Check the post details.");
    }
  }

  async function schedule() {
    if (locked || inFlight.current || !preview || !approved) return;
    let input: GmbPostScheduleInput;
    try {
      input = buildInput(form, accountName, locationName);
      if (JSON.stringify(input) !== JSON.stringify(preview)) throw new Error("Review the updated post before approving it.");
    } catch (failure) {
      setPreview(null);
      setApproved(false);
      setError(failure instanceof Error ? failure.message : "Review the post details.");
      return;
    }
    inFlight.current = true;
    setPending(true);
    setAttempted(true);
    setCheckedGoogle(false);
    setApproved(false);
    setError(null);
    onBusyChange?.(true);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 50000);

    try {
      const response = await fetch("/api/gmb/posts/schedule", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json", "X-RankPulse-Action": "schedule-gmb-post" },
        body: JSON.stringify(input), signal: controller.signal,
      });
      const data: unknown = await response.json();
      if (!response.ok) {
        const failure = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
        if (response.status === 401) {
          router.push("/login");
          return;
        }
        if (["connection_required", "connection_changed", "reconnect_required"].includes(String(failure.code))) onConnectionChanged?.();
        setError(typeof failure.error === "string" && failure.error.length <= 300 ? failure.error : "Scheduling was not confirmed. Check Google before trying again.");
        return;
      }
      setResult(parseResult(data, input));
    } catch {
      Sentry.captureException(new Error("GBP post scheduler request could not be confirmed."));
      setError("Scheduling was not confirmed. Check your business posts in Google before trying again.");
    } finally {
      window.clearTimeout(timeout);
      inFlight.current = false;
      setPending(false);
      onBusyChange?.(false);
    }
  }

  function reset() {
    if (pending || disabled || (!result && !checkedGoogle)) return;
    setForm(initialForm());
    setPreview(null);
    setApproved(false);
    setAttempted(false);
    setCheckedGoogle(false);
    setResult(null);
    setError(null);
  }

  if (!enabled) return null;

  return (
    <section aria-label="Google post scheduler" aria-busy={pending} className="min-w-0 space-y-4 border-t pt-5">
      <div>
        <h3 className="flex items-center gap-2 text-base font-semibold"><CalendarClock className="size-5 text-primary" aria-hidden="true" /> Post scheduler</h3>
        <p className="mt-1 break-words text-sm text-muted-foreground">Schedule a post for {locationTitle} directly in Google.</p>
      </div>
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      <fieldset disabled={locked} className="min-w-0 space-y-4 rounded-xl border bg-background p-4">
        <legend className="px-1 text-sm font-semibold">Post details</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={id + "-topic"} className="block text-sm font-medium">Post type</label>
            <select id={id + "-topic"} className={inputClass} value={form.topic} onChange={(event) => { if (Object.hasOwn(labels, event.target.value)) update("topic", event.target.value as GmbPostTopic); }}>
              {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <label htmlFor={id + "-language"} className="block text-sm font-medium">Language</label>
            <select id={id + "-language"} value={form.language} className={inputClass} onChange={(event) => { if (event.target.value === "en" || event.target.value === "hi") update("language", event.target.value); }}>
              <option value="en">English</option><option value="hi">हिंदी</option>
            </select>
          </div>
        </div>
        <div className="space-y-1">
          <label htmlFor={id + "-summary"} className="block text-sm font-medium">Post content</label>
          <textarea id={id + "-summary"} className={`${inputClass} resize-y`} rows={5} maxLength={1500} value={form.summary} placeholder="Write the update, event details or offer." onChange={(event) => update("summary", event.target.value)} />
          <p className="text-right text-xs tabular-nums text-muted-foreground">{form.summary.length}/1500</p>
        </div>
        <div className="space-y-1">
          <label htmlFor={id + "-schedule"} className="block text-sm font-medium">Publish date and time</label>
          <input id={id + "-schedule"} type="datetime-local" className={inputClass} value={form.scheduledLocal} onChange={(event) => update("scheduledLocal", event.target.value)} />
          <p className="text-xs text-muted-foreground">Your device time zone. Schedule from 5 minutes to 30 days ahead.</p>
        </div>
        {hasEvent && <div className="space-y-3 rounded-lg border bg-card p-3">
          <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-title"}><span>{isOffer ? "Offer title" : "Event title"}</span><input id={id + "-title"} className={inputClass} maxLength={100} value={form.eventTitle} onChange={(event) => update("eventTitle", event.target.value)} /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-starts"}><span>Starts</span><input id={id + "-starts"} type="datetime-local" className={inputClass} value={form.startsLocal} onChange={(event) => update("startsLocal", event.target.value)} /></label>
            <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-ends"}><span>Ends</span><input id={id + "-ends"} type="datetime-local" className={inputClass} value={form.endsLocal} onChange={(event) => update("endsLocal", event.target.value)} /></label>
          </div>
          <p className="text-xs text-muted-foreground">Event and offer dates use the business location&apos;s local time zone.</p>
        </div>}
        {isOffer ? <div className="space-y-3">
          <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-coupon"}><span>Coupon code (optional)</span><input id={id + "-coupon"} value={form.couponCode} maxLength={100} className={inputClass} onChange={(event) => update("couponCode", event.target.value)} /></label>
          <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-redeem"}><span>Redemption link (optional)</span><input id={id + "-redeem"} type="url" value={form.redeemOnlineUrl} maxLength={2048} className={inputClass} placeholder="https://…" onChange={(event) => update("redeemOnlineUrl", event.target.value)} /></label>
          <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-terms"}><span>Terms and conditions (optional)</span><textarea id={id + "-terms"} value={form.termsConditions} maxLength={1000} rows={3} className={`${inputClass} resize-y`} onChange={(event) => update("termsConditions", event.target.value)} /></label>
        </div> : <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-action"}><span>Call to action</span><select id={id + "-action"} className={inputClass} value={form.action} onChange={(event) => { if (Object.hasOwn(actions, event.target.value)) update("action", event.target.value as ActionType); }}>{Object.entries(actions).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
          {form.action !== "NONE" && form.action !== "CALL" && <label className="block space-y-1 text-sm font-medium" htmlFor={id + "-action-url"}><span>Button link</span><input id={id + "-action-url"} type="url" className={inputClass} value={form.actionUrl} maxLength={2048} placeholder="https://…" onChange={(event) => update("actionUrl", event.target.value)} /></label>}
        </div>}
        <button type="button" className={secondaryClass} onClick={prepare} disabled={locked}>Review schedule</button>
      </fieldset>
      {preview && <section aria-label="Post approval" className="space-y-3 rounded-xl border bg-card p-4">
        <h4 className="text-sm font-semibold">Review before scheduling</h4>
        <p className="break-words text-sm"><strong>{locationTitle}</strong> · {labels[preview.topic]} · {preview.language === "hi" ? "Hindi" : "English"}</p>
        <p className="text-sm font-medium">{new Date(preview.scheduledAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} ({Intl.DateTimeFormat().resolvedOptions().timeZone})</p>
        <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">{preview.summary}</p>
        {preview.topic !== "STANDARD" && <div className="space-y-1 break-words text-sm"><p><strong>{preview.event.title}</strong></p><p>{preview.event.startsLocal.replace("T", " ")} – {preview.event.endsLocal.replace("T", " ")} (business local time)</p></div>}
        {preview.topic === "OFFER" && <div className="space-y-1 break-all text-sm">{preview.offer.couponCode && <p>Coupon: {preview.offer.couponCode}</p>}{preview.offer.redeemOnlineUrl && <p>Redemption link: {preview.offer.redeemOnlineUrl}</p>}{preview.offer.termsConditions && <p>Terms: {preview.offer.termsConditions}</p>}</div>}
        {preview.topic !== "OFFER" && preview.callToAction && <p className="break-all text-sm">Button: {actions[preview.callToAction.actionType]}{preview.callToAction.url ? ` · ${preview.callToAction.url}` : ""}</p>}
        {!attempted && <>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={approved} disabled={locked} onChange={(event) => setApproved(event.target.checked)} /><span>I am authorized to publish this exact content on this business profile at the displayed time and have checked <a href="https://support.google.com/business/answer/7213077" target="_blank" rel="noopener noreferrer" className="text-primary underline">Google post policies</a>.</span></label>
          <button type="button" className={buttonClass} disabled={locked || !approved} onClick={() => void schedule()}><CalendarClock className="size-4" aria-hidden="true" /> Approve &amp; schedule</button>
        </>}
        {pending && <p role="status" className="flex items-center gap-2 text-sm"><LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> Waiting for Google confirmation…</p>}
      </section>}
      {result && <div role="status" className="space-y-2 rounded-lg border bg-background p-4 text-sm"><p className="flex items-center gap-2 font-semibold">{result.state === "SCHEDULED" && <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />}{states[result.state]}</p><p className="break-all text-xs text-muted-foreground">Google post reference: {result.postId}</p>{result.state !== "SCHEDULED" && <p>Verify the post status directly in Google. Do not assume it will publish at the requested time.</p>}</div>}
      {attempted && !pending && <div className="space-y-3">
        <a href="https://business.google.com/" target="_blank" rel="noopener noreferrer" className={secondaryClass}>Check posts on Google <ExternalLink className="size-4" aria-hidden="true" /></a>
        {!result && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={checkedGoogle} disabled={disabled} onChange={(event) => setCheckedGoogle(event.target.checked)} /><span>I checked Google for the previous post before starting another request.</span></label>}
        <button type="button" className={secondaryClass} disabled={disabled || (!result && !checkedGoogle)} onClick={reset}>Start a new post</button>
      </div>}
    </section>
  );
}
