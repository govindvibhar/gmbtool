import "server-only";
import * as Sentry from "@sentry/nextjs";
import type { GmbAuditCheck, GmbAuditResult, GmbCheckId, GmbSeverity } from "./audit";

export type GmbActionPriority = "urgent" | "next" | "review" | "verify";
export type GmbActionProgressStatus = "todo" | "in_progress" | "marked_done";
export type GmbActionTaskStatus =
  | "todo" | "in_progress" | "awaiting_reaudit" | "reopened" | "audit_passed" | "not_applicable";

export interface GmbActionProgress {
  profileId: string;
  checkId: GmbCheckId;
  status: GmbActionProgressStatus;
  updatedAt: string;
}

export interface GmbActionTask {
  checkId: GmbCheckId;
  title: string;
  priority: GmbActionPriority;
  severity: GmbSeverity | null;
  auditStatus: GmbAuditCheck["status"];
  evidence: string;
  instruction: string;
  status: GmbActionTaskStatus;
  progressUpdatedAt: string | null;
}

export interface GmbActionPlan {
  profileId: string;
  auditedAt: string;
  tasks: GmbActionTask[];
  summary: {
    totalApplicableTasks: number;
    urgentTasks: number;
    unresolvedTasks: number;
    inProgressTasks: number;
    awaitingReauditTasks: number;
    reopenedTasks: number;
    auditPassedTasks: number;
    notApplicableTasks: number;
    verifiedPercent: number | null;
  };
}

export interface GmbActionPlanInput {
  profileId: string;
  auditedAt: string;
  audit: GmbAuditResult;
  progress?: readonly GmbActionProgress[];
}

const checkIds: readonly GmbCheckId[] = [
  "business_name", "primary_category", "phone", "website",
  "address_service_area", "regular_hours", "special_hours", "description",
  "services", "merchant_voice", "operating_status", "listing_health",
];

const priorities: Record<GmbActionPriority, number> = { urgent: 0, next: 1, review: 2, verify: 3 };
const severities: Record<GmbSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const checkStatuses = new Set(["pass", "issue", "review", "unknown", "not_applicable"]);
const progressStatuses = new Set(["todo", "in_progress", "marked_done"]);

function priority(check: GmbAuditCheck): GmbActionPriority {
  if (check.status === "issue") {
    return check.severity === "critical" || check.severity === "high" ? "urgent" : "next";
  }
  return check.status === "review" ? "review" : "verify";
}

function closed(status: GmbActionTaskStatus): boolean {
  return status === "audit_passed" || status === "not_applicable";
}

function taskStatus(
  check: GmbAuditCheck,
  auditedAt: number,
  progress?: GmbActionProgress,
): GmbActionTaskStatus {
  if (!progress) return "todo";

  const updatedAt = Date.parse(progress.updatedAt);
  if (check.status === "pass" || check.status === "not_applicable") {
    if (auditedAt < updatedAt) return "awaiting_reaudit";
    return check.status === "pass" ? "audit_passed" : "not_applicable";
  }

  if (progress.status === "marked_done") {
    return check.status === "issue" && auditedAt > updatedAt ? "reopened" : "awaiting_reaudit";
  }

  return progress.status;
}

function calculate(input: GmbActionPlanInput): GmbActionPlan {
  const auditedAt = Date.parse(input.auditedAt);
  if (typeof input.profileId !== "string" || !input.profileId.trim() || input.profileId.length > 255 ||
      !Number.isFinite(auditedAt) || input.audit.version !== 1 ||
      input.audit.totalChecks !== 12 || !Array.isArray(input.audit.checks) ||
      input.audit.checks.length !== checkIds.length) {
    throw new RangeError("Invalid GBP action plan input.");
  }

  const progress = new Map<GmbCheckId, GmbActionProgress>();
  for (const item of input.progress ?? []) {
    if (!item || item.profileId !== input.profileId || !checkIds.includes(item.checkId) ||
        !progressStatuses.has(item.status) || !Number.isFinite(Date.parse(item.updatedAt)) ||
        progress.has(item.checkId)) {
      throw new RangeError("Invalid GBP action progress.");
    }
    progress.set(item.checkId, item);
  }

  const seen = new Set<GmbCheckId>();
  const weightedTasks: { weight: number; task: GmbActionTask }[] = [];
  for (const check of input.audit.checks) {
    if (!check || !checkIds.includes(check.id) || seen.has(check.id) ||
        !checkStatuses.has(check.status) || !Number.isFinite(check.weight) || check.weight <= 0 ||
        (check.severity !== null && !Object.hasOwn(severities, check.severity)) ||
        (check.status === "issue" && check.severity === null) ||
        typeof check.label !== "string" || !check.label.trim() ||
        typeof check.evidence !== "string" || (check.fix !== null && typeof check.fix !== "string")) {
      throw new RangeError("Invalid GBP audit check.");
    }
    seen.add(check.id);

    const existing = progress.get(check.id);
    if (!existing && (check.status === "pass" || check.status === "not_applicable")) continue;

    const status = taskStatus(check, auditedAt, existing);
    const instruction = closed(status)
      ? status === "audit_passed" ? "The latest audit check passed. Confirm real-world accuracy when needed." : "This check is not applicable to the latest audit."
      : check.fix?.trim() || "Verify the current business information in Google Business Profile before making any changes.";

    weightedTasks.push({
      weight: check.weight,
      task: {
        checkId: check.id,
        title: check.label,
        priority: priority(check),
        severity: check.severity,
        auditStatus: check.status,
        evidence: check.evidence,
        instruction,
        status,
        progressUpdatedAt: existing?.updatedAt ?? null,
      },
    });
  }

  const tasks = weightedTasks.sort((a, b) =>
    Number(closed(a.task.status)) - Number(closed(b.task.status)) ||
    priorities[a.task.priority] - priorities[b.task.priority] ||
    severities[a.task.severity ?? "low"] - severities[b.task.severity ?? "low"] ||
    b.weight - a.weight ||
    checkIds.indexOf(a.task.checkId) - checkIds.indexOf(b.task.checkId)
  ).map(({ task }) => task);

  const count = (status: GmbActionTaskStatus) => tasks.filter((task) => task.status === status).length;
  const auditPassedTasks = count("audit_passed");
  const notApplicableTasks = count("not_applicable");
  const totalApplicableTasks = tasks.length - notApplicableTasks;

  return {
    profileId: input.profileId,
    auditedAt: input.auditedAt,
    tasks,
    summary: {
      totalApplicableTasks,
      urgentTasks: tasks.filter((task) => task.priority === "urgent" && !closed(task.status)).length,
      unresolvedTasks: totalApplicableTasks - auditPassedTasks,
      inProgressTasks: count("in_progress"),
      awaitingReauditTasks: count("awaiting_reaudit"),
      reopenedTasks: count("reopened"),
      auditPassedTasks,
      notApplicableTasks,
      verifiedPercent: totalApplicableTasks > 0 ? Math.round(auditPassedTasks * 100 / totalApplicableTasks) : null,
    },
  };
}

export function buildGmbActionPlan(input: GmbActionPlanInput): GmbActionPlan {
  try {
    return calculate(input);
  } catch {
    Sentry.captureException(new Error("GBP action plan validation failed."));
    throw new Error("GBP action plan could not be generated.");
  }
}
