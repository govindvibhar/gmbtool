import "server-only";
import * as Sentry from "@sentry/nextjs";
import { billingPlans, isBillingPlan, type BillingPlan } from "./plans";

type StripeObject = Record<string, unknown>;

type CheckoutInput = {
  workspaceId: string;
  plan: BillingPlan;
  idempotencyKey: string;
  customerId?: string;
};

function isObject(value: unknown): value is StripeObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function siteOrigin(): string {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  if (!site) throw new Error("Missing site URL");
  const url = new URL(site);
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost"))) {
    throw new Error("Invalid site URL");
  }
  return url.origin;
}

async function stripeRequest(path: string, form?: URLSearchParams, idempotencyKey?: string): Promise<StripeObject> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Stripe is not configured");

  const headers = new Headers({ Authorization: `Bearer ${key}` });
  if (form) headers.set("Content-Type", "application/x-www-form-urlencoded");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);

  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: form ? "POST" : "GET",
    headers,
    body: form,
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Stripe API request failed (HTTP ${response.status})`);

  const data: unknown = await response.json();
  if (!isObject(data)) throw new Error("Invalid Stripe response");
  return data;
}

async function verifiedPriceId(plan: BillingPlan): Promise<string> {
  const priceId = plan === "starter" ? process.env.STRIPE_PRICE_STARTER : process.env.STRIPE_PRICE_PRO;
  if (!priceId || !/^price_[A-Za-z0-9]+$/.test(priceId)) throw new Error("Stripe price is not configured");

  const price = await stripeRequest(`prices/${priceId}`);
  const recurring = price.recurring;
  if (price.id !== priceId || price.active !== true || price.currency !== "inr" || price.unit_amount !== billingPlans[plan].monthlyPriceInPaise || !isObject(recurring) || recurring.interval !== "month" || recurring.interval_count !== 1 || recurring.usage_type !== "licensed") {
    throw new Error("Configured Stripe price does not match the subscription plan");
  }
  return priceId;
}

export async function createCheckoutSession(input: CheckoutInput): Promise<{ id: string; url: string }> {
  try {
    if (!isBillingPlan(input.plan) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.workspaceId) || !/^[A-Za-z0-9:_-]{1,255}$/.test(input.idempotencyKey)) {
      throw new Error("Invalid checkout input");
    }
    if (input.customerId && !/^cus_[A-Za-z0-9]+$/.test(input.customerId)) throw new Error("Invalid Stripe customer");

    const origin = siteOrigin();
    const priceId = await verifiedPriceId(input.plan);
    const form = new URLSearchParams({
      mode: "subscription",
      success_url: `${origin}/dashboard?checkout=success`,
      cancel_url: `${origin}/pricing`,
      client_reference_id: input.workspaceId,
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      "metadata[workspace_id]": input.workspaceId,
      "metadata[plan]": input.plan,
      "metadata[reservation_key]": input.idempotencyKey,
      "subscription_data[metadata][workspace_id]": input.workspaceId,
      "subscription_data[metadata][plan]": input.plan,
      "subscription_data[metadata][reservation_key]": input.idempotencyKey,
    });
    if (input.customerId) form.set("customer", input.customerId);

    const session = await stripeRequest("checkout/sessions", form, input.idempotencyKey);
    if (typeof session.id !== "string" || typeof session.url !== "string") throw new Error("Stripe checkout session is incomplete");
    const checkoutUrl = new URL(session.url);
    if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.stripe.com" || checkoutUrl.username || checkoutUrl.password || checkoutUrl.port) throw new Error("Invalid Stripe checkout URL");
    return { id: session.id, url: checkoutUrl.toString() };
  } catch (error) {
    Sentry.captureException(error);
    throw new Error("Unable to create checkout session");
  }
}

export async function retrieveStripeSubscription(subscriptionId: string): Promise<StripeObject> {
  try {
    if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) throw new Error("Invalid Stripe subscription ID");
    const subscription = await stripeRequest(`subscriptions/${subscriptionId}`);
    if (subscription.id !== subscriptionId) throw new Error("Mismatched Stripe subscription");
    return subscription;
  } catch (error) {
    Sentry.captureException(error);
    throw new Error("Unable to retrieve Stripe subscription");
  }
}
