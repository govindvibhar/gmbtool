import { Activity, ArrowRight, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { login, loginWithGoogle, signup } from "@/app/auth/actions";

const errors: Record<string, string> = {
  invalid: "Enter a valid email and a password of 8–128 characters.",
  credentials: "Sign-in failed. Check your email and password.",
  signup: "We could not create your account. Please try again.",
  oauth: "Google sign-in could not be completed. Please try again.",
  unavailable: "Authentication is temporarily unavailable.",
  configuration: "Authentication is not configured yet. Please try again later.",
};

type Props = { mode: "login" | "signup"; error?: string; message?: string };

export function AuthForm({ mode, error, message }: Props) {
  const isLogin = mode === "login";
  const errorText = error && Object.hasOwn(errors, error) ? errors[error] : undefined;
  return (
    <main className="grid min-h-screen place-items-center px-5 py-10">
      <section className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-sm sm:p-9">
        <Link href="/" className="mb-8 inline-flex items-center gap-2 text-xl font-semibold text-primary">
          <Activity className="size-6" aria-hidden="true" /> RankPulse
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">{isLogin ? "Welcome back" : "Create your account"}</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{isLogin ? "Sign in to your RankPulse workspace." : "Start improving your search visibility."}</p>
        {errorText && <p role="alert" className="mt-5 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{errorText}</p>}
        {message === "password-updated" && <p role="status" className="mt-5 rounded-lg border bg-muted p-3 text-sm">Password updated. Sign in with your new password.</p>}
        {message === "check-email" && <p role="status" className="mt-5 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">Check your inbox for your confirmation email before signing in.</p>}
        <form action={loginWithGoogle} className="mt-6">
          <button type="submit" className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border bg-background px-4 font-medium hover:bg-muted">Continue with Google</button>
        </form>
        <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground"><span className="h-px flex-1 bg-border" /> or use your email <span className="h-px flex-1 bg-border" /></div>
        <form action={isLogin ? login : signup} className="space-y-4">
          <div className="space-y-2">
            <label htmlFor="email" className="text-sm font-medium">Email address</label>
            <input id="email" name="email" type="email" autoComplete="email" required maxLength={254} className="h-11 w-full rounded-lg border bg-background px-3 outline-none focus:ring-2 focus:ring-primary" placeholder="you@example.com" />
          </div>
          <div className="space-y-2">
            <label htmlFor="password" className="text-sm font-medium">Password</label>
            <input id="password" name="password" type="password" autoComplete={isLogin ? "current-password" : "new-password"} minLength={8} maxLength={128} required className="h-11 w-full rounded-lg border bg-background px-3 outline-none focus:ring-2 focus:ring-primary" />
          </div>
          {isLogin && <Link href="/forgot-password" className="block text-right text-sm font-medium text-primary hover:underline">Forgot password?</Link>}
          <button type="submit" className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 font-semibold text-primary-foreground hover:opacity-90">{isLogin ? "Sign in" : "Create account"}<ArrowRight className="size-4" aria-hidden="true" /></button>
        </form>
        <p className="mt-5 text-center text-sm text-muted-foreground">{isLogin ? "New to RankPulse?" : "Already registered?"} <Link className="font-medium text-primary hover:underline" href={isLogin ? "/signup" : "/login"}>{isLogin ? "Create account" : "Sign in"}</Link></p>
        <p className="mt-7 flex items-center justify-center gap-2 text-xs text-muted-foreground"><ShieldCheck className="size-4" aria-hidden="true" /> Secure sign-in with Supabase</p>
      </section>
    </main>
  );
}
