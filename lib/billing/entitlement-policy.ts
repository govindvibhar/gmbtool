import { isBillingPlan } from "./plans";

export type PaidSubscription = {
  stripe_id: string;
  stripe_livemode: boolean;
  plan: string;
  status: string;
  current_period_end: string | null;
  stripe_event_created: number;
};

export function isPaidApiEntitled(subscription: PaidSubscription | null, now = Date.now()): boolean {
  if (!subscription || typeof subscription.current_period_end !== "string") return false;
  return subscription.stripe_livemode === true &&
    subscription.status === "active" && isBillingPlan(subscription.plan) &&
    /^sub_[A-Za-z0-9]+$/.test(subscription.stripe_id) &&
    Number.isSafeInteger(subscription.stripe_event_created) && subscription.stripe_event_created > 0 &&
    Date.parse(subscription.current_period_end) > now;
}
