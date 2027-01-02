import { registerPasswordRecovery } from "@/lib/auth/recovery-ledger";
import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createRecoveryTicket, RECOVERY_COOKIE, recoveryCookieOptions, recoveryOrigin, recoverySecret } from "@/lib/auth/recovery-ticket";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const origin = recoveryOrigin(process.env.NEXT_PUBLIC_SITE_URL);
  const secret = recoverySecret(process.env.AUTH_RECOVERY_SECRET);
  if (!origin || !secret) return new NextResponse("Password recovery is unavailable.", { status: 503, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

  const invalid = () => NextResponse.redirect(new URL("/forgot-password?error=expired", origin), {
    headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
  const parameters = request.nextUrl.searchParams;
  const codes = parameters.getAll("code");
  const hashes = parameters.getAll("token_hash");
  const code = codes.length === 1 ? codes[0] : null;
  const tokenHash = hashes.length === 1 ? hashes[0] : null;
  if ((code && tokenHash) || codes.length > 1 || hashes.length > 1 ||
      (!code && !tokenHash) || (code && !/^[A-Za-z0-9_-]{16,128}$/.test(code)) ||
      (tokenHash && (!/^[A-Za-z0-9_-]{16,512}$/.test(tokenHash) || parameters.get("type") !== "recovery"))) return invalid();

  try {
    const supabase = await createClient();
    let accessToken: string;
    let userId: string;
    if (tokenHash) {
      const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "recovery" });
      if (error || !data.user || !data.session) return invalid();
      accessToken = data.session.access_token;
      userId = data.user.id;
    } else {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code ?? "");
      if (error || !data.user || !data.session || !("redirectType" in data) || data.redirectType !== "recovery") {
        if (!error && data.session) await supabase.auth.signOut({ scope: "local" });
        return invalid();
      }
      accessToken = data.session.access_token;
      userId = data.user.id;
    }
    const { data, error } = await supabase.auth.getClaims(accessToken);
    if (error || !data || data.claims.sub !== userId) return invalid();
    if (!await registerPasswordRecovery(userId, data.claims.session_id)) {
      await supabase.auth.signOut({ scope: "local" });
      return invalid();
    }

    const response = NextResponse.redirect(new URL("/reset-password", origin), {
      headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
    response.cookies.set(RECOVERY_COOKIE, createRecoveryTicket(secret, userId, data.claims.session_id), recoveryCookieOptions(origin));
    return response;
  } catch {
    Sentry.captureException(new Error("Password recovery link verification failed."));
    return invalid();
  }
}
