import "server-only";
import * as Sentry from "@sentry/nextjs";
import { validatedGoogleReviewUri } from "./review-link";

const ACCOUNT_API = "https://mybusinessaccountmanagement.googleapis.com/v1";
const BUSINESS_API = "https://mybusinessbusinessinformation.googleapis.com/v1";
const ACCOUNT_NAME = /^accounts\/[0-9]{1,100}$/;
const LOCATION_NAME = /^locations\/[0-9]{1,100}$/;
const ACCOUNT_PAGE_SIZE = 20;
const LOCATION_PAGE_SIZE = 50;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DETAIL_MASK = [
  "name", "title", "languageCode", "phoneNumbers", "categories", "storefrontAddress",
  "websiteUri", "regularHours", "specialHours", "serviceArea", "openInfo", "profile",
  "metadata", "serviceItems",
].join(",");

type ErrorCode =
  | "disabled" | "invalid_input" | "unauthorized" | "forbidden" | "not_found"
  | "rate_limit" | "timeout" | "provider_error" | "invalid_response";

export class GmbApiError extends Error {
  constructor(public readonly code: ErrorCode, public readonly retryAfter?: number) {
    super(`GBP API: ${code}`);
    this.name = "GmbApiError";
  }
}

export interface GmbPage<T> {
  items: T[];
  nextPageToken: string | null;
}

export interface GmbAccount {
  name: string;
  accountName: string | null;
  type: string | null;
  role: string | null;
}

export interface GmbLocationSummary {
  name: string;
  title: string | null;
}

export interface GmbCategory {
  name: string;
  displayName: string | null;
}

export type Weekday = "MONDAY" | "TUESDAY" | "WEDNESDAY" | "THURSDAY" | "FRIDAY" | "SATURDAY" | "SUNDAY";

export interface GmbHoursPeriod {
  openDay: Weekday;
  openTime: string;
  closeDay: Weekday;
  closeTime: string;
}

export interface GmbAddress {
  addressLines: string[];
  locality: string | null;
  administrativeArea: string | null;
  postalCode: string | null;
  regionCode: string | null;
}

export interface GmbLocation extends GmbLocationSummary {
  languageCode: string | null;
  primaryPhone: string | null;
  additionalPhones: string[];
  websiteUri: string | null;
  primaryCategory: GmbCategory | null;
  additionalCategories: GmbCategory[];
  address: GmbAddress | null;
  serviceAreaType: string | null;
  serviceAreaNames: string[];
  regularHours: GmbHoursPeriod[];
  specialHoursCount: number;
  description: string | null;
  openStatus: string | null;
  serviceItemCount: number;
  metadata: {
    placeId: string | null;
    mapsUri: string | null;
    newReviewUri: string | null;
    hasGoogleUpdated: boolean | null;
    hasPendingEdits: boolean | null;
    hasVoiceOfMerchant: boolean | null;
    duplicateLocation: string | null;
    canModifyServiceList: boolean | null;
  };
}

function fail(code: ErrorCode): never {
  throw new GmbApiError(code);
}

function object(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) fail("invalid_response");
  return value as Record<string, unknown>;
}

function text(value: unknown, limit = 2048): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail("invalid_response");
  return value.trim() || null;
}

function array(value: unknown, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) fail("invalid_response");
  return value;
}

function texts(value: unknown, max: number, limit: number): string[] {
  return array(value, max).map((item) => {
    const result = text(item, limit);
    if (!result) fail("invalid_response");
    return result;
  });
}

function flag(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") fail("invalid_response");
  return value;
}

function webUrl(value: unknown): string | null {
  const candidate = text(value, 4096);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function validPageToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
}

function buildPage<T>(value: Record<string, unknown>, key: string, limit: number, parse: (value: unknown) => T): GmbPage<T> {
  const token = value.nextPageToken;
  if (token !== undefined && token !== "" && !validPageToken(token)) fail("invalid_response");
  return {
    items: array(value[key], limit).map(parse),
    nextPageToken: typeof token === "string" && token ? token : null,
  };
}

function pageParams(size: number, token?: string): URLSearchParams {
  const params = new URLSearchParams({ pageSize: String(size) });
  if (token !== undefined) {
    if (!validPageToken(token)) fail("invalid_input");
    params.set("pageToken", token);
  }
  return params;
}

function parseAccount(value: unknown): GmbAccount {
  const account = object(value);
  if (typeof account.name !== "string" || !ACCOUNT_NAME.test(account.name)) fail("invalid_response");
  return {
    name: account.name,
    accountName: text(account.accountName, 512),
    type: text(account.type, 64),
    role: text(account.role, 64),
  };
}

function parseSummary(value: unknown): GmbLocationSummary {
  const location = object(value);
  if (typeof location.name !== "string" || !LOCATION_NAME.test(location.name)) fail("invalid_response");
  return { name: location.name, title: text(location.title, 512) };
}

function parseCategory(value: unknown): GmbCategory {
  const category = object(value);
  const name = text(category.name, 256);
  if (!name) fail("invalid_response");
  return { name, displayName: text(category.displayName, 512) };
}

const weekdays = new Set<string>(["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]);

function weekday(value: unknown): Weekday {
  if (typeof value !== "string" || !weekdays.has(value)) fail("invalid_response");
  return value as Weekday;
}

function timeOfDay(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_response");
  const time = object(value);
  const hours = time.hours ?? 0;
  const minutes = time.minutes ?? 0;
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 0 || hours > 24 ||
      typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > 59 ||
      (hours === 24 && minutes !== 0) || (time.seconds ?? 0) !== 0 || (time.nanos ?? 0) !== 0) fail("invalid_response");
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function parseHours(value: unknown): GmbHoursPeriod {
  const hours = object(value);
  return {
    openDay: weekday(hours.openDay),
    openTime: timeOfDay(hours.openTime),
    closeDay: weekday(hours.closeDay),
    closeTime: timeOfDay(hours.closeTime),
  };
}

function parseLocation(value: unknown): GmbLocation {
  const location = object(value);
  const summary = parseSummary(location);
  const numbers = object(location.phoneNumbers);
  const categories = object(location.categories);
  const area = object(location.serviceArea);
  const areaType = text(area.businessType, 64);
  const address = object(location.storefrontAddress);
  const metadata = object(location.metadata);
  return {
    ...summary,
    languageCode: text(location.languageCode, 32),
    primaryPhone: text(numbers.primaryPhone, 128),
    additionalPhones: texts(numbers.additionalPhones, 20, 128),
    websiteUri: webUrl(location.websiteUri),
    primaryCategory: categories.primaryCategory == null ? null : parseCategory(categories.primaryCategory),
    additionalCategories: array(categories.additionalCategories, 100).map(parseCategory),
    address: location.storefrontAddress == null || areaType === "CUSTOMER_LOCATION_ONLY" ? null : {
      addressLines: texts(address.addressLines, 20, 512),
      locality: text(address.locality, 256),
      administrativeArea: text(address.administrativeArea, 256),
      postalCode: text(address.postalCode, 64),
      regionCode: text(address.regionCode, 16),
    },
    serviceAreaType: areaType,
    serviceAreaNames: array(object(area.places).placeInfos, 100)
      .map((item) => text(object(item).placeName, 512)).filter((name): name is string => name !== null),
    regularHours: array(object(location.regularHours).periods, 200).map(parseHours),
    specialHoursCount: array(object(location.specialHours).specialHourPeriods, 1000).length,
    description: text(object(location.profile).description, 4096),
    openStatus: text(object(location.openInfo).status, 64),
    serviceItemCount: array(location.serviceItems, 1000).length,
    metadata: {
      placeId: text(metadata.placeId, 256),
      mapsUri: webUrl(metadata.mapsUri),
      newReviewUri: validatedGoogleReviewUri(metadata.newReviewUri),
      hasGoogleUpdated: flag(metadata.hasGoogleUpdated),
      hasPendingEdits: flag(metadata.hasPendingEdits),
      hasVoiceOfMerchant: flag(metadata.hasVoiceOfMerchant),
      duplicateLocation: text(metadata.duplicateLocation, 256),
      canModifyServiceList: flag(metadata.canModifyServiceList),
    },
  };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    fail("invalid_response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let content = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        fail("invalid_response");
      }
      content += decoder.decode(value, { stream: true });
    }
    const result: unknown = JSON.parse(content + decoder.decode());
    if (result === null || typeof result !== "object" || Array.isArray(result)) fail("invalid_response");
    return result as Record<string, unknown>;
  } catch (error) {
    if (error instanceof GmbApiError) throw error;
    fail("invalid_response");
  } finally {
    reader.releaseLock();
  }
}

async function apiRequest<T>(operation: string, accessToken: string, buildUrl: () => URL, parse: (result: Record<string, unknown>) => T): Promise<T> {
  if (process.env.GMB_ENABLED !== "true") fail("disabled");
  if (typeof accessToken !== "string" || accessToken.length > 4096 || !/^[\x21-\x7e]+$/.test(accessToken)) fail("invalid_input");

  const timeout = AbortSignal.timeout(TIMEOUT_MS);

  try {
    const response = await fetch(buildUrl(), {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: timeout,
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) fail("unauthorized");
      if (response.status === 403) fail("forbidden");
      if (response.status === 404) fail("not_found");
      if (response.status === 429) {
        const raw = response.headers.get("retry-after");
        const seconds = raw && /^\d+$/.test(raw) ? Number(raw) : 60;
        throw new GmbApiError("rate_limit", Math.max(1, Math.min(seconds, 3600)));
      }
      fail("provider_error");
    }

    return parse(await readJson(response));
  } catch (error) {
    if (timeout.aborted) fail("timeout");
    const safe = error instanceof GmbApiError ? error : new GmbApiError("provider_error");
    if (safe.code === "provider_error" || safe.code === "invalid_response") {
      Sentry.captureException(new Error(`GBP API ${operation}: ${safe.code}`));
    }
    throw safe;
  }
}

export function listGmbAccounts(accessToken: string, pageToken?: string): Promise<GmbPage<GmbAccount>> {
  return apiRequest("list_accounts", accessToken, () => {
    const url = new URL(`${ACCOUNT_API}/accounts`);
    url.search = pageParams(ACCOUNT_PAGE_SIZE, pageToken).toString();
    return url;
  }, (data) => buildPage(data, "accounts", ACCOUNT_PAGE_SIZE, parseAccount));
}

export function listGmbLocations(accessToken: string, accountName: string, pageToken?: string): Promise<GmbPage<GmbLocationSummary>> {
  return apiRequest("list_locations", accessToken, () => {
    if (!ACCOUNT_NAME.test(accountName)) fail("invalid_input");
    const url = new URL(`${BUSINESS_API}/${accountName}/locations`);
    const params = pageParams(LOCATION_PAGE_SIZE, pageToken);
    params.set("readMask", "name,title");
    url.search = params.toString();
    return url;
  }, (data) => buildPage(data, "locations", LOCATION_PAGE_SIZE, parseSummary));
}

export function getGmbLocation(accessToken: string, locationName: string): Promise<GmbLocation> {
  return apiRequest("get_location", accessToken, () => {
    if (!LOCATION_NAME.test(locationName)) fail("invalid_input");
    const url = new URL(`${BUSINESS_API}/${locationName}`);
    url.searchParams.set("readMask", DETAIL_MASK);
    return url;
  }, (data) => {
    const location = parseLocation(data);
    if (location.name !== locationName) fail("invalid_response");
    return location;
  });
}
