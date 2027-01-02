import assert from "node:assert/strict";
import test from "node:test";
import { parsePerformance, performanceRange, performanceRequestUrl } from "../lib/gmb/performance-data";
import { newReviewIds } from "../lib/gmb/review-alert-data";
import type { GmbReview } from "../lib/gmb/reviews";

const range = performanceRange(7, new Date("2027-01-01T10:00:00Z"));
const day = (d: number, value?: string) => ({ date: { year: 2026, month: 12, day: d }, ...(value === undefined ? {} : { value }) });
const row = (dailyMetric: string, datedValues: unknown[]) => ({ dailyMetric, timeSeries: { datedValues } });
const provider = (...dailyMetricTimeSeries: unknown[]) => ({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries }] });

test("performance range uses complete days across year boundary", () => {
  assert.deepEqual(range, { start: "2026-12-25", end: "2026-12-31", days: 7 });
  assert.deepEqual(performanceRange(7, new Date("2028-03-01T00:00:00Z")), { start: "2028-02-23", end: "2028-02-29", days: 7 });
});

test("performance URL requests only the three documented metrics and inclusive dates", () => {
  const url = performanceRequestUrl("locations/12345", range);
  assert.equal(url.origin, "https://businessprofileperformance.googleapis.com");
  assert.equal(url.pathname, "/v1/locations/12345:fetchMultiDailyMetricsTimeSeries");
  assert.deepEqual(url.searchParams.getAll("dailyMetrics"), ["CALL_CLICKS", "BUSINESS_DIRECTION_REQUESTS", "WEBSITE_CLICKS"]);
  assert.equal(url.searchParams.get("dailyRange.start_date.year"), "2026");
  assert.equal(url.searchParams.get("dailyRange.start_date.day"), "25");
  assert.equal(url.searchParams.get("dailyRange.end_date.day"), "31");
  assert.throws(() => performanceRequestUrl("locations/123/../../", range));
});

test("performance differentiates documented omitted zero value from missing dates", () => {
  const result = parsePerformance(provider(
    row("CALL_CLICKS", [day(25), day(26, "4"), day(27, "2"), day(28), day(29), day(30, "1"), day(31)]),
    row("BUSINESS_DIRECTION_REQUESTS", [day(25, "5")]),
  ), range);
  assert.equal(result.series[0].total, 7);
  assert.equal(result.series[0].points[0].value, 0);
  assert.equal(result.series[1].total, null);
  assert.equal(result.series[1].reportedSubtotal, 5);
  assert.equal(result.series[1].points[1].value, null);
  assert.equal(result.series[2].total, null);
  assert.equal(result.series[2].reportedSubtotal, null);
  assert.equal(result.series[2].reportedDays, 0);
});

test("performance rejects duplicate, invalid, out-of-range and unsafe metric values", () => {
  for (const bad of [
    provider(row("CALL_CLICKS", [day(25), day(25)])),
    provider(row("CALL_CLICKS", [day(24)])),
    provider(row("CALL_CLICKS", [day(25, "-2")])),
    provider(row("CALL_CLICKS", [day(25, "9007199254740992")])),
    provider(row("BUSINESS_CONVERSATIONS", [])),
    provider(row("CALL_CLICKS", []), row("CALL_CLICKS", [])),
  ]) assert.throws(() => parsePerformance(bad, range));
});

function review(reviewId: string, createdAt: string, updatedAt = createdAt): GmbReview {
  return { reviewId, createdAt, updatedAt, comment: null, rating: null, reply: null };
}

const items = [
  review("newer", "2027-01-01T01:30:00Z"),
  review("historicalEdited", "2026-12-20T00:00:00Z", "2027-01-01T01:45:00Z"),
  review("future", "2027-01-01T02:10:00Z"),
  review("atBoundary", "2027-01-01T01:00:00Z"),
];

test("new review alerts use creation not edits; first baseline doesn't alert historical reviews", () => {
  assert.deepEqual(newReviewIds(items, null, "2027-01-01T02:00:00Z"), []);
  assert.deepEqual(newReviewIds(items, "2027-01-01T01:00:00Z", "2027-01-01T02:00:00Z"), ["newer"]);
  assert.deepEqual(newReviewIds(items, "2027-01-01T02:00:00Z", "2027-01-01T01:00:00Z"), []);
  assert.deepEqual(newReviewIds(items, "invalid", "2027-01-01T02:00:00Z"), []);
});
