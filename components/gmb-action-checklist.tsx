"use client";

import * as Sentry from "@sentry/nextjs";
import { CheckCircle2, ClipboardList, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { GmbActionPlan, GmbActionProgressStatus, GmbActionTask, GmbActionTaskStatus } from "@/lib/gmb/action-plan";
import type { GmbAuditResult, GmbCheckId } from "@/lib/gmb/audit";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const STATUSES: Record<GmbActionTaskStatus, string> = {
  todo: "To do", in_progress: "In progress", awaiting_reaudit: "Awaiting re-audit",
  reopened: "Reopened", audit_passed: "Audit passed", not_applicable: "Not applicable",
};
const PRIORITIES = { urgent: "Urgent", next: "Next", review: "Review", verify: "Verify" } as const;
const BUTTON = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50";

interface Props {
  locationName: string;
  plan: GmbActionPlan;
  disabled?: boolean;
  onReaudit: () => void;
  onBusyChange: (busy: boolean) => void;
  onConnectionChanged: () => void;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid action plan response.");
  return value as Record<string, unknown>;
}

function date(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function closed(task: GmbActionTask): boolean {
  return task.status === "audit_passed" || task.status === "not_applicable";
}

function summarize(tasks: GmbActionTask[]): GmbActionPlan["summary"] {
  const count = (status: GmbActionTaskStatus) => tasks.filter((task) => task.status === status).length;
  const applicable = tasks.length - count("not_applicable");
  const verified = count("audit_passed");
  return {
    totalApplicableTasks: applicable,
    urgentTasks: tasks.filter((task) => task.priority === "urgent" && !closed(task)).length,
    unresolvedTasks: applicable - verified,
    inProgressTasks: count("in_progress"),
    awaitingReauditTasks: count("awaiting_reaudit"),
    reopenedTasks: count("reopened"),
    auditPassedTasks: verified,
    notApplicableTasks: count("not_applicable"),
    verifiedPercent: applicable ? Math.round(verified * 100 / applicable) : null,
  };
}

export function parseGmbActionPlan(value: unknown, audit: GmbAuditResult, auditedAt: string): GmbActionPlan | null {
  if (value === null || value === undefined) return null;
  try {
    const plan = record(value);
    if (typeof plan.profileId !== "string" || !UUID.test(plan.profileId) || plan.auditedAt !== auditedAt ||
        !date(plan.auditedAt) || !Array.isArray(plan.tasks) || plan.tasks.length > 12) throw new Error("Invalid plan.");
    const seen = new Set<GmbCheckId>();
    const tasks: GmbActionTask[] = plan.tasks.map((item) => {
      const row = record(item);
      const check = audit.checks.find((entry) => entry.id === row.checkId);
      if (!check || seen.has(check.id) || row.title !== check.label || row.evidence !== check.evidence ||
          row.severity !== check.severity || row.auditStatus !== check.status ||
          typeof row.priority !== "string" || !Object.hasOwn(PRIORITIES, row.priority) ||
          typeof row.status !== "string" || !Object.hasOwn(STATUSES, row.status) ||
          typeof row.instruction !== "string" || row.instruction.length > 2000 ||
          (row.progressUpdatedAt !== null && !date(row.progressUpdatedAt)) ||
          (row.status === "audit_passed" && check.status !== "pass") ||
          (row.status === "not_applicable" && check.status !== "not_applicable")) throw new Error("Invalid task.");
      seen.add(check.id);
      return {
        checkId: check.id, title: check.label, priority: row.priority as GmbActionTask["priority"],
        severity: check.severity, auditStatus: check.status, evidence: check.evidence,
        instruction: row.instruction, status: row.status as GmbActionTaskStatus,
        progressUpdatedAt: row.progressUpdatedAt,
      };
    });
    if (audit.checks.some((check) => check.status !== "pass" && check.status !== "not_applicable" && !seen.has(check.id))) {
      throw new Error("Incomplete action plan.");
    }
    return { profileId: plan.profileId, auditedAt, tasks, summary: summarize(tasks) };
  } catch {
    Sentry.captureException(new Error("GBP action plan response validation failed."));
    return null;
  }
}

export function GmbActionChecklist({ locationName, plan, disabled = false, onReaudit, onBusyChange, onConnectionChanged }: Props) {
  const headingId = useId();
  const [tasks, setTasks] = useState(plan.tasks);
  const [pending, setPending] = useState<GmbCheckId | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const busyCallback = useRef(onBusyChange);
  useEffect(() => { busyCallback.current = onBusyChange; }, [onBusyChange]);
  useEffect(() => () => {
    if (active.current) {
      active.current.abort();
      active.current = null;
      busyCallback.current(false);
    }
  }, []);
  const busy = disabled || pending !== null;
  const summary = summarize(tasks);

  async function save(task: GmbActionTask, status: GmbActionProgressStatus) {
    if (busy || active.current || closed(task) || !LOCATION.test(locationName)) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(task.checkId);
    setNotice(null);
    setError(null);
    onBusyChange(true);
    const timeout = window.setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch("/api/gmb/action-progress", {
        method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "set", locationName, checkId: task.checkId, status }),
        signal: controller.signal,
      });
      const result = record(await response.json());
      if (active.current !== controller) return;
      if (controller.signal.aborted) throw new Error("Progress save timed out.");
      if (!response.ok) {
        if (response.status === 401 || result.code === "connection_required" || result.code === "connection_changed") {
          onConnectionChanged();
          return;
        }
        setError(response.status === 404 ? "Run the audit again to initialize this location." : "Unable to save progress. Try again or re-run the audit.");
        return;
      }
      const saved = record(result.progress);
      if (result.profileId !== plan.profileId || result.locationName !== locationName ||
          saved.profileId !== plan.profileId || saved.checkId !== task.checkId || saved.status !== status || !date(saved.updatedAt)) {
        throw new Error("Invalid saved progress.");
      }
      const updatedAt = saved.updatedAt;
      const next: GmbActionTaskStatus = status === "marked_done" || task.auditStatus === "pass" || task.auditStatus === "not_applicable"
        ? "awaiting_reaudit" : status;
      setTasks((previous) => previous.map((item) => item.checkId === task.checkId
        ? { ...item, status: next, progressUpdatedAt: updatedAt } : item));
      setNotice(status === "marked_done" ? "Marked done. Re-run the audit to verify the improvement." : "Progress saved.");
    } catch {
      if (active.current === controller) {
        if (!controller.signal.aborted) Sentry.captureException(new Error("GBP action progress save failed."));
        setError(controller.signal.aborted ? "Save timed out. Re-run the audit to confirm the saved status." : "Progress could not be confirmed. Re-run the audit before retrying.");
      }
    } finally {
      window.clearTimeout(timeout);
      if (active.current === controller) {
        active.current = null;
        setPending(null);
        onBusyChange(false);
      }
    }
  }

  return (
    <section aria-labelledby={headingId} aria-busy={pending !== null} className="space-y-4 rounded-xl border bg-background p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 id={headingId} className="flex items-center gap-2 font-semibold"><ClipboardList aria-hidden="true" className="size-5 text-primary" /> Action plan</h4>
          <p className="mt-1 text-xs text-muted-foreground">Track improvements. Only a new audit can verify a fix; marking done does not edit Google.</p>
        </div>
        <button type="button" disabled={busy} className={BUTTON} onClick={onReaudit}><RefreshCw aria-hidden="true" className="size-4" /> Re-run audit</button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[[summary.urgentTasks, "Urgent"], [summary.inProgressTasks, "In progress"], [summary.awaitingReauditTasks, "Awaiting re-audit"], [summary.auditPassedTasks, "Audit passed"]].map(([count, label]) => <div key={label} className="rounded-lg border bg-card p-3"><p className="text-xl font-semibold tabular-nums">{count}</p><p className="text-xs text-muted-foreground">{label}</p></div>)}
      </div>
      {summary.verifiedPercent !== null && <div className="space-y-1.5">
        <div className="flex justify-between gap-2 text-sm"><span>Verified improvements</span><strong>{summary.verifiedPercent}%</strong></div>
        <progress className="h-2 w-full accent-primary" max={100} value={summary.verifiedPercent} aria-label="Verified improvements" />
        <p className="text-xs text-muted-foreground">{summary.auditPassedTasks} of {summary.totalApplicableTasks} applicable checklist items passed the audit.</p>
      </div>}
      {notice && <p role="status" className="rounded-lg bg-accent p-3 text-sm text-accent-foreground">{notice}</p>}
      {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {tasks.length === 0 ? <p className="flex gap-2 rounded-lg bg-accent p-3 text-sm text-accent-foreground"><CheckCircle2 aria-hidden="true" className="size-5 shrink-0" /> No action tasks were identified by the audit.</p> : <ul className="divide-y rounded-xl border px-3 sm:px-4">
        {tasks.map((task) => <li key={task.checkId} className="space-y-3 py-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h5 className="break-words font-medium">{task.title}</h5>
            <div className="flex flex-wrap gap-1.5 text-xs">
              <span className={`rounded-full px-2.5 py-1 font-medium ${task.priority === "urgent" && !closed(task) ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"}`}>{PRIORITIES[task.priority]}</span>
              <span className={`rounded-full px-2.5 py-1 font-medium ${closed(task) ? "bg-accent text-accent-foreground" : "bg-muted text-foreground"}`}>{STATUSES[task.status]}</span>
            </div>
          </div>
          <p className="break-words text-sm text-muted-foreground">{task.evidence}</p>
          <p className="break-words text-sm">{task.instruction}</p>
          {!closed(task) && <div className="flex flex-wrap gap-2" role="group" aria-label={task.title + " status"}>
            <button type="button" className={BUTTON} disabled={busy || task.status === "todo"} onClick={() => void save(task, "todo")}>To do</button>
            <button type="button" className={BUTTON} disabled={busy || task.status === "in_progress"} onClick={() => void save(task, "in_progress")}>In progress</button>
            <button type="button" className={BUTTON} disabled={busy || task.status === "awaiting_reaudit"} onClick={() => void save(task, "marked_done")}>{pending === task.checkId && <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />} Mark done</button>
          </div>}
        </li>)}
      </ul>}
    </section>
  );
}
