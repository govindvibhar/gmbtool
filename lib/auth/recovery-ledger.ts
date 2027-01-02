import "server-only";
import { createClient } from "@supabase/supabase-js";
import * as Sentry from "@sentry/nextjs";

function client() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Recovery ledger configuration missing.");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function apply(operation: "register_password_recovery" | "consume_password_recovery", userId: string, sessionId: string): Promise<boolean> {
  try {
    const { data, error } = await client().rpc(operation, { p_user_id: userId, p_session_id: sessionId });
    if (error) throw new Error("Recovery ledger operation unavailable.");
    return data === true;
  } catch {
    Sentry.captureException(new Error("Password recovery ledger unavailable."));
    return false;
  }
}

export function registerPasswordRecovery(userId: string, sessionId: string) {
  return apply("register_password_recovery", userId, sessionId);
}

export function consumePasswordRecovery(userId: string, sessionId: string) {
  return apply("consume_password_recovery", userId, sessionId);
}
