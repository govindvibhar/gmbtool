"use client";

import * as Sentry from "@sentry/nextjs";
import { LoaderCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";
import { billingPlans, type BillingPlan } from "@/lib/billing/plans";

type BillingActionProps =
  | { kind: "checkout"; plan: BillingPlan; enabled: boolean }
  | { kind: "portal"; enabled: boolean };

export function BillingActionButton(props: BillingActionProps) {
  const router = useRouter();
  const errorId = useId();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = props.kind === "checkout" ? `Subscribe to ${billingPlans[props.plan].name}` : "Manage subscription";

  async function openBilling() {
    if (!props.enabled || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    let navigating = false;

    try {
      const checkout = props.kind === "checkout";
      const response = await fetch(checkout ? "/api/checkout" : "/api/billing/portal", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: props.kind === "checkout" ? JSON.stringify({ plan: props.plan }) : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(45000),
      });
      if (response.status === 401) {
        router.push("/login");
        return;
      }
      const result: unknown = await response.json();
      if (!response.ok) {
        if (typeof result === "object" && result !== null && "error" in result && typeof result.error === "string" && result.error.length <= 180) {
          setError(result.error);
        } else {
          setError("Billing is temporarily unavailable. Please try again.");
        }
        return;
      }
      if (typeof result !== "object" || result === null || !("url" in result) || typeof result.url !== "string") throw new Error("Invalid billing response");
      const url = new URL(result.url);
      const expectedHost = checkout ? "checkout.stripe.com" : "billing.stripe.com";
      if (url.protocol !== "https:" || url.hostname !== expectedHost || url.username || url.password || url.port) throw new Error("Invalid billing destination");
      window.location.assign(url.toString());
      navigating = true;
    } catch (failure) {
      Sentry.captureException(failure);
      setError("Unable to open billing. Please try again later.");
    } finally {
      if (!navigating) {
        inFlight.current = false;
        setPending(false);
      }
    }
  }

  return (
    <div className="w-full space-y-2">
      <button type="button" onClick={openBilling} disabled={!props.enabled || pending} aria-busy={pending} aria-describedby={error ? errorId : undefined} className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
        {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
        {pending ? "Opening Stripe…" : label}
      </button>
      {error && <p id={errorId} role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {!props.enabled && <p className="text-center text-xs text-muted-foreground">Billing is not available yet.</p>}
    </div>
  );
}
