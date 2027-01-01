import "server-only";
import * as Sentry from "@sentry/nextjs";
import { parseNormalizedGmbRankResults } from "./local-rank-parser";
import type { GmbRankGridSize } from "./local-rank-grid";

export type GmbCompetitorPoint = {
  gridRow: number;
  gridCol: number;
} & (
  | { status: "checked"; results: unknown }
  | { status: "pending" | "error"; results: null }
);

export interface GmbCompetitorMetadata {
  placeId: string;
  name: string | null;
  primaryCategory: string | null;
  rating: number | null;
  reviewCount: number | null;
  photoCount: number | null;
  latestPostAt: string | null;
  observedAt: string;
}

export interface GmbCompetitorMetrics {
  placeId: string;
  metadata: GmbCompetitorMetadata | null;
  rankedPoints: number;
  visibilityPercent: number | null;
  top3Percent: number | null;
  averageRank: number | null;
  bestRank: number | null;
}

export interface GmbCompetitorComparison {
  totalPoints: number;
  comparablePoints: number;
  excludedPoints: number;
  coveragePercent: number;
  searchDepth: number;
  ownBusiness: GmbCompetitorMetrics;
  competitors: GmbCompetitorMetrics[];
}

export interface GmbCompetitorComparisonInput {
  targetPlaceId: string;
  gridSize: GmbRankGridSize;
  searchDepth: number;
  points: readonly GmbCompetitorPoint[];
  metadata?: readonly GmbCompetitorMetadata[];
  competitorLimit?: number;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);
}

function optionalText(value: string | null, limit: number): boolean {
  return value === null || (typeof value === "string" && value.trim().length > 0 && value.length <= limit);
}

function optionalCount(value: number | null): boolean {
  return value === null || (Number.isSafeInteger(value) && value >= 0);
}

function validMetadata(value: GmbCompetitorMetadata): boolean {
  return validId(value.placeId) && optionalText(value.name, 300) &&
    optionalText(value.primaryCategory, 180) &&
    (value.rating === null || (Number.isFinite(value.rating) && value.rating >= 1 && value.rating <= 5)) &&
    optionalCount(value.reviewCount) && optionalCount(value.photoCount) &&
    Number.isFinite(Date.parse(value.observedAt)) &&
    (value.latestPostAt === null || (Number.isFinite(Date.parse(value.latestPostAt)) &&
      Date.parse(value.latestPostAt) <= Date.parse(value.observedAt)));
}

function percent(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.round(numerator * 1000 / denominator) / 10 : null;
}

function calculate(input: GmbCompetitorComparisonInput): GmbCompetitorComparison {
  const limit = input.competitorLimit ?? 5;
  if (!validId(input.targetPlaceId) || ![3, 5, 7].includes(input.gridSize) ||
      !Number.isInteger(input.searchDepth) || input.searchDepth < 1 || input.searchDepth > 100 ||
      !Number.isInteger(limit) || limit < 1 || limit > 20 ||
      !Array.isArray(input.points) || input.points.length > input.gridSize ** 2) {
    throw new RangeError("Invalid competitor comparison configuration.");
  }

  const totalPoints = input.gridSize ** 2;
  const uniquePoints = new Set<string>();
  const observedRanks = new Map<string, number[]>();
  let comparablePoints = 0;

  for (const point of input.points) {
    if (!point || !Number.isInteger(point.gridRow) || !Number.isInteger(point.gridCol) ||
        point.gridRow < 0 || point.gridRow >= input.gridSize ||
        point.gridCol < 0 || point.gridCol >= input.gridSize) {
      throw new RangeError("Invalid competitor scan point.");
    }

    const key = `${point.gridRow}:${point.gridCol}`;
    if (uniquePoints.has(key)) throw new RangeError("Duplicate competitor scan point.");
    uniquePoints.add(key);

    if (point.status !== "checked") {
      if ((point.status !== "pending" && point.status !== "error") || point.results !== null) {
        throw new RangeError("Invalid competitor scan status.");
      }
      continue;
    }

    const ranking = parseNormalizedGmbRankResults(point.results);
    if (ranking.coverage !== "complete" && ranking.organicResults.length < input.searchDepth) continue;
    comparablePoints += 1;

    for (const result of ranking.organicResults.slice(0, input.searchDepth)) {
      const ranks = observedRanks.get(result.placeId) ?? [];
      ranks.push(result.organicRank);
      observedRanks.set(result.placeId, ranks);
    }
  }

  const metadata = new Map<string, GmbCompetitorMetadata>();
  for (const item of input.metadata ?? []) {
    if (!item || !validMetadata(item) || metadata.has(item.placeId)) {
      throw new RangeError("Invalid competitor metadata.");
    }
    metadata.set(item.placeId, item);
  }

  const metrics = (placeId: string): GmbCompetitorMetrics => {
    const ranks = observedRanks.get(placeId) ?? [];
    return {
      placeId,
      metadata: metadata.get(placeId) ?? null,
      rankedPoints: ranks.length,
      visibilityPercent: percent(ranks.length, comparablePoints),
      top3Percent: input.searchDepth >= 3 ? percent(ranks.filter((rank) => rank <= 3).length, comparablePoints) : null,
      averageRank: ranks.length > 0 ? Math.round(ranks.reduce((sum, rank) => sum + rank, 0) * 100 / ranks.length) / 100 : null,
      bestRank: ranks.length > 0 ? Math.min(...ranks) : null,
    };
  };

  const competitors = [...observedRanks.keys()]
    .filter((id) => id !== input.targetPlaceId)
    .map(metrics)
    .sort((a, b) => b.rankedPoints - a.rankedPoints ||
      (b.top3Percent ?? 0) - (a.top3Percent ?? 0) ||
      (a.averageRank ?? Infinity) - (b.averageRank ?? Infinity) ||
      (a.placeId < b.placeId ? -1 : a.placeId > b.placeId ? 1 : 0))
    .slice(0, limit);

  return {
    totalPoints,
    comparablePoints,
    excludedPoints: totalPoints - comparablePoints,
    coveragePercent: percent(comparablePoints, totalPoints) ?? 0,
    searchDepth: input.searchDepth,
    ownBusiness: metrics(input.targetPlaceId),
    competitors,
  };
}

export function compareGmbCompetitors(input: GmbCompetitorComparisonInput): GmbCompetitorComparison {
  try {
    return calculate(input);
  } catch {
    Sentry.captureException(new Error("Local competitor comparison validation failed."));
    throw new Error("Competitor comparison data is invalid.");
  }
}
