"use client";

import { isAiProvider, isAiProviderModel } from "@/lib/ai/models";

import * as Sentry from "@sentry/nextjs";
import { Check, Copy, LoaderCircle, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

interface IssueFixActionsProps {
  auditId: string;
  source: "SEO" | "AEO" | "GEO" | "AI";
  type: string;
  url: string;
  recommendation: string;
  enabled: boolean;
}

type FixDraft = {
  source: "gemini" | "groq" | "template";
  instructions: string;
  draft: string;
  verification: string;
};

function parseDraft(value: unknown): FixDraft | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  if (result.status !== "completed" || result.requiresReview !== true ||
      (result.source !== "template" && !(isAiProvider(result.source) && isAiProviderModel(result.source, result.model)))) return null;
  const valid = (item: unknown, max: number): item is string =>
    typeof item === "string" && Boolean(item.trim()) && item.length <= max && !/[<>]/.test(item);
  if (!valid(result.instructions, 800) || !valid(result.draft, 1500) || !valid(result.verification, 500)) return null;
  return { source: result.source, instructions: result.instructions, draft: result.draft, verification: result.verification };
}

const buttonClass = "inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50";

export function IssueFixActions({ auditId, source, type, url, recommendation, enabled }: IssueFixActionsProps) {
  const router = useRouter();
  const draftId = useId();
  const errorId = useId();
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState<FixDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<{ kind: "recommendation" | "draft"; success: boolean } | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const recommendationRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  async function generate() {
    if (!enabled || requestRef.current || draft) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setPending(true);
    setError(null);
    setCopyStatus(null);
    const timeout = window.setTimeout(() => controller.abort(), 25000);

    try {
      const response = await fetch(`/api/reports/${encodeURIComponent(auditId)}/fix`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, type, url }),
        signal: controller.signal,
        cache: "no-store",
      });

      if (response.status === 401) {
        router.push("/login");
        return;
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = null;
      }

      if (!response.ok) {
        const message = body && typeof body === "object" && "error" in body &&
          typeof body.error === "string" && body.error.length <= 300
          ? body.error : "AI fix generation is unavailable. Use the recommended fix.";
        setError(message);
        return;
      }

      const result = parseDraft(body);
      if (!result) throw new Error("Invalid fix response.");
      setDraft(result);
    } catch {
      if (controller.signal.aborted) {
        setError("The request was interrupted or timed out. Please try again.");
      } else {
        Sentry.captureException(new Error("AI fix request failed."));
        setError("Unable to generate a fix. You can still copy the original recommendation.");
      }
    } finally {
      window.clearTimeout(timeout);
      if (requestRef.current === controller) {
        requestRef.current = null;
        setPending(false);
      }
    }
  }

  async function copy(kind: "recommendation" | "draft") {
    const text = kind === "draft" ? draft?.draft : recommendation;
    if (!text) return;
    setCopyStatus(null);

    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus({ kind, success: true });
    } catch {
      setCopyStatus({ kind, success: false });
      if (kind === "draft") {
        draftRef.current?.focus();
        draftRef.current?.select();
      }
    }
  }

  useEffect(() => {
    if (copyStatus?.kind === "recommendation" && !copyStatus.success) {
      recommendationRef.current?.focus();
      recommendationRef.current?.select();
    }
  }, [copyStatus]);

  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => copy("recommendation")} className={`${buttonClass} bg-card text-primary hover:bg-muted`}>
          {copyStatus?.kind === "recommendation" && copyStatus.success ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
          Copy recommendation
        </button>
        {enabled && !draft && (
          <button type="button" onClick={generate} disabled={pending} aria-busy={pending} aria-describedby={error ? errorId : undefined} className={`${buttonClass} border-primary bg-primary text-primary-foreground hover:opacity-90`}>
            {pending ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Sparkles className="size-4" aria-hidden="true" />}
            {pending ? "Generating…" : "Generate fix draft"}
          </button>
        )}
      </div>
      {error && <p id={errorId} role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {draft && (
        <section className="space-y-3 rounded-lg border bg-background p-3 sm:p-4" aria-label="Fix draft">
          <h4 className="flex items-center gap-2 text-sm font-semibold"><Sparkles className="size-4 text-primary" aria-hidden="true" /> {draft.source === "template" ? "Standard fix template" : `AI fix draft · ${draft.source}`}</h4>
          <p className="whitespace-pre-wrap break-words text-sm">{draft.instructions}</p>
          <div>
            <label htmlFor={draftId} className="text-xs font-semibold text-muted-foreground">Copy-ready template</label>
            <textarea ref={draftRef} id={draftId} value={draft.draft} readOnly rows={4} spellCheck={false} className="mt-1 w-full resize-y rounded-lg border bg-card p-3 font-mono text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
            <button type="button" onClick={() => copy("draft")} className={`${buttonClass} mt-2 bg-card text-primary hover:bg-muted`}>
              {copyStatus?.kind === "draft" && copyStatus.success ? <Check className="size-4" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
              Copy draft
            </button>
          </div>
          <p className="whitespace-pre-wrap break-words text-sm"><strong className="font-semibold">Verify: </strong>{draft.verification}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">Replace bracketed placeholders and review before publishing. No changes have been made to your website.</p>
        </section>
      )}
      {copyStatus && (
        <div role="status" className="text-xs text-muted-foreground">
          {copyStatus.success ? "Copied to clipboard." : "Clipboard access is unavailable. Select and copy the text manually."}
        </div>
      )}
      {copyStatus?.kind === "recommendation" && !copyStatus.success && (
        <textarea ref={recommendationRef} value={recommendation} aria-label="Recommendation to copy manually" readOnly rows={3} className="w-full resize-y rounded-lg border bg-card p-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      )}
    </div>
  );
}
