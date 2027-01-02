import type { GmbAuditCheck, GmbCheckId, GmbCheckStatus } from "./audit";

const FIELDS = [
  { id: "business_name", label: "Business name" },
  { id: "primary_category", label: "Primary category" },
  { id: "phone", label: "Contact phone" },
  { id: "website", label: "Website" },
  { id: "address_service_area", label: "Address or service area" },
  { id: "regular_hours", label: "Regular business hours" },
  { id: "special_hours", label: "Special and holiday hours" },
  { id: "description", label: "Business description" },
  { id: "services", label: "Services" },
] as const satisfies ReadonlyArray<{ id: GmbCheckId; label: string }>;

export interface ProfileCompleteness {
  score: number | null;
  confirmedCount: number;
  needsAttentionCount: number;
  ownerReviewCount: number;
  unknownCount: number;
  notApplicableCount: number;
  applicableCount: number;
  fields: { id: GmbCheckId; label: string; status: GmbCheckStatus }[];
}

export function profileCompleteness(checks: readonly Pick<GmbAuditCheck, "id" | "status">[]): ProfileCompleteness {
  const statusById = new Map(checks.map((check) => [check.id, check.status]));
  const fields = FIELDS.map((field) => ({ ...field, status: statusById.get(field.id) ?? "unknown" }));
  const count = (status: GmbCheckStatus) => fields.filter((field) => field.status === status).length;
  const confirmedCount = count("pass");
  const needsAttentionCount = count("issue");
  const ownerReviewCount = count("review");
  const unknownCount = count("unknown");
  const notApplicableCount = count("not_applicable");
  const applicableCount = fields.length - notApplicableCount;
  const score = applicableCount && confirmedCount + needsAttentionCount > 0
    ? Math.round(100 * confirmedCount / applicableCount)
    : null;

  return { score, confirmedCount, needsAttentionCount, ownerReviewCount, unknownCount, notApplicableCount, applicableCount, fields };
}
