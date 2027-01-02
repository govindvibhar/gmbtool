import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as Sentry from "@sentry/nextjs";
import { isPaidApiEntitled, type PaidSubscription } from "./entitlement-policy";

export async function hasPaidApiAccess(client: SupabaseClient, userId: string): Promise<boolean> {
  try {
    const { data: workspace, error: workspaceError } = await client.from("workspaces")
      .select("id").eq("owner_id", userId).maybeSingle<{ id: string }>();
    if (workspaceError || !workspace) return false;
    const { data: subscription, error } = await client.from("subscriptions")
      .select("stripe_id, stripe_livemode, plan, status, current_period_end, stripe_event_created")
      .eq("workspace_id", workspace.id).maybeSingle<PaidSubscription>();
    return !error && isPaidApiEntitled(subscription);
  } catch {
    Sentry.captureException(new Error("Paid API entitlement lookup failed."));
    return false;
  }
}
