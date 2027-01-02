import type { GmbReview } from "./reviews";

export function newReviewIds(items: GmbReview[], previousCheck: string | null, currentCheck: string): string[] {
  if (!previousCheck) return [];
  const previous = Date.parse(previousCheck);
  const current = Date.parse(currentCheck);
  if (!Number.isFinite(previous) || !Number.isFinite(current) || previous >= current) return [];
  return items.filter((item) => {
    const created = Date.parse(item.createdAt);
    return Number.isFinite(created) && created > previous && created <= current;
  }).map((item) => item.reviewId);
}
