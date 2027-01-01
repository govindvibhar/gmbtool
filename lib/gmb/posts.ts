import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GmbApiError } from "./client";

const API = "https://mybusiness.googleapis.com/v4";
const ACCOUNT = /^accounts\/[0-9]{1,100}$/;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const POST_ID = /^[A-Za-z0-9_-]{1,200}$/;
const TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MIN_LEAD_MS = 5 * 60 * 1000;
const MAX_LEAD_MS = 30 * 24 * 60 * 60 * 1000;
const controls = /[<>\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/;
const actions = new Set(["BOOK", "ORDER", "SHOP", "LEARN_MORE", "SIGN_UP", "CALL"]);
const states = new Set(["SCHEDULED", "PROCESSING", "LIVE", "REJECTED", "RECURRING"]);

export type GmbPostTopic = "STANDARD" | "EVENT" | "OFFER";
export type GmbPostLanguage = "en" | "hi";
export type GmbPostState = "SCHEDULED" | "PROCESSING" | "LIVE" | "REJECTED" | "RECURRING";
type ActionType = "BOOK" | "ORDER" | "SHOP" | "LEARN_MORE" | "SIGN_UP" | "CALL";
type EventDetails = { title: string; startsLocal: string; endsLocal: string };
type OfferDetails = { couponCode?: string; redeemOnlineUrl?: string; termsConditions?: string };
type CallToAction = { actionType: ActionType; url?: string };
type BaseInput = {
  accountName: string;
  locationName: string;
  scheduledAt: string;
  language: GmbPostLanguage;
  summary: string;
  confirmed: true;
};

export type GmbPostScheduleInput =
  | (BaseInput & { topic: "STANDARD"; callToAction?: CallToAction })
  | (BaseInput & { topic: "EVENT"; event: EventDetails; callToAction?: CallToAction })
  | (BaseInput & { topic: "OFFER"; event: EventDetails; offer: OfferDetails });

export interface GmbScheduledPost {
  postId: string;
  scheduledAt: string;
  state: GmbPostState;
}

export class GmbPostScheduleError extends Error {
  constructor(readonly code: "consent_required" | "connection_changed" | "schedule_unconfirmed") {
    super(`GBP post schedule: ${code}`);
    this.name = "GmbPostScheduleError";
  }
}

function invalid(): never {
  throw new GmbApiError("invalid_input");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (!Object.keys(value).every((key) => keys.includes(key))) invalid();
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() ||
      value.length > max || controls.test(value)) invalid();
  return value;
}

function httpsUrl(value: unknown): string {
  const raw = text(value, 2048);
  let url: URL;
  try { url = new URL(raw); } catch { invalid(); }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".") ||
      /^(?:localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/i.test(url.hostname) ||
      url.hostname.endsWith(".local") || url.hostname.endsWith(".internal")) invalid();
  return raw;
}

function scheduledTime(value: unknown, now: number): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalid();
  const at = Date.parse(value);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value ||
      at < now + MIN_LEAD_MS || at > now + MAX_LEAD_MS) invalid();
  return value;
}

function localTime(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + ":00Z")) ||
      new Date(value + ":00Z").toISOString().slice(0, 16) !== value) invalid();
  return value;
}

function eventDetails(value: unknown): EventDetails {
  const event = record(value);
  onlyKeys(event, ["title", "startsLocal", "endsLocal"]);
  const title = text(event.title, 100);
  const startsLocal = localTime(event.startsLocal);
  const endsLocal = localTime(event.endsLocal);
  if (endsLocal <= startsLocal) invalid();
  return { title, startsLocal, endsLocal };
}

function offerDetails(value: unknown): OfferDetails {
  const offer = record(value);
  onlyKeys(offer, ["couponCode", "redeemOnlineUrl", "termsConditions"]);
  return {
    ...(offer.couponCode === undefined ? {} : { couponCode: text(offer.couponCode, 100) }),
    ...(offer.redeemOnlineUrl === undefined ? {} : { redeemOnlineUrl: httpsUrl(offer.redeemOnlineUrl) }),
    ...(offer.termsConditions === undefined ? {} : { termsConditions: text(offer.termsConditions, 1000) }),
  };
}

function callToAction(value: unknown): CallToAction {
  const action = record(value);
  onlyKeys(action, ["actionType", "url"]);
  if (typeof action.actionType !== "string" || !actions.has(action.actionType)) invalid();
  const actionType = action.actionType as ActionType;
  if (actionType === "CALL") {
    if (action.url !== undefined) invalid();
    return { actionType };
  }
  return { actionType, url: httpsUrl(action.url) };
}

export function parseGmbPostScheduleInput(value: unknown, now = Date.now()): GmbPostScheduleInput {
  const input = record(value);
  if (input.confirmed !== true) throw new GmbPostScheduleError("consent_required");
  if (typeof input.accountName !== "string" || !ACCOUNT.test(input.accountName) ||
      typeof input.locationName !== "string" || !LOCATION.test(input.locationName) ||
      (input.language !== "en" && input.language !== "hi")) invalid();

  const base: BaseInput = {
    accountName: input.accountName,
    locationName: input.locationName,
    scheduledAt: scheduledTime(input.scheduledAt, now),
    language: input.language,
    summary: text(input.summary, 1500),
    confirmed: true,
  };
  const common = ["accountName", "locationName", "scheduledAt", "language", "summary", "confirmed", "topic"];
  switch (input.topic) {
    case "STANDARD":
      onlyKeys(input, [...common, "callToAction"]);
      return { ...base, topic: "STANDARD", ...(input.callToAction === undefined ? {} : { callToAction: callToAction(input.callToAction) }) };
    case "EVENT":
      onlyKeys(input, [...common, "event", "callToAction"]);
      return { ...base, topic: "EVENT", event: eventDetails(input.event), ...(input.callToAction === undefined ? {} : { callToAction: callToAction(input.callToAction) }) };
    case "OFFER":
      onlyKeys(input, [...common, "event", "offer"]);
      return { ...base, topic: "OFFER", event: eventDetails(input.event), offer: offerDetails(input.offer) };
    default:
      invalid();
  }
}

function googleLocalTime(value: string) {
  return {
    date: { year: Number(value.slice(0, 4)), month: Number(value.slice(5, 7)), day: Number(value.slice(8, 10)) },
    time: { hours: Number(value.slice(11, 13)), minutes: Number(value.slice(14, 16)), seconds: 0, nanos: 0 },
  };
}

function postBody(input: GmbPostScheduleInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    languageCode: input.language,
    topicType: input.topic,
    summary: input.summary,
    scheduledTime: input.scheduledAt,
  };
  if (input.topic !== "STANDARD") {
    const start = googleLocalTime(input.event.startsLocal);
    const end = googleLocalTime(input.event.endsLocal);
    body.event = {
      title: input.event.title,
      schedule: { startDate: start.date, startTime: start.time, endDate: end.date, endTime: end.time },
    };
  }
  if (input.topic === "OFFER") body.offer = input.offer;
  else if (input.callToAction) body.callToAction = input.callToAction;
  return body;
}

async function boundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new Error("GBP post response size is invalid.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let result = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("GBP post response too large.");
      }
      result += decoder.decode(value, { stream: true });
    }
    return JSON.parse(result + decoder.decode()) as unknown;
  } finally {
    reader.releaseLock();
  }
}

export async function scheduleGmbPost(
  accessToken: string,
  value: unknown,
  authorizeBeforeWrite: () => Promise<boolean>,
): Promise<GmbScheduledPost> {
  if (process.env.GMB_ENABLED !== "true" || process.env.GMB_POST_SCHEDULE_ENABLED !== "true") {
    throw new GmbApiError("disabled");
  }
  if (typeof accessToken !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(accessToken)) invalid();
  const input = parseGmbPostScheduleInput(value);
  const parent = `${input.accountName}/${input.locationName}`;
  const url = `${API}/${parent}/localPosts`;

  return Sentry.withScope(async (scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    if (typeof authorizeBeforeWrite !== "function" || await authorizeBeforeWrite() !== true) {
      throw new GmbPostScheduleError("connection_changed");
    }
    if (process.env.GMB_ENABLED !== "true" || process.env.GMB_POST_SCHEDULE_ENABLED !== "true") {
      throw new GmbApiError("disabled");
    }
    scheduledTime(input.scheduledAt, Date.now());

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(postBody(input)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        cache: "no-store",
        redirect: "error",
      });

      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 400) throw new GmbApiError("invalid_input");
        if (response.status === 401) throw new GmbApiError("unauthorized");
        if (response.status === 403) throw new GmbApiError("forbidden");
        if (response.status === 404) throw new GmbApiError("not_found");
        if (response.status === 429) {
          const retry = response.headers.get("retry-after");
          const seconds = retry && /^\d{1,6}$/.test(retry) ? Number(retry) : 60;
          throw new GmbApiError("rate_limit", Math.max(1, Math.min(seconds, 3600)));
        }
        throw new GmbPostScheduleError("schedule_unconfirmed");
      }
      const raw = await boundedJson(response);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new GmbPostScheduleError("schedule_unconfirmed");
      const result = raw as Record<string, unknown>;
      const prefix = `${parent}/localPosts/`;
      if (typeof result.name !== "string" || !result.name.startsWith(prefix) ||
          !POST_ID.test(result.name.slice(prefix.length)) || result.topicType !== input.topic ||
          typeof result.state !== "string" || !states.has(result.state) ||
          typeof result.scheduledTime !== "string" || Date.parse(result.scheduledTime) !== Date.parse(input.scheduledAt)) {
        throw new GmbPostScheduleError("schedule_unconfirmed");
      }
      return { postId: result.name.slice(prefix.length), scheduledAt: input.scheduledAt, state: result.state as GmbPostState };
    } catch (error) {
      if (error instanceof GmbApiError) throw error;
      Sentry.captureException(new Error("GBP post scheduling outcome unconfirmed."));
      throw new GmbPostScheduleError("schedule_unconfirmed");
    }
  });
}
