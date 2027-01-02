"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { GmbRankHeatmap, type GmbRankHeatmapProps } from "@/components/gmb-rank-heatmap";
import { type GmbRankGridSize } from "@/lib/gmb/local-rank-grid";

type Keyword = { id: string; keyword: string; gridSize: GmbRankGridSize; spacingM: number };
type Scan = Omit<GmbRankHeatmapProps["scan"], "points">;
type Detail = GmbRankHeatmapProps["scan"];
type Week = {
  weekStart: string;
  scanId: string | null;
  visibility: number | null;
  top3: number | null;
  averageRank: number | null;
  visibilityChange: number | null;
  improved: number | null;
  declined: number | null;
};

type Competitor = {
  placeId: string;
  rankedPoints: number;
  visibility: number | null;
  top3: number | null;
  average: number | null;
  best: number | null;
};
type Comparison = { scanId: string; comparablePoints: number; totalPoints: number; depth: number; own: Competitor; competitors: Competitor[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const control = "min-h-11 w-full rounded-lg border bg-background px-3 py-2 text-sm disabled:opacity-60";
const button = "inline-flex min-h-11 items-center justify-center rounded-lg border bg-background px-4 py-2 text-sm font-medium disabled:opacity-50 hover:bg-muted";
const primary = "inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50";

class RequestError extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response.");
  return value as Record<string, unknown>;
}

function keywordRow(value: unknown): Keyword {
  const row = record(value);
  if (typeof row.id !== "string" || !UUID.test(row.id) || typeof row.keyword !== "string" ||
      row.keyword.length < 1 || row.keyword.length > 180 ||
      (row.gridSize !== 3 && row.gridSize !== 5 && row.gridSize !== 7) ||
      typeof row.spacingM !== "number" || !Number.isInteger(row.spacingM) ||
      row.spacingM < 100 || row.spacingM > 5000) throw new Error("Invalid keyword.");
  return { id: row.id, keyword: row.keyword, gridSize: row.gridSize, spacingM: row.spacingM };
}

function scanRow(value: unknown): Scan {
  const row = record(value);
  const keyword = keywordRow(row);
  if (typeof row.searchDepth !== "number" || !Number.isInteger(row.searchDepth) ||
      row.searchDepth < 1 || row.searchDepth > 100 ||
      (row.status !== "queued" && row.status !== "running" && row.status !== "completed" &&
        row.status !== "partial" && row.status !== "failed") ||
      typeof row.requestedAt !== "string" || !Number.isFinite(Date.parse(row.requestedAt))) {
    throw new Error("Invalid scan.");
  }
  return { ...keyword, searchDepth: row.searchDepth, status: row.status, requestedAt: row.requestedAt };
}

function detailRow(value: unknown): Detail {
  const row = record(value);
  const scan = scanRow(row);
  if (!Array.isArray(row.points) || row.points.length > scan.gridSize ** 2) throw new Error("Invalid rank points.");
  const points: Detail["points"] = row.points.map((point: unknown) => {
    const p = record(point);
    if (typeof p.gridRow !== "number" || typeof p.gridCol !== "number" ||
        typeof p.latitude !== "number" || typeof p.longitude !== "number" ||
        !Number.isFinite(p.latitude) || !Number.isFinite(p.longitude)) throw new Error("Invalid rank point.");
    const coords = { gridRow: p.gridRow, gridCol: p.gridCol, latitude: p.latitude, longitude: p.longitude };
    if (p.status === "ranked" && typeof p.rank === "number") return { ...coords, status: p.status, rank: p.rank };
    if ((p.status === "pending" || p.status === "not_found" || p.status === "error") && p.rank === null) {
      return { ...coords, status: p.status, rank: null };
    }
    throw new Error("Invalid rank observation.");
  });
  return { ...scan, points };
}

function metric(value: unknown, min: number, max: number): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error("Invalid rank history metric.");
  }
  return value;
}

function weekRow(value: unknown): Week {
  const row = record(value);
  if (typeof row.weekStart !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.weekStart) ||
      !Number.isFinite(Date.parse(row.weekStart)) ||
      (row.scanId !== null && (typeof row.scanId !== "string" || !UUID.test(row.scanId)))) {
    throw new Error("Invalid rank history week.");
  }
  if (row.summary === null) {
    if (row.scanId !== null || row.movement !== null) throw new Error("Invalid missing rank week.");
    return { weekStart: row.weekStart, scanId: null, visibility: null, top3: null, averageRank: null, visibilityChange: null, improved: null, declined: null };
  }
  if (!row.scanId) throw new Error("Invalid rank history reference.");
  const summary = record(row.summary);
  const movement = row.movement === null ? null : record(row.movement);
  return {
    weekStart: row.weekStart,
    scanId: row.scanId,
    visibility: metric(summary.rankedPercent, 0, 100),
    top3: metric(summary.top3Percent, 0, 100),
    averageRank: metric(summary.averageRank, 1, 100),
    visibilityChange: movement ? metric(movement.rankedPercentagePointChange, -100, 100) : null,
    improved: movement ? metric(movement.improvedPoints, 0, 49) : null,
    declined: movement ? metric(movement.declinedPoints, 0, 49) : null,
  };
}

function displayMetric(value: number | null, suffix = "") {
  return value === null ? "—" : value.toLocaleString(undefined, { maximumFractionDigits: 2 }) + suffix;
}

function RankHistory({ weeks }: { weeks: Week[] }) {
  return (
    <section aria-label="Weekly ranking history" className="min-w-0 rounded-xl border bg-card p-3 sm:p-5">
      <h3 className="font-semibold">12-week ranking trend</h3>
      <p className="mt-1 text-xs text-muted-foreground">Only completed scans with identical settings. Weeks start Monday (UTC). A missing week is not a zero rank.</p>
      <div className="mt-4 space-y-2">
        {weeks.map((week) => (
          <div key={week.weekStart} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(100px,1fr)_repeat(4,minmax(0,1fr))] sm:items-center">
            <div className="text-sm font-medium">{week.weekStart}</div>
            {week.scanId ? <>
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Visibility</p><p className="text-sm font-semibold tabular-nums">{displayMetric(week.visibility, "%")}</p><div className="mt-1 h-1.5 overflow-hidden rounded bg-muted"><div className="h-full bg-primary" style={{ width: (week.visibility ?? 0) + "%" }} /></div></div>
              <div><p className="text-xs text-muted-foreground">Top 3</p><p className="text-sm font-semibold tabular-nums">{displayMetric(week.top3, "%")}</p></div>
              <div><p className="text-xs text-muted-foreground">Average rank</p><p className="text-sm font-semibold tabular-nums">{displayMetric(week.averageRank)}</p></div>
              <div><p className="text-xs text-muted-foreground">Week change</p><p className="text-sm font-semibold tabular-nums">{week.visibilityChange !== null ? (week.visibilityChange > 0 ? "+" : "") + displayMetric(week.visibilityChange, " pp") : "—"}</p>{week.improved !== null && week.declined !== null && <p className="text-xs text-muted-foreground">{week.improved} up · {week.declined} down</p>}</div>
            </> : <p className="text-sm text-muted-foreground sm:col-span-4">No completed scan</p>}
          </div>
        ))}
      </div>
    </section>
  );
}

function competitorRow(value: unknown, points: number, depth: number): Competitor {
  const row = record(value);
  if (typeof row.placeId !== "string" || !/^[\x21-\x7e]{1,255}$/.test(row.placeId) ||
      typeof row.rankedPoints !== "number" || !Number.isInteger(row.rankedPoints) ||
      row.rankedPoints < 0 || row.rankedPoints > points) throw new Error("Invalid competitor row.");
  return {
    placeId: row.placeId, rankedPoints: row.rankedPoints,
    visibility: metric(row.visibilityPercent, 0, 100), top3: metric(row.top3Percent, 0, 100),
    average: metric(row.averageRank, 1, depth), best: metric(row.bestRank, 1, depth),
  };
}

function comparisonRow(scanId: string, value: unknown): Comparison {
  const row = record(value);
  if (typeof row.totalPoints !== "number" || ![9, 25, 49].includes(row.totalPoints) ||
      typeof row.comparablePoints !== "number" || !Number.isInteger(row.comparablePoints) ||
      row.comparablePoints < 0 || row.comparablePoints > row.totalPoints ||
      typeof row.searchDepth !== "number" || !Number.isInteger(row.searchDepth) ||
      row.searchDepth < 1 || row.searchDepth > 100 ||
      !Array.isArray(row.competitors) || row.competitors.length > 5) throw new Error("Invalid competitor comparison.");
  const own = competitorRow(row.ownBusiness, row.comparablePoints, row.searchDepth);
  const competitors = row.competitors.map((item: unknown) => competitorRow(item, row.comparablePoints as number, row.searchDepth as number));
  if (new Set([own, ...competitors].map((item) => item.placeId)).size !== competitors.length + 1) {
    throw new Error("Duplicate competitor.");
  }
  return { scanId, totalPoints: row.totalPoints, comparablePoints: row.comparablePoints, depth: row.searchDepth, own, competitors };
}

function CompetitorComparison({ comparison }: { comparison: Comparison }) {
  return (
    <section className="min-w-0 rounded-xl border bg-card p-3 sm:p-5" aria-label="Competitor comparison">
      <h3 className="font-semibold">Competitor comparison</h3>
      <p className="mt-1 text-xs text-muted-foreground">{comparison.comparablePoints} of {comparison.totalPoints} grid points have comparable search results (top {comparison.depth}).</p>
      {comparison.comparablePoints === 0 ? <p className="mt-3 rounded-lg bg-muted p-3 text-sm">No comparable competitor data was saved for this scan. A new supported scan is needed.</p> : <>
        {comparison.comparablePoints < comparison.totalPoints && <p className="mt-2 text-xs text-muted-foreground">Partial coverage: these percentages apply only to comparable points.</p>}
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[37rem] text-left text-sm">
            <thead className="text-xs text-muted-foreground"><tr><th className="p-2">Business</th><th className="p-2">Visibility</th><th className="p-2">Top 3</th><th className="p-2">Average rank</th><th className="p-2">Best rank</th></tr></thead>
            <tbody>{[comparison.own, ...comparison.competitors].map((item, i) => (
              <tr key={item.placeId} className={i === 0 ? "border-t bg-muted/50" : "border-t"}>
                <th scope="row" className="max-w-48 p-2 font-medium">{i === 0 ? "Your business" : "Competitor " + i}<span className="block break-all text-xs font-normal text-muted-foreground">{item.placeId}</span></th>
                <td className="p-2 tabular-nums">{displayMetric(item.visibility, "%")}<span className="block text-xs text-muted-foreground">{item.rankedPoints} points</span></td>
                <td className="p-2 tabular-nums">{displayMetric(item.top3, "%")}</td>
                <td className="p-2 tabular-nums">{displayMetric(item.average)}</td>
                <td className="p-2 tabular-nums">{displayMetric(item.best)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        {comparison.competitors.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No other businesses were observed in comparable results.</p>}
        <p className="mt-2 text-xs text-muted-foreground">Businesses are identified by observed place ID. Names, ratings, reviews, photos and posting activity are not available from saved rank data.</p>
      </>}
    </section>
  );
}

async function request(url: string, signal: AbortSignal, body?: Record<string, unknown>) {
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  const data: unknown = await response.json();
  const result = record(data);
  if (!response.ok) throw new RequestError(typeof result.error === "string" && result.error.length <= 240
    ? result.error : "Ranking request failed. Try again.");
  return result;
}

export function GmbRankTracker({ locationName }: { locationName: string }) {
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState("");
  const [scans, setScans] = useState<Scan[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [history, setHistory] = useState<{ scanId: string; weeks: Week[] } | null>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [term, setTerm] = useState("");
  const [latitude, setLatitude] = useState("");
  const [longitude, setLongitude] = useState("");
  const [gridSize, setGridSize] = useState<GmbRankGridSize>(3);
  const [spacing, setSpacing] = useState("1000");
  const [country, setCountry] = useState("IN");
  const [language, setLanguage] = useState("en");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const inflight = useRef<AbortController | null>(null);
  const retry = useRef<{ keywordId: string; requestKey: string } | null>(null);

  useEffect(() => () => inflight.current?.abort(), []);

  async function run(task: (signal: AbortSignal) => Promise<void>) {
    if (inflight.current) return;
    const controller = new AbortController();
    inflight.current = controller;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await task(controller.signal);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof RequestError) setError(failure.message);
      else {
        Sentry.captureException(new Error("Local rank tracker request failed."));
        setError("Unable to load ranking data. Try again.");
      }
    } finally {
      if (inflight.current === controller) {
        inflight.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }

  function resultsUrl(keywordId: string, scanId?: string) {
    return "/api/gmb/rank/results?" + new URLSearchParams({
      locationName, keywordId, ...(scanId ? { scanId } : {}),
    }).toString();
  }

  async function loadKeywords(signal: AbortSignal) {
    const data = await request("/api/gmb/rank/keywords", signal, { action: "list", locationName });
    if (!Array.isArray(data.keywords) || data.keywords.length > 50) throw new Error("Invalid keyword list.");
    setKeywords(data.keywords.map(keywordRow));
    setLoaded(true);
  }

  async function loadScans(keywordId: string, signal: AbortSignal) {
    const data = await request(resultsUrl(keywordId), signal);
    if (!Array.isArray(data.scans) || data.scans.length > 20 || typeof data.hasMore !== "boolean") {
      throw new Error("Invalid scan list.");
    }
    setScans(data.scans.map(scanRow));
    setHasMore(data.hasMore);
  }

  async function loadDetail(keywordId: string, scanId: string, signal: AbortSignal) {
    const data = await request(resultsUrl(keywordId, scanId), signal);
    const scan = detailRow(data.scan);
    if (scan.id !== scanId) throw new Error("Unexpected scan.");
    setDetail(scan);
    setHistory(null);
    setComparison(null);
  }

  async function loadHistory(keywordId: string, scanId: string, signal: AbortSignal) {
    const data = await request(resultsUrl(keywordId, scanId) + "&history=1", signal);
    if (data.scanId !== scanId || !Array.isArray(data.weeks) || data.weeks.length !== 12) {
      throw new Error("Invalid ranking history.");
    }
    const weeks = data.weeks.map(weekRow);
    if (new Set(weeks.map((week) => week.weekStart)).size !== 12) throw new Error("Duplicate history week.");
    setHistory({ scanId, weeks });
  }

  async function loadComparison(keywordId: string, scanId: string, signal: AbortSignal) {
    const data = await request(resultsUrl(keywordId, scanId) + "&comparison=1", signal);
    if (data.scanId !== scanId) throw new Error("Unexpected comparison scan.");
    setComparison(comparisonRow(scanId, data.comparison));
  }

  function createKeyword(event: FormEvent) {
    event.preventDefault();
    const centerLat = Number(latitude);
    const centerLng = Number(longitude);
    const spacingM = Number(spacing);
    if (!term.trim() || !latitude.trim() || !longitude.trim() ||
        !Number.isFinite(centerLat) || Math.abs(centerLat) > 85 ||
        !Number.isFinite(centerLng) || Math.abs(centerLng) > 180 ||
        !Number.isInteger(spacingM) || spacingM < 100 || spacingM > 5000 ||
        !/^[A-Z]{2}$/.test(country) || !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(language)) {
      setError("Enter a valid keyword, coordinates, spacing, country and language.");
      return;
    }
    void run(async (signal) => {
      const data = await request("/api/gmb/rank/keywords", signal, {
        action: "create", locationName, keyword: term.trim(), centerLat, centerLng, gridSize, spacingM,
        countryCode: country, languageCode: language,
      });
      const keyword = keywordRow(data.keyword);
      setKeywords((current) => [keyword, ...current.filter((item) => item.id !== keyword.id)]);
      setLoaded(true);
      setSelected(keyword.id);
      setScans([]);
      setDetail(null);
      setHistory(null);
    setComparison(null);
      setTerm("");
      setMessage("Keyword saved. No ranking requests were sent.");
      await loadScans(keyword.id, signal);
    });
  }

  function queueScan() {
    if (!selected) return;
    const keywordId = selected;
    void run(async (signal) => {
      const pending = retry.current?.keywordId === keywordId ? retry.current
        : { keywordId, requestKey: crypto.randomUUID() };
      retry.current = pending;
      const data = await request("/api/gmb/rank/scans", signal, {
        locationName, keywordId, requestKey: pending.requestKey,
      });
      if (typeof data.scanId !== "string" || !UUID.test(data.scanId) ||
          (data.outcome !== "queued" && data.outcome !== "existing" && data.outcome !== "active")) {
        throw new Error("Invalid scan request.");
      }
      retry.current = null;
      setMessage(data.outcome === "queued" ? "Scan queued. Refresh results to check progress." : "Existing scan found.");
      await loadScans(keywordId, signal);
      await loadDetail(keywordId, data.scanId, signal);
    });
  }

  const keyword = keywords.find((item) => item.id === selected);
  const activeScan = scans.some((scan) => scan.status === "queued" || scan.status === "running");

  return (
    <section className="min-w-0 space-y-4 rounded-xl border bg-card p-3 sm:p-6" aria-label="Local rank tracker" aria-busy={busy}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Local rank tracker</h2>
          <p className="mt-1 text-sm text-muted-foreground">Track search positions across an area and compare saved scans.</p>
        </div>
        <button type="button" className={button} disabled={busy} onClick={() => void run(loadKeywords)}>
          {loaded ? "Refresh keywords" : "Load keywords"}
        </button>
      </div>
      <form onSubmit={createKeyword} className="space-y-3 rounded-lg border p-3 sm:p-4">
        <h3 className="font-medium">Add a search keyword</h3>
        <label className="block text-sm">Keyword
          <input className={control} value={term} onChange={(e) => setTerm(e.target.value)} maxLength={180} required disabled={busy} placeholder="e.g. dentist near me" />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">Center latitude
            <input className={control} type="number" step="any" min="-85" max="85" required value={latitude} onChange={(e) => setLatitude(e.target.value)} disabled={busy} />
          </label>
          <label className="text-sm">Center longitude
            <input className={control} type="number" step="any" min="-180" max="180" required value={longitude} onChange={(e) => setLongitude(e.target.value)} disabled={busy} />
          </label>
          <label className="text-sm">Grid size
            <select className={control} value={gridSize} onChange={(e) => setGridSize(Number(e.target.value) as GmbRankGridSize)} disabled={busy}>
              <option value={3}>3 × 3 (9 points)</option><option value={5}>5 × 5 (25 points)</option><option value={7}>7 × 7 (49 points)</option>
            </select>
          </label>
          <label className="text-sm">Point spacing (metres)
            <input className={control} type="number" min="100" max="5000" step="1" required value={spacing} onChange={(e) => setSpacing(e.target.value)} disabled={busy} />
          </label>
          <label className="text-sm">Country code
            <input className={control} maxLength={2} pattern="[A-Z]{2}" required value={country} onChange={(e) => setCountry(e.target.value.toUpperCase())} disabled={busy} />
          </label>
          <label className="text-sm">Language code
            <input className={control} maxLength={6} required value={language} onChange={(e) => setLanguage(e.target.value)} disabled={busy} />
          </label>
        </div>
        <p className="text-xs text-muted-foreground">Enter the coordinates of your business or target area. Saving a keyword does not use your scan quota.</p>
        <button className={primary} type="submit" disabled={busy}>Save keyword</button>
      </form>
      {loaded && keywords.length === 0 && <p className="text-sm text-muted-foreground">No saved keywords yet.</p>}
      {keywords.length > 0 && (
        <div className="space-y-3 rounded-lg border p-3 sm:p-4">
          <label className="block text-sm">Saved keyword
            <select className={control} value={selected} disabled={busy} onChange={(e) => {
              const id = e.target.value;
              setSelected(id); setScans([]); setDetail(null); setHistory(null); setComparison(null); setHasMore(false);
              if (id) void run((signal) => loadScans(id, signal));
            }}>
              <option value="">Choose a keyword</option>
              {keywords.map((item) => <option key={item.id} value={item.id}>{item.keyword}</option>)}
            </select>
          </label>
          {keyword && <>
            <p className="text-sm text-muted-foreground">Each new scan reserves {keyword.gridSize ** 2} search requests. No scan runs automatically.</p>
            <div className="flex flex-wrap gap-2">
              <button className={primary} type="button" disabled={busy || activeScan} onClick={queueScan}>Run {keyword.gridSize ** 2}-point scan</button>
              <button className={button} type="button" disabled={busy} onClick={() => void run(async (signal) => {
                await loadScans(keyword.id, signal);
                if (detail) await loadDetail(keyword.id, detail.id, signal);
              })}>Refresh results</button>
            </div>
            {scans.length > 0 ? <div className="space-y-2">
              <h3 className="font-medium">Saved scans</h3>
              {scans.map((scan) => (
                <button type="button" key={scan.id} disabled={busy} className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-left text-sm hover:bg-muted disabled:opacity-60"
                  onClick={() => void run((signal) => loadDetail(keyword.id, scan.id, signal))}>
                  <span>{new Date(scan.requestedAt).toLocaleString()}</span><span className="capitalize">{scan.status}</span>
                </button>
              ))}
              {hasMore && <p className="text-xs text-muted-foreground">Showing the 20 latest scans.</p>}
            </div> : <p className="text-sm text-muted-foreground">No scans saved for this keyword.</p>}
          </>}
        </div>
      )}
      {error && <p role="alert" className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      {message && <p role="status" className="rounded-md bg-muted p-3 text-sm">{message}</p>}
      {busy && <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      {detail && <>
        <GmbRankHeatmap scan={detail} />
        <button type="button" className={button} disabled={busy || !keyword} onClick={() => keyword && void run((signal) => loadHistory(keyword.id, detail.id, signal))}>
          {history?.scanId === detail.id ? "Refresh 12-week trend" : "View 12-week ranking trend"}
        </button>
        {history?.scanId === detail.id && <RankHistory weeks={history.weeks} />}
        {(detail.status === "completed" || detail.status === "partial") && <button type="button" className={button} disabled={busy || !keyword} onClick={() => keyword && void run((signal) => loadComparison(keyword.id, detail.id, signal))}>
          {comparison?.scanId === detail.id ? "Refresh competitor comparison" : "Compare competitors"}
        </button>}
        {comparison?.scanId === detail.id && <CompetitorComparison comparison={comparison} />}
      </>}
    </section>
  );
}
