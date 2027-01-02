import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGmbRankGrid } from "../lib/gmb/local-rank-grid";
import { buildGmbWeeklyRankHistory, compareGmbRankScans, type GmbRankHistoryScan, type GmbRankHistoryConfig } from "../lib/gmb/local-rank-history";

const config: GmbRankHistoryConfig = {
  keywordId: "keyword-a", keyword: "dentist", targetPlaceId: "place-a", provider: "bright_data",
  countryCode: "IN", languageCode: "en", centerLat: 22.7196, centerLng: 75.8577,
  gridSize: 3, spacingM: 1000, searchDepth: 20,
};

function scan(id: string, time: string, ranks: (number | null)[], overrides: Partial<GmbRankHistoryScan> = {}): GmbRankHistoryScan {
  return {
    ...config, id, status: "completed", requestedAt: time, finishedAt: time,
    points: buildGmbRankGrid(config).map((point, index) => {
      const rank = ranks[index] ?? null;
      return rank === null ? { ...point, status: "not_found", rank: null } : { ...point, status: "ranked", rank };
    }),
    ...overrides,
  };
}

test("weekly ranking history preserves missing weeks and selects the latest compatible scan", () => {
  const first = scan("first", "2026-12-14T08:00:00Z", [4, 3, null]);
  const previous = scan("previous", "2026-12-20T08:00:00Z", [5, 4, null]);
  const current = scan("current", "2026-12-21T08:00:00Z", [2, 6, 3]);
  const incompatible = scan("incompatible", "2026-12-27T08:00:00Z", [1, 1, 1], { spacingM: 2000 });
  const partial = scan("partial", "2026-12-30T08:00:00Z", [1], { status: "partial" });
  const future = scan("future", "2027-01-03T20:00:00Z", [1, 1]);
  const weeks = buildGmbWeeklyRankHistory([first, previous, current, incompatible, partial, future], config, "2027-01-02T12:00:00Z", 3);
  assert.deepEqual(weeks.map((week) => week.weekStart), ["2026-12-14", "2026-12-21", "2026-12-28"]);
  assert.deepEqual(weeks.map((week) => week.scanId), ["previous", "current", null]);
  assert.equal(weeks[1].movement?.improvedPoints, 1);
  assert.equal(weeks[1].movement?.declinedPoints, 1);
  assert.equal(weeks[1].movement?.gainedPoints, 1);
  assert.equal(weeks[2].summary, null);
  assert.equal(weeks[2].movement, null);
});

test("rank history does not compare partial scans, mismatched configurations or coordinates", () => {
  const before = scan("before", "2026-12-14T08:00:00Z", [5]);
  const after = scan("after", "2026-12-21T08:00:00Z", [3]);
  assert.equal(compareGmbRankScans(before, { ...after, status: "partial" }), null);
  assert.equal(compareGmbRankScans(before, { ...after, targetPlaceId: "place-b" }), null);
  assert.equal(compareGmbRankScans(before, { ...after, points: after.points.map((p, i) => i === 0 ? { ...p, latitude: p.latitude + 0.001 } : p) }), null);
  assert.equal(compareGmbRankScans(before, after)?.averageRankImprovement, 2);
});
