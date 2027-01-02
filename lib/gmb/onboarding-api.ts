import "server-only";
import { listGmbAccounts, listGmbLocations, getGmbLocation } from "@/lib/gmb/client";
import { createdLocation, hasPotentialMatches, locationBody, OnboardingError, parseCategories, parseOptions, parseStatus, parseVerification, verificationRequest, type Input } from "@/lib/gmb/onboarding";

const businessApi = "https://mybusinessbusinessinformation.googleapis.com/v1";
const verificationApi = "https://mybusinessverifications.googleapis.com/v1";

async function request(token: string, url: string, body?: unknown): Promise<unknown> {
  const signal = AbortSignal.timeout(12000);
  try {
    const res = await fetch(url, { method: body === undefined ? "GET" : "POST", signal, cache: "no-store", redirect: "error",
      headers: { Authorization: "Bearer " + token, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) throw new OnboardingError(403, "Google permission is unavailable. Reconnect or check API access.");
      if (res.status === 429) throw new OnboardingError(429, "Google request limit reached. Please wait.");
      if (res.status === 400 || res.status === 409) throw new OnboardingError(409, "Google could not accept this request. Check the profile and current verification status.");
      throw new OnboardingError(502, "Google could not confirm the request. Check its status before retrying.");
    }
    if (!res.body) throw new OnboardingError(502, "Google response unavailable.");
    const reader = res.body.getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "", bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1024 * 1024) { await reader.cancel(); throw new OnboardingError(502, "Google response too large."); }
        text += decoder.decode(value, { stream: true });
      }
      return JSON.parse(text + decoder.decode()) as unknown;
    } finally { reader.releaseLock(); }
  } catch (error) {
    if (error instanceof OnboardingError) throw error;
    throw new OnboardingError(502, "Google could not confirm the request. Check its status before retrying.");
  }
}
async function ownedAccount(token: string, name: string) {
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await listGmbAccounts(token, cursor);
    const match = page.items.find(a => a.name === name);
    if (match) {
      if (match.type !== "PERSONAL" && !["OWNER", "PRIMARY_OWNER"].includes(match.role ?? "")) throw new OnboardingError(403, "Choose an owner-managed account.");
      return;
    }
    if (!page.nextPageToken) break;
    cursor = page.nextPageToken;
  }
  throw new OnboardingError(403, "This account could not be verified.");
}
async function accessibleLocation(token: string, account: string, name: string) {
  let cursor: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await listGmbLocations(token, account, cursor);
    if (page.items.some(l => l.name === name)) return;
    if (!page.nextPageToken) break;
    cursor = page.nextPageToken;
  }
  throw new OnboardingError(403, "This location could not be verified in the selected account.");
}
type Fresh = () => Promise<boolean>;
async function confirm(fresh: Fresh) {
  if (!await fresh()) throw new OnboardingError(409, "Your Google connection changed. Try again.");
}
async function status(token: string, name: string) {
  const voice = await request(token, verificationApi + "/" + name + "/VoiceOfMerchantState");
  const history = await request(token, verificationApi + "/" + name + "/verifications?pageSize=25");
  return parseStatus(voice, history, name);
}
async function options(token: string, name: string) {
  return parseOptions(await request(token, verificationApi + "/" + name + ":fetchVerificationOptions", { languageCode: "en" }));
}
function nested(value: unknown): unknown {
  return value && typeof value === "object" && "verification" in value ? value.verification : undefined;
}
export async function performOnboarding(token: string, input: Input, fresh: Fresh): Promise<Record<string, unknown>> {
  if (input.action === "categories") {
    const query = new URLSearchParams({ regionCode: input.region, languageCode: "en", view: "BASIC", pageSize: "50", filter: "displayName=" + input.query });
    await confirm(fresh);
    return { categories: parseCategories(await request(token, businessApi + "/categories?" + query)) };
  }
  if (input.action === "validate" || input.action === "create") {
    await ownedAccount(token, input.accountName);
    const location = locationBody(input.business);
    await confirm(fresh);
    const matches = await request(token, businessApi + "/googleLocations:search", { location, pageSize: 10 });
    if (hasPotentialMatches(matches)) return { status: "possible_match", message: "Google found possible existing listings. Review or claim the existing profile in Google to avoid duplicates." };
    await confirm(fresh);
    const base = businessApi + "/" + input.accountName + "/locations";
    await request(token, base + "?validateOnly=true", location);
    if (input.action === "validate") return { status: "validated", message: "Google accepted the details for validation; no profile was created." };
    await confirm(fresh);
    const name = createdLocation(await request(token, base + "?requestId=" + encodeURIComponent(input.requestId), location));
    return { status: "created", locationName: name };
  }
  const name = input.locationName;
  await ownedAccount(token, input.accountName);
  await accessibleLocation(token, input.accountName, name);
  const location = await getGmbLocation(token, name);
  await confirm(fresh);
  if (input.action === "status") return { ...await status(token, name) };
  if (location.serviceAreaType === "CUSTOMER_LOCATION_ONLY") throw new OnboardingError(409, "For service-area-only businesses, use Google's verification flow to provide the private verification address.");
  const current = await status(token, name);
  if (current.hasVoiceOfMerchant === true || current.action !== "verify") return { ...current, options: [] };
  if (input.action === "options") {
    await confirm(fresh);
    return { ...current, options: await options(token, name) };
  }
  if (input.action === "start") {
    if (current.more || current.pending || current.verifications.some(v => v.state === "PENDING")) throw new OnboardingError(409, "A verification may already be pending. Refresh status rather than send another code.");
    const data = verificationRequest(input, await options(token, name));
    await confirm(fresh);
    const result = await request(token, verificationApi + "/" + name + ":verify", data);
    return { verification: parseVerification(nested(result), name) };
  }
  if (input.action === "complete") {
    if (!current.verifications.some(v => v.name === input.verification && v.state === "PENDING" && ["SMS", "PHONE_CALL", "EMAIL", "ADDRESS", "MAIL"].includes(v.method))) {
      throw new OnboardingError(409, "This pending PIN verification is no longer available. Refresh status.");
    }
    await confirm(fresh);
    const result = await request(token, verificationApi + "/" + input.verification + ":complete", { pin: input.pin });
    return { verification: parseVerification(nested(result), name) };
  }
  throw new OnboardingError(400, "Invalid action.");
}
