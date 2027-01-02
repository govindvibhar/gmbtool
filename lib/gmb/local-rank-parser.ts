import "server-only";
import * as Sentry from "@sentry/nextjs";
import { GMB_RANK_PROVIDER, GmbRankProviderError } from "./local-rank-provider";
import type { GmbRankInterpretation, GmbRankInterpreter } from "./local-rank-worker";

export interface GmbNormalizedOrganicResult {
  placeId: string;
  organicRank: number;
}

export interface GmbNormalizedRankResults {
  coverage: "prefix" | "complete";
  organicResults: readonly GmbNormalizedOrganicResult[];
}

export type GmbRankPayloadNormalizer = (payload: unknown) => unknown;

const MAX_RESULTS = 100;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function placeId(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{1,255}$/.test(value);
}

function invalidResponse(): never {
  throw new GmbRankProviderError("invalid_response");
}

export function parseNormalizedGmbRankResults(value: unknown): GmbNormalizedRankResults {
  if (!object(value) || (value.coverage !== "prefix" && value.coverage !== "complete") ||
      !Array.isArray(value.organicResults) || value.organicResults.length > MAX_RESULTS) {
    invalidResponse();
  }

  const results: GmbNormalizedOrganicResult[] = [];
  const seen = new Set<string>();

  for (const [index, item] of value.organicResults.entries()) {
    if (!object(item) || !placeId(item.placeId) || item.organicRank !== index + 1 ||
        seen.has(item.placeId)) {
      invalidResponse();
    }
    seen.add(item.placeId);
    results.push({ placeId: item.placeId, organicRank: index + 1 });
  }

  if (value.coverage === "prefix" && results.length === 0) invalidResponse();

  return { coverage: value.coverage, organicResults: results };
}

export function interpretNormalizedGmbRanking(
  value: unknown,
  targetPlaceId: string,
  searchDepth: number,
): GmbRankInterpretation {
  if (!placeId(targetPlaceId) || !Number.isInteger(searchDepth) ||
      searchDepth < 1 || searchDepth > MAX_RESULTS) {
    throw new GmbRankProviderError("invalid_input");
  }

  const { coverage, organicResults } = parseNormalizedGmbRankResults(value);
  const target = organicResults.find((result) => result.placeId === targetPlaceId);

  if (target && target.organicRank <= searchDepth) {
    return { status: "ranked", rank: target.organicRank };
  }

  if (organicResults.length >= searchDepth || coverage === "complete") {
    return { status: "not_found", rank: null };
  }

  invalidResponse();
}

export function createGmbRankInterpreter(normalize: GmbRankPayloadNormalizer): GmbRankInterpreter {
  if (typeof normalize !== "function") {
    throw new GmbRankProviderError("not_configured");
  }

  return (response, targetPlaceId, searchDepth) => {
    try {
      if (!response || response.provider !== GMB_RANK_PROVIDER ||
          !object(response.payload) && !Array.isArray(response.payload)) {
        invalidResponse();
      }

      const normalized = parseNormalizedGmbRankResults(normalize(response.payload));
      return { ...interpretNormalizedGmbRanking(normalized, targetPlaceId, searchDepth), normalizedResults: normalized };
    } catch (error) {
      if (error instanceof GmbRankProviderError) throw error;

      Sentry.captureException(new Error("Local rank payload normalization failed."));
      invalidResponse();
    }
  };
}
