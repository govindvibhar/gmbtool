import "server-only";
import * as Sentry from "@sentry/nextjs";
import { createClient } from "@supabase/supabase-js";
import {
  fetchGmbRankProviderPayload,
  GMB_RANK_PROVIDER,
  GmbRankProviderError,
  type GmbRankProviderPayload,
} from "./local-rank-provider";
import { interpretNormalizedGmbRanking, parseNormalizedGmbRankResults, type GmbNormalizedRankResults } from "./local-rank-parser";
import { summarizeGmbRankGrid, type GmbRankObservation, type GmbRankGridSize } from "./local-rank-grid";

type Scan = {
  id: string;
  keyword: string;
  target_place_id: string;
  country_code: string;
  language_code: string;
  grid_size: GmbRankGridSize;
  search_depth: number;
  provider: string;
};

type Point = {
  grid_row: number;
  grid_col: number;
  latitude: number;
  longitude: number;
  status: GmbRankObservation["status"];
  rank: number | null;
};

type Claim = { scan_id: string; workspace_id: string };

export type GmbRankInterpretation =
  | { status: "ranked"; rank: number }
  | { status: "not_found"; rank: null };

export type GmbRankInterpretedResult = GmbRankInterpretation & { normalizedResults?: GmbNormalizedRankResults };

export type GmbRankInterpreter = (
  response: GmbRankProviderPayload,
  targetPlaceId: string,
  searchDepth: number,
) => GmbRankInterpretedResult;

export type GmbRankWorkerResult =
  | { status: "disabled" | "not_configured" | "idle" }
  | {
      status: "completed" | "partial" | "failed";
      scanId: string;
      stopReason: string | null;
      summary: ReturnType<typeof summarizeGmbRankGrid>;
    };

function checked<T>(result: { data: T; error: unknown }): T {
  if (result.error) throw new Error("Local rank database operation failed.");
  return result.data;
}

function observation(point: Point): GmbRankObservation {
  if (point.status === "ranked" && point.rank !== null) {
    return { gridRow: point.grid_row, gridCol: point.grid_col, status: "ranked", rank: point.rank };
  }
  if (point.status === "ranked" || point.rank !== null) {
    throw new Error("Invalid stored rank observation.");
  }
  return { gridRow: point.grid_row, gridCol: point.grid_col, status: point.status, rank: null };
}

function validateInterpretation(value: GmbRankInterpretation, depth: number): GmbRankInterpretation {
  if (value?.status === "ranked" && Number.isInteger(value.rank) && value.rank >= 1 && value.rank <= depth) {
    return { status: "ranked", rank: value.rank };
  }
  if (value?.status === "not_found" && value.rank === null) {
    return { status: "not_found", rank: null };
  }
  throw new GmbRankProviderError("invalid_response");
}

export async function runNextGmbRankScan(interpret: GmbRankInterpreter): Promise<GmbRankWorkerResult> {
  if (process.env.GMB_ENABLED !== "true" || process.env.GMB_RANK_ENABLED !== "true") {
    return { status: "disabled" };
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const providerKey = process.env.BRIGHT_DATA_API_KEY;
  const zone = process.env.BRIGHT_DATA_SERP_ZONE;

  if (!url || !serviceKey || !providerKey || !/^[\x21-\x7e]{1,1000}$/.test(providerKey) ||
      !zone || !/^[A-Za-z0-9_-]{1,100}$/.test(zone) || typeof interpret !== "function") {
    return { status: "not_configured" };
  }

  try {
    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const claims: Claim[] = checked(await admin.rpc("claim_next_gmb_rank_scan")) ?? [];
    const claim = claims[0];
    if (!claim) return { status: "idle" };

    const scan: Scan | null = checked(await admin.from("gmb_rank_scans")
      .select("id,keyword,target_place_id,country_code,language_code,grid_size,search_depth,provider")
      .eq("id", claim.scan_id).eq("status", "running").single());
    if (!scan) throw new Error("Claimed scan unavailable.");

    const readPoints = async (): Promise<Point[]> => checked(await admin.from("gmb_rank_points")
      .select("grid_row,grid_col,latitude,longitude,status,rank")
      .eq("scan_id", scan.id).order("grid_row").order("grid_col")) ?? [];

    const points = await readPoints();
    const finish = async (stopReason: string | null): Promise<GmbRankWorkerResult> => {
      const current = await readPoints();
      const summary = summarizeGmbRankGrid(scan.grid_size, scan.search_depth, current.map(observation));
      const status = summary.checkedPoints === summary.totalPoints ? "completed"
        : summary.checkedPoints > 0 ? "partial" : "failed";
      checked(await admin.from("gmb_rank_scans")
        .update({ status, finished_at: new Date().toISOString() })
        .eq("id", scan.id).eq("status", "running").select("id").single());
      return { status, scanId: scan.id, stopReason, summary };
    };

    if (scan.provider !== GMB_RANK_PROVIDER || points.length !== scan.grid_size ** 2 ||
        points.some((point) => point.status !== "pending")) {
      return await finish("invalid_scan");
    }

    let stopReason: string | null = null;

    for (const point of points) {
      const reservation: unknown = checked(await admin.rpc("reserve_gmb_rank_point_request", {
        p_workspace_id: claim.workspace_id,
        p_scan_id: scan.id,
        p_grid_row: point.grid_row,
        p_grid_col: point.grid_col,
      }));

      if (reservation !== "reserved") {
        stopReason = reservation === "global_limit" || reservation === "workspace_limit" ||
          reservation === "already_reserved" || reservation === "invalid_point"
          ? reservation : "reservation_failed";
        break;
      }

      let result: GmbRankInterpretation | { status: "error"; rank: null };
      let normalizedResults: GmbNormalizedRankResults | null = null;
      try {
        const response = await fetchGmbRankProviderPayload({
          keyword: scan.keyword,
          point: { latitude: point.latitude, longitude: point.longitude },
          countryCode: scan.country_code,
          languageCode: scan.language_code,
        });
        const interpreted = interpret(response, scan.target_place_id, scan.search_depth);
        result = validateInterpretation(interpreted, scan.search_depth);
        if (interpreted.normalizedResults !== undefined) {
          const normalized = parseNormalizedGmbRankResults(interpreted.normalizedResults);
          const verified = interpretNormalizedGmbRanking(normalized, scan.target_place_id, scan.search_depth);
          if (verified.status !== result.status || verified.rank !== result.rank) throw new GmbRankProviderError("invalid_response");
          normalizedResults = {
            coverage: normalized.coverage,
            organicResults: normalized.organicResults.slice(0, scan.search_depth),
          };
        }
      } catch (error) {
        stopReason = error instanceof GmbRankProviderError ? error.code : "interpretation_failed";
        Sentry.captureException(new Error("Local rank point failed: " + stopReason));
        result = { status: "error", rank: null };
        normalizedResults = null;
      }

      checked(await admin.from("gmb_rank_points")
        .update({ ...result, normalized_results: normalizedResults, checked_at: new Date().toISOString() })
        .eq("scan_id", scan.id).eq("grid_row", point.grid_row).eq("grid_col", point.grid_col)
        .eq("status", "pending").select("scan_id").single());

      if (stopReason !== null) break;
    }

    return await finish(stopReason);
  } catch {
    Sentry.captureException(new Error("Local rank scan worker failed."));
    throw new Error("Local rank scan worker failed; recovery may be required.");
  }
}
