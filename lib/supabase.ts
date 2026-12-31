"use client";

import { createBrowserClient } from "@supabase/ssr";
import * as Sentry from "@sentry/nextjs";

export function createClient() {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

    if (!url || !key) {
      throw new Error("Missing public Supabase configuration");
    }

    return createBrowserClient(url, key);
  } catch (error) {
    Sentry.captureException(error);
    throw error;
  }
}
