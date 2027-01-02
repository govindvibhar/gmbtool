import assert from "node:assert/strict";
import test from "node:test";
import { billingPlans, formatMonthlyPrice, isBillingPlan } from "../lib/billing/plans";

test("validates subscription plan IDs and Indian rupee amounts", () => {
  assert.equal(isBillingPlan("starter"), true);
  assert.equal(isBillingPlan("pro"), true);
  for (const invalid of ["free", "enterprise", "__proto__", null, 999, {}, ["starter"]]) {
    assert.equal(isBillingPlan(invalid), false);
  }
  assert.equal(billingPlans.starter.monthlyPriceInPaise, 99900);
  assert.equal(billingPlans.pro.monthlyPriceInPaise, 299900);
  assert.equal(formatMonthlyPrice("starter"), "₹999");
  assert.equal(formatMonthlyPrice("pro"), "₹2,999");
});
