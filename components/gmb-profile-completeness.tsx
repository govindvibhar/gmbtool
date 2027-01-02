import type { GmbAuditCheck, GmbCheckStatus } from "@/lib/gmb/audit";
import { profileCompleteness } from "@/lib/gmb/completeness";

const statusLabels: Record<GmbCheckStatus, string> = {
  pass: "Confirmed",
  issue: "Needs attention",
  review: "Owner review needed",
  unknown: "Not assessed",
  not_applicable: "Not applicable",
};

export function GmbProfileCompleteness({ checks }: { checks: readonly GmbAuditCheck[] }) {
  const completeness = profileCompleteness(checks);

  return (
    <section className="space-y-3 rounded-xl border bg-background p-4 sm:p-5" aria-label="Profile completeness">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h4 className="text-base font-semibold">Confirmed profile completeness</h4>
          <p className="mt-1 text-sm text-muted-foreground">How much of the core profile information could be confirmed from this audit.</p>
        </div>
        <p className="text-3xl font-semibold tabular-nums">{completeness.score === null ? "—" : `${completeness.score}%`}</p>
      </div>
      {completeness.score !== null ? (
        <div role="progressbar" aria-label="Confirmed profile completeness" aria-valuemin={0} aria-valuemax={100} aria-valuenow={completeness.score} className="h-2 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary" style={{ width: `${completeness.score}%` }} />
        </div>
      ) : <p className="text-sm text-muted-foreground">No applicable field could be definitively assessed.</p>}
      <p className="text-sm font-medium">{completeness.confirmedCount} of {completeness.applicableCount} applicable fields confirmed · {completeness.needsAttentionCount} need attention · {completeness.ownerReviewCount} need owner review · {completeness.unknownCount} not assessed</p>
      <details className="rounded-lg border p-3 text-sm">
        <summary className="cursor-pointer font-medium">See fields and scoring method</summary>
        <ul className="mt-3 divide-y">
          {completeness.fields.map((field) => (
            <li key={field.id} className="flex flex-wrap justify-between gap-2 py-2">
              <span>{field.label}</span><span className="text-muted-foreground">{statusLabels[field.status]}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs leading-5 text-muted-foreground">Each of these nine fields counts equally. The percentage is the confirmed share of applicable fields; fields Google reported as not applicable are excluded. Owner-review and unassessed fields are unconfirmed, not proven missing, and may be optional. Photos, videos and other content not fetched are outside this score. This is a RankPulse checklist, not an official Google rating, live rank, or guarantee.</p>
      </details>
    </section>
  );
}
