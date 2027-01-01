import "server-only";
import * as Sentry from "@sentry/nextjs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const GMB_SCOPE = "https://www.googleapis.com/auth/business.manage";
export const GMB_CALLBACK_PATH = "/api/gmb/oauth/callback";

const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_SECRET_BYTES = 4096;
const TIMEOUT_MS = 12000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATE = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
const VERIFIER = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

type ErrorCode =
  | "disabled"
  | "not_configured"
  | "invalid_input"
  | "invalid_ciphertext"
  | "invalid_grant"
  | "missing_scope"
  | "missing_refresh_token"
  | "rate_limit"
  | "timeout"
  | "provider_error"
  | "invalid_response";

export class GmbOAuthError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(`GBP OAuth: ${code}`);
    this.name = "GmbOAuthError";
  }
}

export interface GmbOAuthAttempt {
  authorizationUrl: string;
  stateHash: string;
  codeVerifierCiphertext: string;
  createdAt: string;
  expiresAt: string;
}

export interface GmbTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: typeof GMB_SCOPE;
}

function fail(code: ErrorCode): never {
  throw new GmbOAuthError(code);
}

function report(operation: string, error: unknown): never {
  const safe = error instanceof GmbOAuthError ? error : new GmbOAuthError("provider_error");
  if (["provider_error", "invalid_response", "invalid_ciphertext", "not_configured"].includes(safe.code)) {
    Sentry.captureException(new Error(`GBP OAuth ${operation}: ${safe.code}`));
  }
  throw safe;
}

function decodeBase64Url(value: string): Buffer {
  if (!BASE64URL.test(value)) fail("invalid_ciphertext");
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) fail("invalid_ciphertext");
  return decoded;
}

function encryptionKey(): Buffer {
  const encoded = process.env.GMB_TOKEN_ENCRYPTION_KEY;
  if (!encoded || !STATE.test(encoded)) fail("not_configured");
  const key = Buffer.from(encoded, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== encoded) fail("not_configured");
  return key;
}

function config(requireEnabled = true) {
  if (requireEnabled && process.env.GMB_ENABLED !== "true") fail("disabled");
  const clientId = process.env.GMB_CLIENT_ID;
  const clientSecret = process.env.GMB_CLIENT_SECRET;
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!clientId || !clientSecret || !site || !validSecret(clientId) || !validSecret(clientSecret)) {
    fail("not_configured");
  }
  let origin: URL;
  try {
    origin = new URL(site);
  } catch {
    fail("not_configured");
  }
  const local = process.env.NODE_ENV !== "production" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(local && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    fail("not_configured");
  }
  return { clientId, clientSecret, redirectUri: new URL(GMB_CALLBACK_PATH, origin.origin).href };
}

function validSecret(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_SECRET_BYTES && /^[\x21-\x7e]+$/.test(value);
}

function aad(workspaceId: string, purpose: "refresh" | "verifier", stateHash?: string): Buffer {
  if (!UUID.test(workspaceId) || (purpose === "verifier" && (!stateHash || !HASH.test(stateHash)))) {
    fail("invalid_input");
  }
  return Buffer.from(`rankpulse:gmb:v1:${workspaceId.toLowerCase()}:${purpose}:${stateHash ?? ""}`, "utf8");
}

function seal(value: string, context: Buffer): string {
  if (!validSecret(value)) fail("invalid_input");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv, { authTagLength: 16 });
  cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), ciphertext.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

function unseal(value: string, context: Buffer): string {
  if (typeof value !== "string" || value.length > 8192) fail("invalid_ciphertext");
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || parts[1].length !== 16 || parts[3].length !== 22) {
    fail("invalid_ciphertext");
  }
  const iv = decodeBase64Url(parts[1]);
  const ciphertext = decodeBase64Url(parts[2]);
  const tag = decodeBase64Url(parts[3]);
  if (ciphertext.length > MAX_SECRET_BYTES || iv.length !== 12 || tag.length !== 16) fail("invalid_ciphertext");
  const key = encryptionKey();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAAD(context);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    if (!validSecret(plaintext)) fail("invalid_ciphertext");
    return plaintext;
  } catch {
    fail("invalid_ciphertext");
  }
}

export function hashGmbOAuthState(state: string): string {
  if (!STATE.test(state) || Buffer.from(state, "base64url").toString("base64url") !== state) fail("invalid_input");
  return createHash("sha256").update(state, "ascii").digest("hex");
}

export function encryptGmbRefreshToken(workspaceId: string, token: string): string {
  try {
    return seal(token, aad(workspaceId, "refresh"));
  } catch (error) {
    return report("encrypt", error);
  }
}

export function decryptGmbRefreshToken(workspaceId: string, ciphertext: string): string {
  try {
    return unseal(ciphertext, aad(workspaceId, "refresh"));
  } catch (error) {
    return report("decrypt", error);
  }
}

export function createGmbOAuthAttempt(workspaceId: string): GmbOAuthAttempt {
  try {
    const { clientId, redirectUri } = config();
    const state = randomBytes(32).toString("base64url");
    const stateHash = hashGmbOAuthState(state);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    const now = Date.now();
    const url = new URL(AUTHORIZATION_URL);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: GMB_SCOPE,
      access_type: "offline",
      prompt: "consent select_account",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    return {
      authorizationUrl: url.href,
      stateHash,
      codeVerifierCiphertext: seal(verifier, aad(workspaceId, "verifier", stateHash)),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + STATE_TTL_MS).toISOString(),
    };
  } catch (error) {
    return report("create_attempt", error);
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    fail("invalid_response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        fail("invalid_response");
      }
      text += decoder.decode(value, { stream: true });
    }
    const result: unknown = JSON.parse(text + decoder.decode());
    if (!result || typeof result !== "object" || Array.isArray(result)) fail("invalid_response");
    return result as Record<string, unknown>;
  } catch (error) {
    if (error instanceof GmbOAuthError) throw error;
    fail("invalid_response");
  } finally {
    reader.releaseLock();
  }
}

async function requestTokens(params: URLSearchParams, exchange: boolean): Promise<GmbTokens> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: params,
      signal: timeout,
      cache: "no-store",
      redirect: "error",
    });
    if (response.status === 429) {
      await response.body?.cancel();
      fail("rate_limit");
    }
    if (!response.ok) {
      if (response.status === 400) {
        const error = await readJson(response);
        if (error.error === "invalid_grant") fail("invalid_grant");
      } else {
        await response.body?.cancel();
      }
      fail("provider_error");
    }
    const result = await readJson(response);
    if (!validSecret(result.access_token) || typeof result.token_type !== "string" ||
        result.token_type.toLowerCase() !== "bearer" || typeof result.expires_in !== "number" ||
        !Number.isInteger(result.expires_in) || result.expires_in <= 0 || result.expires_in > 86400) {
      fail("invalid_response");
    }
    if ((exchange || result.scope !== undefined) && result.scope !== GMB_SCOPE) fail("missing_scope");
    const refresh = result.refresh_token;
    if (refresh !== undefined && !validSecret(refresh)) fail("invalid_response");
    if (exchange && refresh === undefined) fail("missing_refresh_token");
    return {
      accessToken: result.access_token,
      refreshToken: typeof refresh === "string" ? refresh : null,
      expiresIn: result.expires_in,
      scope: GMB_SCOPE,
    };
  } catch (error) {
    if (timeout.aborted) fail("timeout");
    throw error;
  }
}

export async function exchangeGmbAuthorizationCode(
  workspaceId: string,
  stateHash: string,
  codeVerifierCiphertext: string,
  code: string,
): Promise<GmbTokens> {
  try {
    const { clientId, clientSecret, redirectUri } = config();
    if (!validSecret(code)) fail("invalid_input");
    const verifier = unseal(codeVerifierCiphertext, aad(workspaceId, "verifier", stateHash));
    if (!VERIFIER.test(verifier)) fail("invalid_ciphertext");
    return await requestTokens(new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
    }), true);
  } catch (error) {
    return report("exchange", error);
  }
}

export async function refreshGmbAccessToken(workspaceId: string, ciphertext: string): Promise<GmbTokens> {
  try {
    const { clientId, clientSecret } = config();
    const refreshToken = decryptGmbRefreshToken(workspaceId, ciphertext);
    return await requestTokens(new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }), false);
  } catch (error) {
    return report("refresh", error);
  }
}

export async function revokeGmbRefreshToken(workspaceId: string, ciphertext: string): Promise<void> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const token = decryptGmbRefreshToken(workspaceId, ciphertext);
    const response = await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
      signal: timeout,
      cache: "no-store",
      redirect: "error",
    });
    if (!response.ok) {
      if (response.status === 400) {
        const error = await readJson(response);
        if (error.error === "invalid_token") return;
      } else {
        await response.body?.cancel();
      }
      fail(response.status === 429 ? "rate_limit" : "provider_error");
    }
    await response.body?.cancel();
  } catch (error) {
    return report("revoke", timeout.aborted ? new GmbOAuthError("timeout") : error);
  }
}
