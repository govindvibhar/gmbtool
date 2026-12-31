"use server";

import * as Sentry from "@sentry/nextjs";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

function getCredentials(formData: FormData) {
  const email = formData.get("email");
  const password = formData.get("password");
  if (typeof email !== "string" || typeof password !== "string") return null;
  const normalized = email.trim().toLowerCase();
  if (!normalized || !normalized.includes("@") || normalized.length > 254 || password.length < 8 || password.length > 128) return null;
  return { email: normalized, password };
}

function callbackUrl() {
  return new URL("/auth/callback", process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").toString();
}

export async function login(formData: FormData) {
  const credentials = getCredentials(formData);
  if (!credentials) redirect("/login?error=invalid");
  let destination = "/dashboard";
  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.signInWithPassword(credentials);
    if (error) destination = "/login?error=credentials";
  } catch (error) {
    Sentry.captureException(error);
    destination = "/login?error=unavailable";
  }
  redirect(destination);
}

export async function signup(formData: FormData) {
  const credentials = getCredentials(formData);
  if (!credentials) redirect("/signup?error=invalid");
  let destination = "/login?message=check-email";
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signUp({
      ...credentials,
      options: { emailRedirectTo: callbackUrl() },
    });
    if (error) destination = "/signup?error=signup";
    else if (data.session) destination = "/dashboard";
  } catch (error) {
    Sentry.captureException(error);
    destination = "/signup?error=unavailable";
  }
  redirect(destination);
}

export async function loginWithGoogle() {
  let destination = "/login?error=oauth";
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: callbackUrl() },
    });
    if (!error && data.url) destination = data.url;
  } catch (error) {
    Sentry.captureException(error);
  }
  redirect(destination);
}

export async function logout() {
  let destination = "/login";
  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.signOut();
    if (error) destination = "/dashboard?error=logout";
  } catch (error) {
    Sentry.captureException(error);
    destination = "/dashboard?error=logout";
  }
  redirect(destination);
}
