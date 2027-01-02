import assert from "node:assert/strict";
import { test } from "node:test";
import { isPaidApiEntitled, type PaidSubscription } from "../lib/billing/entitlement-policy";

const now = Date.parse("2027-01-01T00:00:00Z");
const subscription: PaidSubscription = {
  stripe_id: "sub_example123",
  stripe_livemode: true,
  plan: "starter",
  status: "active",
  current_period_end: "2027-02-01T00:00:00Z",
  stripe_event_created: 1798761600,
};

test("paid provider calls require verified, current live paid billing", () => {
  assert.equal(isPaidApiEntitled(subscription, now), true);
  assert.equal(isPaidApiEntitled({ ...subscription, plan: "pro" }, now), true);
  assert.equal(isPaidApiEntitled(null, now), false);
  for (const invalid of [
    { ...subscription, stripe_livemode: false },
    { ...subscription, plan: "free" },
    { ...subscription, status: "trialing" },
    { ...subscription, status: "past_due" },
    { ...subscription, stripe_event_created: 0 },
    { ...subscription, stripe_id: "unknown" },
    { ...subscription, current_period_end: null },
    { ...subscription, current_period_end: "2026-12-31T00:00:00Z" },
    { ...subscription, current_period_end: "invalid" },
  ]) assert.equal(isPaidApiEntitled(invalid, now), false);
});
