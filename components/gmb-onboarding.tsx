"use client";

import { useState, useRef } from "react";
import type { Category, Option, Status, Verification } from "@/lib/gmb/onboarding";

const google = "https://business.google.com/";
const help = "https://support.google.com/business/answer/7107242";
const button = "min-h-11 rounded-lg border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50";
const field = "w-full min-h-11 rounded-lg border bg-background px-3 py-2 text-sm";
const mainButton = button + " bg-primary text-primary-foreground hover:bg-primary/90";
async function post(input: Record<string, unknown>) {
  const response = await fetch("/api/gmb/onboarding", { method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json", "X-RankPulse-Action": "gmb-onboarding" }, body: JSON.stringify(input) });
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Google could not confirm the action.");
  return result;
}
function GoogleLink({ children }: { children: React.ReactNode }) {
  return <a href={google} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline">{children}</a>;
}
const initial = { title: "", category: "", region: "IN", address: "", city: "", state: "", postal: "", phone: "", website: "" };
export function GmbCreateProfile({ accountName }: { accountName: string }) {
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [business, setBusiness] = useState(initial);
  const [query, setQuery] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [validated, setValidated] = useState(false);
  const [created, setCreated] = useState(false);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const requestId = useRef("");
  function update(key: keyof typeof initial, value: string) {
    setBusiness(old => ({ ...old, [key]: value, ...(key === "region" ? { category: "" } : {}) }));
    if (key === "region") setCategories([]);
    setValidated(false);
    requestId.current = "";
  }
  async function run(action: "categories" | "validate" | "create") {
    if (lock.current || !confirmed || (action === "create" && !validated)) return;
    lock.current = true; setPending(true); setError(""); setMessage("");
    try {
      if (action === "categories") {
        setCategories([]);
        const data = await post({ action, region: business.region, query, ownerConfirmed: true });
        setCategories(Array.isArray(data.categories) ? data.categories as Category[] : []);
      } else {
        if (!requestId.current) requestId.current = crypto.randomUUID();
        const result = await post({ action, accountName, business, requestId: requestId.current, ownerConfirmed: true });
        setValidated(result.status === "validated");
        setMessage(result.status === "created" ? "Google returned a new location. Reload locations, select it, and check verification. It is not necessarily published yet." : String(result.message ?? "Status unavailable. Check Google."));
        if (result.status === "created") setCreated(true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to confirm the request.");
      if (action === "create") setValidated(false);
    } finally { lock.current = false; setPending(false); }
  }
  return <section className="space-y-3 rounded-xl border p-4" aria-label="Create or claim Google business">
    <h3 className="font-semibold">Create or claim a business</h3>
    <p className="text-sm text-muted-foreground">Search for your real business first. If it exists, claim it in Google instead of creating a duplicate. Service-area-only profiles, unusual addresses and ownership disputes should use Google directly.</p>
    <GoogleLink>Find, add or claim on Google</GoogleLink>
    {!open ? <div><button type="button" className={button} onClick={() => setOpen(true)}>Create a new storefront</button></div> : <fieldset disabled={pending || created} className="space-y-3">
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e => { setConfirmed(e.target.checked); setValidated(false); }} /> I am the business owner and request creation of this real business in the selected Google account.</label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">Business name<input className={field} value={business.title} onChange={e => update("title", e.target.value)} maxLength={160} /></label>
        <label className="text-sm">Country code (e.g. IN)<input className={field} value={business.region} onChange={e => update("region", e.target.value.toUpperCase())} maxLength={2} /></label>
        <label className="text-sm sm:col-span-2">Street address<input className={field} value={business.address} onChange={e => update("address", e.target.value)} /></label>
        {([["city", "City"], ["state", "State / province"], ["postal", "Postal code"], ["phone", "Business phone"], ["website", "Website (optional)"]] as const).map(([key, label]) => <label key={key} className="text-sm">{label}<input className={field} type={key === "website" ? "url" : key === "phone" ? "tel" : "text"} value={business[key]} onChange={e => update(key,e.target.value)} /></label>)}
      </div>
      <div className="flex flex-wrap items-end gap-2"><label className="min-w-40 flex-1 text-sm">Find Google category<input className={field} value={query} onChange={e => setQuery(e.target.value)} /></label><button type="button" className={button} disabled={!confirmed || !query.trim()} onClick={() => void run("categories")}>Find categories</button></div>
      <label className="block text-sm">Primary category<select className={field} value={business.category} onChange={e => update("category", e.target.value)}><option value="">Choose a Google category</option>{categories.map(c => <option key={c.name} value={c.name}>{c.displayName}</option>)}</select></label>
      <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={!confirmed || !business.category} onClick={() => void run("validate")}>Check duplicates and validate</button><button type="button" className={mainButton} disabled={!confirmed || !validated} onClick={() => void run("create")}>Confirm and create listing</button></div>
      <p className="text-xs text-muted-foreground">Validation does not create a listing. If Google finds a possible match, complete ownership checking with Google. Add hours and other optional details after your location is created.</p>
    </fieldset>}
    {pending && <p role="status" className="text-sm">Checking Google…</p>}{message && <p role="status" className="text-sm">{message}</p>}{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
  </section>;
}
const methodLabels: Record<string, string> = { AUTO: "Automatic verification (if eligible)", SMS: "Text message", PHONE_CALL: "Phone call", EMAIL: "Email", ADDRESS: "Postcard", OFFLINE_VIDEO: "Video on Google", TRUSTED_PARTNER: "Trusted partner (Google only)" };
const actionLabels: Record<string,string> = { ready: "Google confirms this profile is in good standing.", verify: "Google requires verification.", review: "Google is reviewing the profile. Wait for its decision.", ownership: "Google reports an ownership conflict. Request ownership through Google.", guidelines: "Google requires guideline or reinstatement steps.", unknown: "Google did not confirm the next action." };
const pinMethods = ["SMS", "PHONE_CALL", "EMAIL", "ADDRESS", "MAIL"];
export function GmbVerifyProfile({ accountName, locationName, locationTitle }: { accountName: string; locationName: string; locationTitle: string }) {
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [options, setOptions] = useState<Option[]>([]);
  const [pick, setPick] = useState(-1);
  const [pin, setPin] = useState("");
  const [contact, setContact] = useState("");
  const [verification, setVerification] = useState<Verification | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const chosen = options[pick];
  const pending = status?.verifications.find(v => v.state === "PENDING" && pinMethods.includes(v.method)) ?? (verification?.state === "PENDING" && pinMethods.includes(verification.method) ? verification : null);
  async function run(action: "status" | "options" | "start" | "complete") {
    if (lock.current || !confirmed) return;
    if (action === "start" && (!chosen?.supported || pending)) return;
    if (action === "complete" && !pending) return;
    lock.current = true; setBusy(true); setError("");
    try {
      const result = await post({ action, accountName, locationName, ownerConfirmed: true,
        ...(action === "start" && chosen ? { method: chosen.method, destination: chosen.destination, contact } : {}),
        ...(action === "complete" && pending ? { verification: pending.name, pin } : {}) });
      if (typeof result.action === "string" && Array.isArray(result.verifications)) {
        setStatus(result as unknown as Status);
        setVerification(null);
        setOptions(Array.isArray(result.options) ? result.options as Option[] : []);
        setPick(-1);
      } else if (result.verification) {
        setVerification(result.verification as Verification);
        setOptions([]); setPick(-1); setStatus(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Google did not confirm the result.");
      if (action === "start" || action === "complete") { setOptions([]); setPick(-1); setStatus(null); setVerification(null); }
    } finally { setPin(""); setContact(""); lock.current = false; setBusy(false); }
  }
  return <section className="space-y-3 rounded-xl border p-4" aria-label="Google business verification">
    <h3 className="font-semibold">Business verification</h3>
    <p className="text-sm">Selected profile: {locationTitle}</p><p className="text-sm text-muted-foreground">Google decides which verification methods are eligible and whether a profile is approved. No guaranteed instant verification.</p>
    <fieldset disabled={busy} className="space-y-3">
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e => { setConfirmed(e.target.checked); setStatus(null); setOptions([]); setPick(-1); setVerification(null); setPin(""); setContact(""); }} /> I am the owner of this selected business and directly request its verification.</label>
      <div className="flex flex-wrap gap-2"><button type="button" className={button} disabled={!confirmed} onClick={() => void run("status")}>Check verification status</button><button type="button" className={button} disabled={!confirmed || status?.action !== "verify" || !!pending || !!status.pending} onClick={() => void run("options")}>Show available methods</button></div>
      {status && <div className="space-y-1 text-sm"><p role="status">{actionLabels[status.action] ?? actionLabels.unknown}</p>{status.verifications.slice(0,5).map(v => <p key={v.name}>{methodLabels[v.method] ?? v.method}: {v.state}</p>)}{status.more && <p>More verification history exists. Check Google.</p>}</div>}
      {options.length > 0 && <div className="space-y-2">
        <label className="block text-sm">Choose a Google-provided method<select className={field} value={pick} onChange={e => setPick(Number(e.target.value))}><option value={-1}>Choose a method</option>{options.map((option, i) => <option key={i} value={i}>{methodLabels[option.method] ?? option.method}{option.destination ? " — " + option.destination : ""}{!option.supported ? " (continue on Google)" : ""}</option>)}</select></label>
        {chosen?.method === "ADDRESS" && <label className="block text-sm">Postcard contact name<input className={field} value={contact} onChange={e => setContact(e.target.value)} /></label>}
        <button type="button" className={mainButton} disabled={!confirmed || !chosen?.supported || (chosen.method === "ADDRESS" && !contact.trim())} onClick={() => void run("start")}>Confirm and start selected verification</button>
        {chosen && !chosen.supported && <p className="text-sm">Continue using {chosen.handoffUrl ? <a href={chosen.handoffUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline">Google’s video verification</a> : <GoogleLink>Google Business Profile</GoogleLink>}.</p>}
      </div>}
      {verification && <p role="status" className="text-sm">Google returned: {verification.state}. Refresh status to confirm current standing.</p>}
      {pending && <div className="space-y-2"><label className="block text-sm">PIN sent by Google<input className={field} type="password" autoComplete="off" inputMode="numeric" value={pin} onChange={e => setPin(e.target.value)} maxLength={16} /></label><button type="button" className={mainButton} disabled={!confirmed || pin.length < 4} onClick={() => void run("complete")}>Submit PIN to Google</button><p className="text-xs text-muted-foreground">Never share Google verification codes in chat or with another person. RankPulse submits the code directly and does not save it.</p></div>}
    </fieldset>
    {busy && <p role="status" className="text-sm">Checking Google…</p>}{error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    <p className="text-sm"><a href={help} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline">Google verification help</a> · <GoogleLink>Continue on Google</GoogleLink></p>
  </section>;
}
