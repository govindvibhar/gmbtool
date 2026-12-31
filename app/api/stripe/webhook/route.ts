import { createHmac, timingSafeEqual } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { billingPlans, isBillingPlan } from "@/lib/billing/plans";
import { retrieveStripeSubscription } from "@/lib/billing/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type StripeObject = Record<string, unknown>;
const checkoutEvents = new Set(["checkout.session.completed", "checkout.session.expired", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"]);
const subscriptionEvents = new Set(["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]);
const statuses = new Set(["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isObject(value: unknown): value is StripeObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validSignature(raw: Buffer, header: string, secret: string): boolean {
  const entries = header.split(",").map((part) => part.trim().split("="));
  const timestamps = entries.filter(([key]) => key === "t");
  if (timestamps.length !== 1) return false;
  const timestamp = timestamps[0][1];
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(raw).digest();
  return entries.some(([key, value]) => key === "v1" && typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) && timingSafeEqual(expected, Buffer.from(value, "hex")));
}

async function readBody(request: Request): Promise<Buffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > 1024 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function response(status: number, error?: string) {
  return NextResponse.json(error ? { error } : { received: true }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  try {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret || !stripeKey || !url || !serviceKey || !/^(sk|rk)_(test|live)_/.test(stripeKey)) return response(503, "Webhook unavailable");
    const signature = request.headers.get("stripe-signature");
    if (!signature) return response(400, "Missing signature");
    const raw = await readBody(request);
    if (!raw || !validSignature(raw, signature, secret)) return response(400, "Invalid webhook signature");

    let event: unknown;
    try { event = JSON.parse(raw.toString("utf8")); } catch { return response(400, "Invalid event"); }
    if (!isObject(event) || typeof event.id !== "string" || !/^evt_[A-Za-z0-9]+$/.test(event.id) || typeof event.type !== "string" || typeof event.created !== "number" || !Number.isSafeInteger(event.created) || typeof event.livemode !== "boolean" || !isObject(event.data) || !isObject(event.data.object)) return response(400, "Invalid event");
    if (event.livemode !== /^(sk|rk)_live_/.test(stripeKey)) return response(400, "Stripe mode mismatch");
    const isCheckout = checkoutEvents.has(event.type);
    if (!isCheckout && !subscriptionEvents.has(event.type)) return response(200);

    const object = event.data.object;
    const meta = object.metadata;
    if (!isObject(meta) || (!meta.workspace_id && !meta.reservation_key)) return response(200);
    if (typeof meta.workspace_id !== "string" || !uuid.test(meta.workspace_id) || typeof meta.reservation_key !== "string" || !meta.reservation_key.startsWith("checkout:") || !uuid.test(meta.reservation_key.slice(9))) return response(400, "Invalid RankPulse metadata");
    if (isCheckout && (object.mode !== "subscription" || object.client_reference_id !== meta.workspace_id)) return response(400, "Invalid checkout metadata");
    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const base = { p_event_id: event.id, p_event_created: event.created, p_workspace_id: meta.workspace_id, p_reservation_key: meta.reservation_key, p_livemode: event.livemode };

    if (event.type === "checkout.session.expired") {
      if (!isBillingPlan(meta.plan)) return response(400, "Invalid plan");
      const { error } = await admin.rpc("apply_stripe_billing_event", { ...base, p_kind: "expired", p_subscription_id: null, p_customer_id: null, p_plan: meta.plan, p_status: null, p_period_end: null });
      if (error) throw error;
      return response(200);
    }

    const subscriptionId = isCheckout ? object.subscription : object.id;
    if (typeof subscriptionId !== "string" || !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) throw new Error("Subscription ID is missing");
    const subscription = await retrieveStripeSubscription(subscriptionId);
    if (subscription.livemode !== event.livemode || !isObject(subscription.metadata) || subscription.metadata.workspace_id !== meta.workspace_id || subscription.metadata.reservation_key !== meta.reservation_key || typeof subscription.customer !== "string" || !/^cus_[A-Za-z0-9]+$/.test(subscription.customer) || typeof subscription.status !== "string" || !statuses.has(subscription.status)) throw new Error("Subscription metadata mismatch");
    const items = subscription.items;
    if (!isObject(items) || !Array.isArray(items.data) || items.has_more !== false || items.data.length !== 1 || !isObject(items.data[0])) throw new Error("Unsupported subscription items");
    const item = items.data[0];
    const price = item.price;
    if (!isObject(price) || typeof price.id !== "string") throw new Error("Invalid subscription price");
    const plan = price.id === process.env.STRIPE_PRICE_STARTER ? "starter" : price.id === process.env.STRIPE_PRICE_PRO ? "pro" : null;
    if (!plan || price.currency !== "inr" || price.unit_amount !== billingPlans[plan].monthlyPriceInPaise || item.quantity !== 1) throw new Error("Unsupported subscription price");
    const end = item.current_period_end ?? subscription.current_period_end;
    if (typeof end !== "number" || !Number.isSafeInteger(end) || end <= 0) throw new Error("Missing subscription period");
    const { error } = await admin.rpc("apply_stripe_billing_event", { ...base, p_kind: "subscription", p_subscription_id: subscriptionId, p_customer_id: subscription.customer, p_plan: plan, p_status: subscription.status, p_period_end: new Date(end * 1000).toISOString() });
    if (error) throw error;
    return response(200);
  } catch (error) {
    Sentry.captureException(error);
    return response(500, "Webhook processing failed");
  }
}
