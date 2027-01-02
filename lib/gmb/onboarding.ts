export const GBP_LOCATION = /^locations\/[0-9]{1,100}$/;
export const GBP_ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const verificationName = /^locations\/[0-9]{1,100}\/verifications\/[A-Za-z0-9_-]{1,128}$/;
const categoryName = /^(?:categories\/)?gcid:[a-z0-9_]{1,100}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const methods = ["AUTO", "SMS", "PHONE_CALL", "EMAIL", "ADDRESS"] as const;
export type Method = typeof methods[number];
export type Option = { method: string; destination: string; supported: boolean; handoffUrl: string | null };
export type Verification = { name: string; method: string; state: string };
export type Status = { hasVoiceOfMerchant: boolean | null; action: string; verifications: Verification[]; more: boolean; pending: boolean };
export type Category = { name: string; displayName: string };
type Business = { title: string; category: string; region: string; address: string; city: string; state: string; postal: string; phone: string; website: string };
type Selection = { locationName: string; accountName: string; ownerConfirmed: true };
export type Input =
  | ({ action: "status" } & Selection) | ({ action: "options" } & Selection)
  | ({ action: "start"; method: Method; destination: string; contact: string } & Selection)
  | ({ action: "complete"; verification: string; pin: string } & Selection)
  | { action: "categories"; region: string; query: string; ownerConfirmed: true }
  | { action: "validate"; accountName: string; business: Business; requestId: string; ownerConfirmed: true } | { action: "create"; accountName: string; business: Business; requestId: string; ownerConfirmed: true };

export class OnboardingError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "OnboardingError"; }
}

const invalid = (): never => { throw new OnboardingError(400, "Invalid onboarding request."); };
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OnboardingError(502, "Invalid Google response.");
  return value as Record<string, unknown>;
}
function inputRecord(value: unknown): Record<string, unknown> { try { return record(value); } catch { return invalid(); } }
function clean(value: unknown, max: number, required = true): string {
  if (typeof value !== "string" || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) return invalid();
  const result = value.trim();
  if (required && !result) return invalid();
  return result;
}
function region(value: unknown): string { const r = clean(value, 2); return /^[A-Z]{2}$/.test(r) ? r : invalid(); }
function site(value: unknown): string {
  const raw = clean(value, 2048, false);
  if (!raw) return "";
  try { const u = new URL(raw); if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return invalid(); return u.href; }
  catch { return invalid(); }
}
function business(value: unknown): Business {
  const b = inputRecord(value);
  const category = clean(b.category, 128);
  if (!categoryName.test(category)) return invalid();
  return { title: clean(b.title, 160), category, region: region(b.region), address: clean(b.address, 200),
    city: clean(b.city, 100), state: clean(b.state, 100), postal: clean(b.postal, 30),
    phone: clean(b.phone, 40), website: site(b.website) };
}
export function parseInput(value: unknown): Input {
  const d = inputRecord(value);
  if (d.ownerConfirmed !== true) throw new OnboardingError(403, "The business owner must explicitly request this action.");
  const action = d.action;
  if (action === "categories") {
    const query = clean(d.query, 80);
    if (!/^[\p{L}\p{N} .'-]+$/u.test(query)) return invalid();
    return { action, region: region(d.region), query, ownerConfirmed: true };
  }
  if (action === "validate" || action === "create") {
    const accountName = clean(d.accountName, 109);
    const requestId = clean(d.requestId, 36);
    if (!GBP_ACCOUNT.test(accountName) || !uuid.test(requestId)) return invalid();
    return { action, accountName, requestId, business: business(d.business), ownerConfirmed: true };
  }
  const locationName = clean(d.locationName, 110);
  const accountName = clean(d.accountName, 109);
  if (!GBP_LOCATION.test(locationName) || !GBP_ACCOUNT.test(accountName)) return invalid();
  if (action === "status" || action === "options") return { action, locationName, accountName, ownerConfirmed: true };
  if (action === "start") {
    if (!methods.includes(d.method as Method)) return invalid();
    return { action, locationName, accountName, method: d.method as Method, destination: clean(d.destination, 320, false), contact: clean(d.contact, 128, false), ownerConfirmed: true };
  }
  if (action === "complete") {
    const verification = clean(d.verification, 250);
    const pin = clean(d.pin, 16);
    if (!verificationName.test(verification) || !verification.startsWith(locationName + "/verifications/") || !/^[A-Za-z0-9]{4,16}$/.test(pin)) return invalid();
    return { action, locationName, accountName, verification, pin, ownerConfirmed: true };
  }
  return invalid();
}
export function locationBody(b: Business) {
  return {
    title: b.title, languageCode: "en", categories: { primaryCategory: { name: b.category } },
    storefrontAddress: { regionCode: b.region, addressLines: [b.address], locality: b.city, administrativeArea: b.state, postalCode: b.postal },
    phoneNumbers: { primaryPhone: b.phone }, ...(b.website ? { websiteUri: b.website } : {})
  };
}
const str = (value: unknown, max = 512): string => typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : "";
const rows = (value: unknown, max: number): unknown[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new OnboardingError(502, "Invalid Google response.");
  return value;
};
function googleHandoff(value: unknown): string | null {
  const raw = str(value, 4096);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && (u.hostname === "google.com" || u.hostname.endsWith(".google.com")) && !u.username && !u.password && !u.port ? u.href : null;
  } catch { return null; }
}
export function parseOptions(data: unknown): Option[] {
  return rows(record(data).options, 40).map(value => {
    const row = record(value);
    const method = str(row.verificationMethod, 50);
    let destination = "";
    if (method === "SMS" || method === "PHONE_CALL") destination = str(row.phoneNumber, 80);
    if (method === "EMAIL" && row.emailData) {
      const e = record(row.emailData);
      const user = str(e.user, 128), domain = str(e.domain, 128);
      if (/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(user) && /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(domain)) destination = user + "@" + domain;
    }
    if (method === "ADDRESS" || method === "MAIL") {
      const address = row.addressData ? record(row.addressData) : {};
      const postal = address.address ? record(address.address) : {};
      destination = [str(address.business, 100), ...rows(postal.addressLines, 10).map(v => str(v, 100)), str(postal.locality, 80), str(postal.postalCode, 30)].filter(Boolean).join(", ").slice(0, 320);
    }
    const supported = method === "AUTO" || (["SMS", "PHONE_CALL", "EMAIL", "ADDRESS"].includes(method) && Boolean(destination));
    return { method, destination, supported, handoffUrl: method === "OFFLINE_VIDEO" && row.offlineVideoData ? googleHandoff(record(row.offlineVideoData).videoCaptureUrl) : null };
  }).filter(row => row.method);
}
export function verificationRequest(input: Extract<Input, { action: "start" }>, options: Option[]) {
  const option = options.find(o => o.supported && o.method === input.method && o.destination === input.destination);
  if (!option) throw new OnboardingError(409, "Google no longer offers that verification option. Refresh the options.");
  const base = { method: input.method, languageCode: "en" };
  if (input.method === "SMS" || input.method === "PHONE_CALL") return { ...base, phoneNumber: option.destination };
  if (input.method === "EMAIL") return { ...base, emailAddress: option.destination };
  if (input.method === "ADDRESS") {
    if (!input.contact) return invalid();
    return { ...base, mailerContact: input.contact };
  }
  return base;
}
export function parseVerification(value: unknown, locationName: string): Verification {
  const v = record(value);
  const name = str(v.name, 250);
  if (!verificationName.test(name) || !name.startsWith(locationName + "/verifications/")) throw new OnboardingError(502, "Invalid Google verification response.");
  return { name, method: str(v.method, 50) || "UNKNOWN", state: str(v.state, 50) || "UNKNOWN" };
}
export function parseStatus(voice: unknown, history: unknown, locationName: string): Status {
  const v = record(voice), h = record(history);
  return {
    hasVoiceOfMerchant: typeof v.hasVoiceOfMerchant === "boolean" ? v.hasVoiceOfMerchant : null,
    action: v.hasVoiceOfMerchant === true ? "ready" : v.verify ? "verify" : v.waitForVoiceOfMerchant ? "review" : v.resolveOwnershipConflict ? "ownership" : v.complyWithGuidelines ? "guidelines" : "unknown",
    verifications: rows(h.verifications, 50).map(r => parseVerification(r, locationName)),
    more: Boolean(h.nextPageToken), pending: Boolean(v.verify && record(v.verify).hasPendingVerification === true)
  };
}
export function parseCategories(data: unknown): Category[] {
  return rows(record(data).categories, 100).map(v => record(v)).map(v => ({ name: str(v.name, 128), displayName: str(v.displayName, 200) }))
    .filter(v => categoryName.test(v.name) && v.displayName);
}
export function hasPotentialMatches(data: unknown): boolean { return rows(record(data).googleLocations, 10).length > 0; }
export function createdLocation(data: unknown): string {
  const name = str(record(data).name, 110);
  if (!GBP_LOCATION.test(name)) throw new OnboardingError(502, "Google did not confirm creation. Check Google before retrying.");
  return name;
}
