"use server";

import * as Sentry from "@sentry/nextjs";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { consumePasswordRecovery } from "@/lib/auth/recovery-ledger";
import { getRecoverySession } from "@/lib/auth/recovery-session";
import { RECOVERY_COOKIE, recoveryCookieOptions, recoveryOrigin, recoverySecret } from "@/lib/auth/recovery-ticket";

export async function requestPasswordReset(formData: FormData) {
  const email = formData.get("email");
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) redirect("/forgot-password?error=invalid");
  const origin = recoveryOrigin(process.env.NEXT_PUBLIC_SITE_URL);
  if (!origin || !process.env.SUPABASE_SERVICE_ROLE_KEY || !recoverySecret(process.env.AUTH_RECOVERY_SECRET)) redirect("/forgot-password?error=unavailable");

  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: new URL("/auth/recovery", origin).href });
    if (error) Sentry.captureException(new Error("Password recovery email request unavailable."));
  } catch {
    Sentry.captureException(new Error("Password recovery email request failed."));
  }
  redirect("/forgot-password?message=sent");
}

export async function completePasswordReset(formData: FormData) {
  const password = formData.get("password");
  const confirmation = formData.get("confirmation");
  if (typeof password !== "string" || typeof confirmation !== "string" || password.length < 8 || password.length > 128 || password !== confirmation) {
    redirect("/reset-password?error=invalid");
  }

  let destination = "/forgot-password?error=expired";
  try {
    const recovery = await getRecoverySession();
    if (recovery && await consumePasswordRecovery(recovery.userId, recovery.sessionId)) {
      recovery.store.set(RECOVERY_COOKIE, "", { ...recoveryCookieOptions(recovery.origin), maxAge: 0 });
      destination = "/forgot-password?error=expired";
      const { error } = await recovery.supabase.auth.updateUser({ password });
      if (error) destination = "/forgot-password?error=update";
      else {
        destination = "/login?message=password-updated";
        const { error: signOutError } = await recovery.supabase.auth.signOut({ scope: "global" });
        if (signOutError) {
          Sentry.captureException(new Error("Password changed but global sign-out did not complete."));
          await recovery.supabase.auth.signOut({ scope: "local" });
        }
      }
    }
  } catch {
    Sentry.captureException(new Error("Password recovery update operation failed."));
    if (destination !== "/login?message=password-updated") destination = "/forgot-password?error=update";
  }
  redirect(destination);
}
