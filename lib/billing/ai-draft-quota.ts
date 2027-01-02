import "server-only";
import * as Sentry from "@sentry/nextjs";
import { createClient } from "@supabase/supabase-js";

type DraftKind = "website_fix" | "profile_fix" | "review_reply" | "post_rewrite";
export type DraftLease = { userId: string; jobId: string };
export class DraftQuotaError extends Error {
  constructor(readonly status: 429 | 503) {
    super(status === 429 ? "Draft rate limit reached. Try again later." : "Draft quota is temporarily unavailable.");
  }
}

function adminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new DraftQuotaError(503);
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function reserveAiDraft(userId: string, kind: DraftKind): Promise<DraftLease> {
  try {
    const { data, error } = await adminClient().rpc("reserve_ai_draft", { p_user_id: userId, p_kind: kind });
    if (error?.message === "AI_DRAFT_LIMIT") throw new DraftQuotaError(429);
    if (error || typeof data !== "string") throw new DraftQuotaError(503);
    return { userId, jobId: data };
  } catch (error) {
    if (error instanceof DraftQuotaError && error.status === 429) throw error;
    Sentry.captureException(new Error("Draft quota reservation unavailable."));
    throw new DraftQuotaError(503);
  }
}

export async function releaseAiDraft(lease: DraftLease): Promise<void> {
  try {
    const { error } = await adminClient().rpc("release_ai_draft", { p_user_id: lease.userId, p_job_id: lease.jobId });
    if (error) throw new Error("Release failed.");
  } catch {
    Sentry.captureException(new Error("Draft quota release unavailable."));
  }
}
