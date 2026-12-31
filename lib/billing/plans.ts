export const billingPlans = {
  starter: {
    name: "Starter",
    monthlyPriceInPaise: 99900,
    currency: "INR",
  },
  pro: {
    name: "Pro",
    monthlyPriceInPaise: 299900,
    currency: "INR",
  },
} as const;

export type BillingPlan = keyof typeof billingPlans;

export function isBillingPlan(value: unknown): value is BillingPlan {
  return value === "starter" || value === "pro";
}

export function formatMonthlyPrice(plan: BillingPlan): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: billingPlans[plan].currency,
    maximumFractionDigits: 0,
  }).format(billingPlans[plan].monthlyPriceInPaise / 100);
}
