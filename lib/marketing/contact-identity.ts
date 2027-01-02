import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

export const MARKETING_CHANNELS = ["email", "whatsapp", "rcs", "sms"] as const;
export type MarketingChannel = typeof MARKETING_CHANNELS[number];
export type ContactFingerprints = Partial<Record<MarketingChannel, string>>;

type AccountContact = {
  email?: string | null;
  email_confirmed_at?: string | null;
  phone?: string | null;
  phone_confirmed_at?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[a-f0-9]{64}$/;

function signingKey(value: string | undefined): Buffer | null {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, "base64url");
  return key.length === 32 && key.toString("base64url") === value ? key : null;
}

function confirmed(value: string | null | undefined, now: number): boolean {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= now;
}

export function verifiedContactFingerprints(
  contact: AccountContact,
  workspaceId: string,
  secret = process.env.LEAD_CONTACT_FINGERPRINT_KEY,
  now = Date.now(),
): ContactFingerprints {
  const key = signingKey(secret);
  if (!key || !UUID.test(workspaceId) || !Number.isSafeInteger(now) || now <= 0) return {};
  const values: ContactFingerprints = {};
  const fingerprint = (channel: MarketingChannel, destination: string, confirmedAt: string) =>
    createHmac("sha256", key).update(JSON.stringify(["rankpulse-contact-v1", workspaceId, channel, destination, Date.parse(confirmedAt)])).digest("hex");

  const email = contact.email;
  if (typeof email === "string" && email.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(email) &&
      typeof contact.email_confirmed_at === "string" && confirmed(contact.email_confirmed_at, now)) {
    values.email = fingerprint("email", email, contact.email_confirmed_at);
  }

  const phone = contact.phone;
  if (typeof phone === "string" && /^\+?[1-9][0-9]{7,14}$/.test(phone) &&
      typeof contact.phone_confirmed_at === "string" && confirmed(contact.phone_confirmed_at, now)) {
    const destination = phone.startsWith("+") ? phone : "+" + phone;
    for (const channel of ["whatsapp", "rcs", "sms"] as const) values[channel] = fingerprint(channel, destination, contact.phone_confirmed_at);
  }

  return values;
}

export function matchesContactFingerprint(current: string | undefined, stored: string | null | undefined): boolean {
  return typeof current === "string" && typeof stored === "string" && HEX.test(current) && HEX.test(stored) &&
    timingSafeEqual(Buffer.from(current, "hex"), Buffer.from(stored, "hex"));
}
