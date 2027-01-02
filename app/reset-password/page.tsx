import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Activity } from "lucide-react";
import { completePasswordReset } from "@/app/auth/recovery-actions";
import { getRecoverySession } from "@/lib/auth/recovery-session";

export const metadata: Metadata = { title: "New password | RankPulse", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  let verified = false;
  try { verified = Boolean(await getRecoverySession()); } catch { verified = false; }
  if (!verified) redirect("/forgot-password?error=expired");
  const { error } = await searchParams;
  return (
    <main className="grid min-h-screen place-items-center px-5 py-10">
      <section className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-sm sm:p-9">
        <Link href="/" className="mb-8 inline-flex items-center gap-2 text-xl font-semibold text-primary"><Activity className="size-6" aria-hidden="true" /> RankPulse</Link>
        <h1 className="text-3xl font-semibold tracking-tight">Choose a new password</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">Use a password of at least eight characters. Confirm it below.</p>
        {error === "invalid" && <p role="alert" className="mt-5 text-sm text-destructive">Passwords must match and contain 8–128 characters.</p>}
        {error === "update" && <p role="alert" className="mt-5 text-sm text-destructive">Password could not be updated. Choose a different secure password or request a new link.</p>}
        <form action={completePasswordReset} className="mt-6 space-y-4">
          <label htmlFor="new-password" className="block text-sm font-medium">New password</label>
          <input id="new-password" name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={128} className="h-11 w-full rounded-lg border bg-background px-3 outline-none focus:ring-2 focus:ring-primary" />
          <label htmlFor="confirm-password" className="block text-sm font-medium">Confirm new password</label>
          <input id="confirm-password" name="confirmation" type="password" autoComplete="new-password" required minLength={8} maxLength={128} className="h-11 w-full rounded-lg border bg-background px-3 outline-none focus:ring-2 focus:ring-primary" />
          <button type="submit" className="min-h-11 w-full rounded-lg bg-primary px-4 font-semibold text-primary-foreground hover:opacity-90">Update password</button>
        </form>
        <Link href="/forgot-password" className="mt-6 block text-center text-sm font-medium text-primary hover:underline">Request another reset link</Link>
      </section>
    </main>
  );
}
