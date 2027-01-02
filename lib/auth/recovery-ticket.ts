import { createHmac, timingSafeEqual } from "node:crypto";

export const RECOVERY_COOKIE = "rankpulse-recovery";
export const RECOVERY_TTL_SECONDS = 15 * 60;

export function recoverySecret(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value ? decoded : null;
}

export function recoveryOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function validIdentity(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function sign(payload: string, secret: Buffer) {
  return createHmac("sha256", secret).update("rankpulse-password-recovery-v1:").update(payload).digest();
}

export function createRecoveryTicket(secret: Buffer, userId: string, sessionId: string, now = Date.now()): string {
  if (!validIdentity(userId) || !validIdentity(sessionId) || secret.length !== 32) throw new Error("Recovery identity invalid.");
  const payload = Buffer.from(JSON.stringify({ userId, sessionId, expiresAt: now + RECOVERY_TTL_SECONDS * 1000 })).toString("base64url");
  return payload + "." + sign(payload, secret).toString("base64url");
}

export function verifyRecoveryTicket(ticket: string | undefined, secret: Buffer, userId: string, sessionId: string, now = Date.now()): boolean {
  if (!ticket || ticket.length > 512 || secret.length !== 32 || !validIdentity(userId) || !validIdentity(sessionId)) return false;
  const parts = ticket.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return false;
  const signature = Buffer.from(parts[1], "base64url");
  if (signature.length !== 32 || signature.toString("base64url") !== parts[1] || !timingSafeEqual(signature, sign(parts[0], secret))) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    return payload.userId === userId && payload.sessionId === sessionId &&
      typeof payload.expiresAt === "number" && Number.isSafeInteger(payload.expiresAt) &&
      payload.expiresAt > now && payload.expiresAt <= now + RECOVERY_TTL_SECONDS * 1000;
  } catch {
    return false;
  }
}

export function recoveryCookieOptions(origin: string) {
  return { httpOnly: true, sameSite: "lax" as const, secure: origin.startsWith("https:"), path: "/reset-password", maxAge: RECOVERY_TTL_SECONDS };
}
