import "server-only";
import { cookies } from "next/headers";
import { createClient } from "../supabase/server";
import { RECOVERY_COOKIE, recoveryOrigin, recoverySecret, verifyRecoveryTicket } from "./recovery-ticket";

export async function getRecoverySession() {
  const secret = recoverySecret(process.env.AUTH_RECOVERY_SECRET);
  const origin = recoveryOrigin(process.env.NEXT_PUBLIC_SITE_URL);
  if (!secret || !origin) return null;
  const store = await cookies();
  const ticket = store.get(RECOVERY_COOKIE)?.value;
  if (!ticket) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  if (error || !data || !verifyRecoveryTicket(ticket, secret, data.claims.sub, data.claims.session_id)) return null;
  return { supabase, origin, store, userId: data.claims.sub, sessionId: data.claims.session_id };
}
