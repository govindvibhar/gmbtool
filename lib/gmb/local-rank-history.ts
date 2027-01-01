import {
  summarizeGmbRankGrid,
  type GmbRankGridPoint,
  type GmbRankGridSize,
  type GmbRankObservation,
  type GmbRankSummary,
} from "./local-rank-grid";

export interface GmbRankHistoryConfig {
  keywordId: string;
  keyword: string;
  targetPlaceId: string;
  provider: string;
  countryCode: string;
  languageCode: string;
  centerLat: number;
  centerLng: number;
  gridSize: GmbRankGridSize;
  spacingM: number;
  searchDepth: number;
}

export interface GmbRankHistoryScan extends GmbRankHistoryConfig {
  id: string;
  status: "queued" | "running" | "completed" | "partial" | "failed";
  requestedAt: string;
  finishedAt: string | null;
  points: readonly (GmbRankGridPoint & GmbRankObservation)[];
}

export interface GmbRankMovement {
  improvedPoints: number;
  declinedPoints: number;
  unchangedRankedPoints: number;
  gainedPoints: number;
  lostPoints: number;
  stillNotFoundPoints: number;
  pairedRankedPoints: number;
  averageRankImprovement: number | null;
  rankedPercentagePointChange: number;
  top3PercentagePointChange: number | null;
}

export interface GmbWeeklyRankEntry {
  weekStart: string;
  scanId: string | null;
  finishedAt: string | null;
  summary: GmbRankSummary | null;
  movement: GmbRankMovement | null;
}

type CompletedScan = {
  scan: GmbRankHistoryScan;
  finished: number;
  summary: GmbRankSummary;
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function matchingConfig(a: GmbRankHistoryConfig, b: GmbRankHistoryConfig): boolean {
  return a.keywordId === b.keywordId && a.keyword === b.keyword &&
    a.targetPlaceId === b.targetPlaceId && a.provider === b.provider &&
    a.countryCode === b.countryCode && a.languageCode === b.languageCode &&
    a.centerLat === b.centerLat && a.centerLng === b.centerLng &&
    a.gridSize === b.gridSize && a.spacingM === b.spacingM && a.searchDepth === b.searchDepth;
}

function pointKey(point: GmbRankGridPoint): string {
  return `${point.gridRow}:${point.gridCol}`;
}

function completeScan(scan: GmbRankHistoryScan): CompletedScan | null {
  if (scan.status !== "completed" || !scan.finishedAt) return null;

  const requested = Date.parse(scan.requestedAt);
  const finished = Date.parse(scan.finishedAt);

  if (!Number.isFinite(requested) || !Number.isFinite(finished) || finished < requested ||
      !Number.isFinite(scan.centerLat) || Math.abs(scan.centerLat) > 85 ||
      !Number.isFinite(scan.centerLng) || Math.abs(scan.centerLng) > 180 ||
      !Number.isInteger(scan.spacingM) || scan.spacingM < 100 || scan.spacingM > 5000) {
    return null;
  }

  try {
    const summary = summarizeGmbRankGrid(scan.gridSize, scan.searchDepth, scan.points);

    if (summary.checkedPoints !== summary.totalPoints || scan.points.some((point) =>
      !Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90 ||
      !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180)) {
      return null;
    }

    return { scan, finished, summary };
  } catch {
    return null;
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100 || 0;
}

export function compareGmbRankScans(
  previous: GmbRankHistoryScan,
  current: GmbRankHistoryScan,
): GmbRankMovement | null {
  if (previous.id === current.id || !matchingConfig(previous, current)) return null;

  const before = completeScan(previous);
  const after = completeScan(current);
  if (!before || !after || before.finished >= after.finished) return null;

  const previousPoints = new Map(previous.points.map((point) => [pointKey(point), point]));
  let improvedPoints = 0;
  let declinedPoints = 0;
  let unchangedRankedPoints = 0;
  let gainedPoints = 0;
  let lostPoints = 0;
  let stillNotFoundPoints = 0;
  let totalRankImprovement = 0;

  for (const point of current.points) {
    const old = previousPoints.get(pointKey(point));
    if (!old || old.latitude !== point.latitude || old.longitude !== point.longitude) return null;

    if (old.status === "ranked" && point.status === "ranked") {
      const change = old.rank - point.rank;
      totalRankImprovement += change;
      if (change > 0) improvedPoints += 1;
      else if (change < 0) declinedPoints += 1;
      else unchangedRankedPoints += 1;
    } else if (old.status === "not_found" && point.status === "ranked") {
      gainedPoints += 1;
    } else if (old.status === "ranked" && point.status === "not_found") {
      lostPoints += 1;
    } else {
      stillNotFoundPoints += 1;
    }
  }

  const pairedRankedPoints = improvedPoints + declinedPoints + unchangedRankedPoints;
  const beforeTop3 = before.summary.top3Percent;
  const afterTop3 = after.summary.top3Percent;

  return {
    improvedPoints,
    declinedPoints,
    unchangedRankedPoints,
    gainedPoints,
    lostPoints,
    stillNotFoundPoints,
    pairedRankedPoints,
    averageRankImprovement: pairedRankedPoints > 0 ? round(totalRankImprovement / pairedRankedPoints) : null,
    rankedPercentagePointChange: round((gainedPoints - lostPoints) * 100 / after.summary.totalPoints),
    top3PercentagePointChange: beforeTop3 === null || afterTop3 === null ? null : round(afterTop3 - beforeTop3),
  };
}

function mondayUtc(timestamp: number): number {
  const day = new Date(timestamp);
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.getTime();
}

export function buildGmbWeeklyRankHistory(
  scans: readonly GmbRankHistoryScan[],
  config: GmbRankHistoryConfig,
  asOf: string,
  weeks = 12,
): GmbWeeklyRankEntry[] {
  const end = Date.parse(asOf);
  if (!Number.isFinite(end) || !Number.isInteger(weeks) || weeks < 1 || weeks > 52) {
    throw new RangeError("Invalid weekly ranking history period.");
  }

  const lastWeek = mondayUtc(end);
  const firstWeek = lastWeek - (weeks - 1) * WEEK_MS;
  const latest = new Map<number, CompletedScan>();

  for (const scan of scans) {
    if (!matchingConfig(config, scan)) continue;
    const completed = completeScan(scan);
    if (!completed || completed.finished > end || completed.finished < firstWeek) continue;

    const week = mondayUtc(completed.finished);
    const existing = latest.get(week);
    if (!existing || completed.finished > existing.finished ||
        (completed.finished === existing.finished && scan.id < existing.scan.id)) {
      latest.set(week, completed);
    }
  }

  return Array.from({ length: weeks }, (_, index) => {
    const week = firstWeek + index * WEEK_MS;
    const entry = latest.get(week);
    const previous = latest.get(week - WEEK_MS);
    return {
      weekStart: new Date(week).toISOString().slice(0, 10),
      scanId: entry?.scan.id ?? null,
      finishedAt: entry?.scan.finishedAt ?? null,
      summary: entry?.summary ?? null,
      movement: entry && previous ? compareGmbRankScans(previous.scan, entry.scan) : null,
    };
  });
}
