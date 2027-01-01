"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect, useId, useMemo, useState } from "react";
import {
  summarizeGmbRankGrid,
  type GmbRankGridPoint,
  type GmbRankGridSize,
  type GmbRankObservation,
} from "@/lib/gmb/local-rank-grid";

export type GmbRankHeatmapPoint = GmbRankGridPoint & GmbRankObservation;

export interface GmbRankHeatmapProps {
  scan: {
    id: string;
    keyword: string;
    gridSize: GmbRankGridSize;
    spacingM: number;
    searchDepth: number;
    status: "queued" | "running" | "completed" | "partial" | "failed";
    requestedAt: string;
    points: readonly GmbRankHeatmapPoint[];
  };
}

type HeatmapCell = {
  gridRow: number;
  gridCol: number;
  latitude: number | null;
  longitude: number | null;
  observation: GmbRankObservation;
};

const tones = {
  top3: "border-emerald-700 bg-emerald-100 text-emerald-950",
  top10: "border-lime-600 bg-lime-100 text-lime-950",
  lower: "border-amber-600 bg-amber-100 text-amber-950",
  notFound: "border-rose-600 bg-rose-100 text-rose-950",
  pending: "border-slate-300 bg-slate-100 text-slate-700",
  error: "border-violet-600 bg-violet-100 text-violet-950",
} as const;

const scanLabels: Record<GmbRankHeatmapProps["scan"]["status"], string> = {
  queued: "Queued",
  running: "Scanning",
  completed: "Complete",
  partial: "Partial results",
  failed: "Scan failed",
};

function presentation(point: GmbRankObservation, depth: number) {
  if (point.status === "ranked") {
    return {
      value: String(point.rank),
      label: `Rank ${point.rank}`,
      tone: point.rank <= 3 ? tones.top3 : point.rank <= 10 ? tones.top10 : tones.lower,
    };
  }
  if (point.status === "not_found") return { value: "NF", label: `Not found in top ${depth}`, tone: tones.notFound };
  if (point.status === "error") return { value: "!", label: "Scan error", tone: tones.error };
  return { value: "–", label: "Not checked", tone: tones.pending };
}

function metric(value: number | null, suffix = ""): string {
  return value === null ? "—" : `${value}${suffix}`;
}

function buildModel(scan: GmbRankHeatmapProps["scan"]) {
  try {
    if (!Number.isInteger(scan.spacingM) || scan.spacingM < 100 || scan.spacingM > 5000 ||
        !Number.isFinite(Date.parse(scan.requestedAt))) {
      throw new RangeError("Invalid heatmap metadata.");
    }

    const summary = summarizeGmbRankGrid(scan.gridSize, scan.searchDepth, scan.points);
    const indexed = new Map<string, GmbRankHeatmapPoint>();

    for (const point of scan.points) {
      if (!Number.isFinite(point.latitude) || Math.abs(point.latitude) > 90 ||
          !Number.isFinite(point.longitude) || Math.abs(point.longitude) > 180) {
        throw new RangeError("Invalid heatmap coordinates.");
      }
      indexed.set(`${point.gridRow}:${point.gridCol}`, point);
    }

    const cells: HeatmapCell[] = Array.from({ length: scan.gridSize ** 2 }, (_, index) => {
      const gridRow = Math.floor(index / scan.gridSize);
      const gridCol = index % scan.gridSize;
      const point = indexed.get(`${gridRow}:${gridCol}`);
      return {
        gridRow,
        gridCol,
        latitude: point?.latitude ?? null,
        longitude: point?.longitude ?? null,
        observation: point ?? { gridRow, gridCol, status: "pending", rank: null },
      };
    });

    return { summary, cells };
  } catch {
    return null;
  }
}

export function GmbRankHeatmap({ scan }: GmbRankHeatmapProps) {
  const headingId = useId();
  const [selection, setSelection] = useState<{ scanId: string; index: number } | null>(null);
  const model = useMemo(() => buildModel(scan), [scan]);

  useEffect(() => {
    if (!model) Sentry.captureException(new Error("Invalid local rank heatmap data."));
  }, [model]);

  if (!model) {
    return (
      <section className="rounded-xl border bg-card p-4 sm:p-6" aria-labelledby={headingId}>
        <h2 id={headingId} className="font-semibold">Local ranking heatmap</h2>
        <p role="alert" className="mt-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
          Ranking data could not be displayed. Refresh the report or run a new scan.
        </p>
      </section>
    );
  }

  const { cells, summary } = model;
  const selectedIndex = selection?.scanId === scan.id && cells[selection.index]
    ? selection.index : Math.floor(cells.length / 2);
  const selected = cells[selectedIndex];
  const selectedStyle = presentation(selected.observation, scan.searchDepth);
  const legend = [
    { label: scan.searchDepth === 1 ? "1" : `1–${Math.min(3, scan.searchDepth)}`, tone: tones.top3 },
    ...(scan.searchDepth >= 4 ? [{ label: scan.searchDepth === 4 ? "4" : `4–${Math.min(10, scan.searchDepth)}`, tone: tones.top10 }] : []),
    ...(scan.searchDepth >= 11 ? [{ label: scan.searchDepth === 11 ? "11" : `11–${scan.searchDepth}`, tone: tones.lower }] : []),
    { label: "Not found", tone: tones.notFound },
    { label: "Not checked", tone: tones.pending },
    { label: "Error", tone: tones.error },
  ];

  return (
    <section className="min-w-0 rounded-xl border bg-card p-3 sm:p-6" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id={headingId} className="text-lg font-semibold">Local ranking heatmap</h2>
          <p className="mt-1 break-words text-sm font-medium">{scan.keyword}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {scan.gridSize} × {scan.gridSize} grid · {scan.spacingM / 1000} km spacing · Top {scan.searchDepth}
          </p>
        </div>
        <span className="rounded-md border bg-muted px-2.5 py-1 text-xs font-medium">
          {scanLabels[scan.status]}
        </span>
      </div>

      <dl className="my-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          ["Average rank", metric(summary.averageRank)],
          ["Top 3", metric(summary.top3Percent, "%")],
          ["Ranked points", `${summary.rankedPoints}/${summary.totalPoints}`],
          ["Coverage", metric(summary.coveragePercent, "%")],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0 rounded-lg border bg-background p-3">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(180px,0.6fr)]">
        <div className="min-w-0">
          <p className="mb-2 text-xs text-muted-foreground">North ↑ · Select a grid point</p>
          <div
            className="grid gap-1 rounded-xl border bg-background p-1.5 sm:gap-2 sm:p-3"
            style={{ gridTemplateColumns: `repeat(${scan.gridSize}, minmax(0, 1fr))` }}
          >
            {cells.map((cell, index) => {
              const display = presentation(cell.observation, scan.searchDepth);
              const active = index === selectedIndex;
              return (
                <button
                  key={`${cell.gridRow}:${cell.gridCol}`}
                  type="button"
                  aria-pressed={active}
                  aria-label={`Row ${cell.gridRow + 1}, column ${cell.gridCol + 1}: ${display.label}`}
                  onClick={() => setSelection({ scanId: scan.id, index })}
                  className={`flex aspect-square min-h-8 min-w-0 items-center justify-center rounded-md border text-xs font-bold tabular-nums transition hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-1 sm:min-h-11 sm:text-base ${display.tone} ${active ? "ring-2 ring-primary ring-offset-1" : ""}`}
                >
                  {display.value}
                </button>
              );
            })}
          </div>
          <ul className="mt-3 flex flex-wrap gap-x-3 gap-y-2 text-xs text-muted-foreground">
            {legend.map(({ label, tone }) => (
              <li key={label} className="flex items-center gap-1.5">
                <span aria-hidden="true" className={`size-3.5 rounded-sm border ${tone}`} />
                {label}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">Grid of sampled coordinates, not a street map.</p>
        </div>

        <div aria-live="polite" className="rounded-xl border bg-background p-3 sm:p-4">
          <h3 className="text-sm font-semibold">Selected point</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            Row {selected.gridRow + 1}, column {selected.gridCol + 1}
          </p>
          <p className={`mt-3 inline-flex rounded-md border px-3 py-2 text-sm font-semibold ${selectedStyle.tone}`}>
            {selectedStyle.label}
          </p>
          <dl className="mt-4 space-y-2 text-xs">
            <div className="flex flex-wrap justify-between gap-1">
              <dt className="text-muted-foreground">Latitude</dt>
              <dd className="font-medium tabular-nums">{selected.latitude === null ? "—" : selected.latitude.toFixed(6)}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-1">
              <dt className="text-muted-foreground">Longitude</dt>
              <dd className="font-medium tabular-nums">{selected.longitude === null ? "—" : selected.longitude.toFixed(6)}</dd>
            </div>
            <div className="border-t pt-3">
              <dt className="text-muted-foreground">Scan requested</dt>
              <dd className="mt-1 font-medium">{new Date(scan.requestedAt).toISOString().replace("T", " ").slice(0, 16)} UTC</dd>
            </div>
          </dl>
          <div className="mt-4 border-t pt-3 text-xs text-muted-foreground">
            {summary.notFoundPoints} not found · {summary.pendingPoints} not checked · {summary.errorPoints} errors
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Average rank uses ranked points only. Top 3 uses successfully checked points.
          </p>
        </div>
      </div>
    </section>
  );
}
