import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { compareGmbCompetitors, type GmbCompetitorPoint } from "@/lib/gmb/competitor-comparison";
import { interpretNormalizedGmbRanking } from "@/lib/gmb/local-rank-parser";
import { buildGmbWeeklyRankHistory, type GmbRankHistoryConfig, type GmbRankHistoryScan } from "@/lib/gmb/local-rank-history";
import {
  summarizeGmbRankGrid,
  type GmbRankGridPoint,
  type GmbRankGridSize,
  type GmbRankObservation,
} from "@/lib/gmb/local-rank-grid";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION = /^locations\/[0-9]{1,100}$/;
const SCAN_FIELDS = "id,keyword_id,keyword,target_place_id,center_lat,center_lng,grid_size,spacing_m,country_code,language_code,provider,search_depth,status,requested_at,finished_at";
const LIST_LIMIT = 20;
const HISTORY_WEEKS = 12;
const WEEK_MS = 604800000;

type ScanStatus = "queued" | "running" | "completed" | "partial" | "failed";
type ScanRow = {
  id: string;
  keyword_id: string;
  keyword: string;
  target_place_id: string;
  center_lat: number;
  center_lng: number;
  grid_size: GmbRankGridSize;
  spacing_m: number;
  country_code: string;
  language_code: string;
  provider: string;
  search_depth: number;
  status: ScanStatus;
  requested_at: string;
  finished_at: string | null;
};
type PointRow = {
  grid_row: number;
  grid_col: number;
  latitude: number;
  longitude: number;
  status: GmbRankObservation["status"];
  rank: number | null;
};

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function serializeScan(row: ScanRow) {
  if (!UUID.test(row.id) || !UUID.test(row.keyword_id) ||
      typeof row.keyword !== "string" || row.keyword.length < 1 || row.keyword.length > 180 ||
      !Number.isFinite(row.center_lat) || Math.abs(row.center_lat) > 85 ||
      !Number.isFinite(row.center_lng) || Math.abs(row.center_lng) > 180 ||
      ![3, 5, 7].includes(row.grid_size) || !Number.isInteger(row.spacing_m) ||
      row.spacing_m < 100 || row.spacing_m > 5000 ||
      !/^[A-Z]{2}$/.test(row.country_code) || !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(row.language_code) ||
      !/^[a-z][a-z0-9_]{1,39}$/.test(row.provider) ||
      !Number.isInteger(row.search_depth) || row.search_depth < 1 || row.search_depth > 100 ||
      !["queued", "running", "completed", "partial", "failed"].includes(row.status) ||
      !Number.isFinite(Date.parse(row.requested_at)) ||
      (row.finished_at !== null && (!Number.isFinite(Date.parse(row.finished_at)) ||
        Date.parse(row.finished_at) < Date.parse(row.requested_at)))) {
    throw new Error("Invalid stored rank scan.");
  }
  return {
    id: row.id,
    keywordId: row.keyword_id,
    keyword: row.keyword,
    centerLat: row.center_lat,
    centerLng: row.center_lng,
    gridSize: row.grid_size,
    spacingM: row.spacing_m,
    countryCode: row.country_code,
    languageCode: row.language_code,
    provider: row.provider,
    searchDepth: row.search_depth,
    status: row.status,
    requestedAt: row.requested_at,
    finishedAt: row.finished_at,
  };
}

function serializePoint(row: PointRow): GmbRankGridPoint & GmbRankObservation {
  if (!Number.isFinite(row.latitude) || Math.abs(row.latitude) > 90 ||
      !Number.isFinite(row.longitude) || Math.abs(row.longitude) > 180) {
    throw new Error("Invalid stored rank point coordinates.");
  }
  const point = {
    gridRow: row.grid_row,
    gridCol: row.grid_col,
    latitude: row.latitude,
    longitude: row.longitude,
  };
  if (row.status === "ranked" && row.rank !== null) return { ...point, status: row.status, rank: row.rank };
  if ((row.status === "pending" || row.status === "not_found" || row.status === "error") && row.rank === null) {
    return { ...point, status: row.status, rank: null };
  }
  throw new Error("Invalid stored rank observation.");
}

async function handle(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || process.env.GMB_ENABLED !== "true" || process.env.GMB_RANK_ENABLED !== "true") {
      return reply({ error: "Local rank tracking is not enabled.", code: "disabled" }, 503);
    }
    const fetchSite = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");
    if ((fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") ||
        (origin !== null && origin !== new URL(site).origin)) {
      return reply({ error: "Forbidden origin." }, 403);
    }
    const params = new URL(request.url).searchParams;
    const keys = [...params.keys()];
    const locationName = params.get("locationName");
    const keywordId = params.get("keywordId");
    const scanId = params.get("scanId");
    const history = params.get("history");
    const comparison = params.get("comparison");
    if (keys.length !== 2 + Number(scanId !== null) + Number(history !== null) + Number(comparison !== null) ||
        new Set(keys).size !== keys.length ||
        keys.some((key) => !["locationName", "keywordId", "scanId", "history", "comparison"].includes(key)) ||
        !locationName || !LOCATION.test(locationName) || !keywordId || !UUID.test(keywordId) ||
        (scanId !== null && !UUID.test(scanId)) ||
        (history !== null && (history !== "1" || scanId === null)) ||
        (comparison !== null && (comparison !== "1" || scanId === null || history !== null))) {
      return reply({ error: "Choose a valid location, keyword and scan." }, 400);
    }
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);
    const { data: workspace, error: workspaceError } = await supabase.from("workspaces")
      .select("id").eq("owner_id", user.id).maybeSingle<{ id: string }>();
    if (workspaceError) throw new Error("Workspace lookup failed.");
    if (!workspace) return reply({ error: "Create your workspace first." }, 409);
    const { data: profile, error: profileError } = await supabase.from("gmb_profiles")
      .select("id").eq("workspace_id", workspace.id).eq("gmb_location_id", locationName).maybeSingle<{ id: string }>();
    if (profileError) throw new Error("Profile lookup failed.");
    if (!profile) return reply({ error: "Location not found." }, 404);
    const { data: keyword, error: keywordError } = await supabase.from("gmb_rank_keywords")
      .select("id").eq("gmb_profile_id", profile.id).eq("id", keywordId).maybeSingle<{ id: string }>();
    if (keywordError) throw new Error("Keyword lookup failed.");
    if (!keyword) return reply({ error: "Keyword not found." }, 404);

    if (scanId === null) {
      const { data, error } = await supabase.from("gmb_rank_scans").select(SCAN_FIELDS)
        .eq("keyword_id", keyword.id).order("requested_at", { ascending: false })
        .order("id", { ascending: false }).limit(LIST_LIMIT + 1).returns<ScanRow[]>();
      if (error || !data || data.length > LIST_LIMIT + 1) throw new Error("Scan history lookup failed.");
      return reply({ scans: data.slice(0, LIST_LIMIT).map(serializeScan), hasMore: data.length > LIST_LIMIT }, 200);
    }

    const { data: scanRow, error: scanError } = await supabase.from("gmb_rank_scans").select(SCAN_FIELDS)
      .eq("keyword_id", keyword.id).eq("id", scanId).maybeSingle<ScanRow>();
    if (scanError) throw new Error("Scan lookup failed.");
    if (!scanRow) return reply({ error: "Ranking scan not found." }, 404);
    const scan = serializeScan(scanRow);
    if (comparison === "1") {
      if (scan.status !== "completed" && scan.status !== "partial") {
        return reply({ error: "Wait for the scan to finish before comparing competitors." }, 409);
      }
      const { data, error } = await supabase.from("gmb_rank_points")
        .select("grid_row,grid_col,status,rank,normalized_results").eq("scan_id", scan.id)
        .order("grid_row").order("grid_col").limit(scan.gridSize ** 2 + 1)
        .returns<(Pick<PointRow, "grid_row" | "grid_col" | "status" | "rank"> & { normalized_results: unknown })[]>();
      if (error || !data || data.length > scan.gridSize ** 2) throw new Error("Competitor rank point lookup failed.");
      const points: GmbCompetitorPoint[] = data.map((row) => {
        const grid = { gridRow: row.grid_row, gridCol: row.grid_col };
        if (row.normalized_results === null || (row.status !== "ranked" && row.status !== "not_found")) {
          return { ...grid, status: row.status === "error" ? "error" : "pending", results: null };
        }
        const verified = interpretNormalizedGmbRanking(row.normalized_results, scanRow.target_place_id, scan.searchDepth);
        if (verified.status !== row.status || verified.rank !== row.rank) throw new Error("Inconsistent competitor rank point.");
        return { ...grid, status: "checked", results: row.normalized_results };
      });
      const result = compareGmbCompetitors({
        targetPlaceId: scanRow.target_place_id, gridSize: scan.gridSize, searchDepth: scan.searchDepth, points,
      });
      return reply({ scanId: scan.id, comparison: result }, 200);
    }
    if (history === "1") {
      if (!/^[A-Za-z0-9_-]{1,255}$/.test(scanRow.target_place_id)) throw new Error("Invalid stored place.");
      const config: GmbRankHistoryConfig = {
        ...scan, targetPlaceId: scanRow.target_place_id,
      };
      const now = new Date();
      const monday = new Date(now);
      monday.setUTCHours(0, 0, 0, 0);
      monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
      const first = monday.getTime() - (HISTORY_WEEKS - 1) * WEEK_MS;
      const { data: candidates, error: historyError } = await supabase.from("gmb_rank_scans").select(SCAN_FIELDS)
        .eq("keyword_id", keyword.id).eq("keyword", config.keyword)
        .eq("target_place_id", config.targetPlaceId).eq("provider", config.provider)
        .eq("center_lat", config.centerLat).eq("center_lng", config.centerLng)
        .eq("grid_size", config.gridSize).eq("spacing_m", config.spacingM)
        .eq("country_code", config.countryCode).eq("language_code", config.languageCode)
        .eq("search_depth", config.searchDepth).eq("status", "completed")
        .gte("finished_at", new Date(first).toISOString()).lte("finished_at", now.toISOString())
        .order("finished_at", { ascending: false }).order("id", { ascending: true })
        .limit(251).returns<ScanRow[]>();
      if (historyError || !candidates || candidates.length > 250) throw new Error("Weekly ranking lookup failed.");
      const latest = new Map<number, ScanRow>();
      for (const row of candidates) {
        if (!row.finished_at) continue;
        const week = Math.floor((Date.parse(row.finished_at) - first) / WEEK_MS);
        if (!Number.isInteger(week) || week < 0 || week >= HISTORY_WEEKS) continue;
        if (!latest.has(week)) latest.set(week, row);
      }
      const rows = [...latest.values()];
      const grouped = new Map<string, (GmbRankGridPoint & GmbRankObservation)[]>();
      if (rows.length) {
        const max = HISTORY_WEEKS * config.gridSize ** 2;
        const { data, error } = await supabase.from("gmb_rank_points")
          .select("scan_id,grid_row,grid_col,latitude,longitude,status,rank")
          .in("scan_id", rows.map((row) => row.id))
          .order("scan_id").order("grid_row").order("grid_col")
          .limit(max + 1).returns<(PointRow & { scan_id: string })[]>();
        if (error || !data || data.length > max) throw new Error("Weekly ranking points lookup failed.");
        for (const row of data) {
          const points = grouped.get(row.scan_id) ?? [];
          points.push(serializePoint(row));
          grouped.set(row.scan_id, points);
        }
      }
      const historyScans: GmbRankHistoryScan[] = rows.map((row) => ({
        ...serializeScan(row), targetPlaceId: row.target_place_id, points: grouped.get(row.id) ?? [],
      }));
      return reply({
        scanId: scan.id,
        weeks: buildGmbWeeklyRankHistory(historyScans, config, now.toISOString(), HISTORY_WEEKS),
      }, 200);
    }

    const { data: pointRows, error: pointError } = await supabase.from("gmb_rank_points")
      .select("grid_row,grid_col,latitude,longitude,status,rank").eq("scan_id", scan.id)
      .order("grid_row").order("grid_col").limit(scan.gridSize ** 2 + 1).returns<PointRow[]>();
    if (pointError || !pointRows || pointRows.length > scan.gridSize ** 2) throw new Error("Rank point lookup failed.");
    const points = pointRows.map(serializePoint);
    const summary = summarizeGmbRankGrid(scan.gridSize, scan.searchDepth, points);
    return reply({ scan: { ...scan, points }, summary }, 200);
  } catch {
    Sentry.captureException(new Error("GBP rank results request failed."));
    return reply({ error: "Unable to access rank results. Try again later." }, 503);
  }
}

export async function GET(request: Request) {
  return Sentry.withScope((scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    return handle(request);
  });
}
