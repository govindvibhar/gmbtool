import type { Metadata } from "next";
import Link from "next/link";
import { Activity } from "lucide-react";
import { requestPasswordReset } from "@/app/auth/recovery-actions";

export const metadata: Metadata = { title: "Forgot password | RankPulse", robots: { index: false, follow: false } };

export default async function ForgotPasswordPage({ searchParams }: { searchParams: Promise<{ error?: string; message?: string }> }) {
  const { error, message } = await searchParams;
  return (
    <main className="grid min-h-screen place-items-center px-5 py-10">
      <section className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-sm sm:p-9">
        <Link href="/" className="mb-8 inline-flex items-center gap-2 text-xl font-semibold text-primary"><Activity className="size-6" aria-hidden="true" /> RankPulse</Link>
        <h1 className="text-3xl font-semibold tracking-tight">Reset your password</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">Enter your email address. If there is a matching account, we will send a password reset link.</p>
        {message === "sent" && <p role="status" className="mt-5 rounded-lg border bg-muted p-3 text-sm">If your account exists, check your inbox for the reset link. Links expire; you can request a new one if needed.</p>}
        {error === "expired" && <p role="alert" className="mt-5 rounded-lg border border-destructive/30 p-3 text-sm text-destructive">The reset link is expired or invalid. Request a new one.</p>}
        {error === "invalid" && <p role="alert" className="mt-5 text-sm text-destructive">Enter a valid email address.</p>}
        {error === "update" && <p role="alert" className="mt-5 text-sm text-destructive">Password could not be updated. Request a fresh link and choose a secure password.</p>}
        {error === "unavailable" && <p role="alert" className="mt-5 text-sm text-destructive">Password recovery is temporarily unavailable.</p>}
        <form action={requestPasswordReset} className="mt-6 space-y-4">
          <label htmlFor="recovery-email" className="block text-sm font-medium">Email address</label>
          <input id="recovery-email" name="email" type="email" autoComplete="email" required maxLength={254} className="h-11 w-full rounded-lg border bg-background px-3 outline-none focus:ring-2 focus:ring-primary" />
          <button type="submit" className="min-h-11 w-full rounded-lg bg-primary px-4 font-semibold text-primary-foreground hover:opacity-90">Send reset link</button>
        </form>
        <Link href="/login" className="mt-6 block text-center text-sm font-medium text-primary hover:underline">Back to sign in</Link>
      </section>
    </main>
  );
}
