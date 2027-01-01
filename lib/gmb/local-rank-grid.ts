export type GmbRankGridSize = 3 | 5 | 7;

export interface GmbRankGridInput {
  centerLat: number;
  centerLng: number;
  gridSize: GmbRankGridSize;
  spacingM: number;
}

export interface GmbRankGridPoint {
  gridRow: number;
  gridCol: number;
  latitude: number;
  longitude: number;
}

export type GmbRankObservation = {
  gridRow: number;
  gridCol: number;
} & (
  | { status: "ranked"; rank: number }
  | { status: "pending" | "not_found" | "error"; rank: null }
);

export interface GmbRankSummary {
  totalPoints: number;
  checkedPoints: number;
  rankedPoints: number;
  notFoundPoints: number;
  errorPoints: number;
  pendingPoints: number;
  coveragePercent: number;
  rankedPercent: number | null;
  top3Percent: number | null;
  top10Percent: number | null;
  averageRank: number | null;
  bestRank: number | null;
}

const EARTH_RADIUS_M = 6_371_008.8;

function validGridSize(value: number): value is GmbRankGridSize {
  return value === 3 || value === 5 || value === 7;
}

function assertGrid(input: GmbRankGridInput): void {
  if (!Number.isFinite(input.centerLat) || Math.abs(input.centerLat) > 85 ||
      !Number.isFinite(input.centerLng) || Math.abs(input.centerLng) > 180 ||
      !validGridSize(input.gridSize) || !Number.isInteger(input.spacingM) ||
      input.spacingM < 100 || input.spacingM > 5000) {
    throw new RangeError("Invalid local rank grid configuration.");
  }
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeLongitude(value: number): number {
  return ((value + 180) % 360 + 360) % 360 - 180;
}

function destination(
  latitude: number,
  longitude: number,
  northM: number,
  eastM: number,
): Pick<GmbRankGridPoint, "latitude" | "longitude"> {
  const phi = latitude * Math.PI / 180;
  const lambda = longitude * Math.PI / 180;
  const distance = Math.hypot(northM, eastM) / EARTH_RADIUS_M;
  const bearing = Math.atan2(eastM, northM);
  const sinPhi = Math.sin(phi) * Math.cos(distance) +
    Math.cos(phi) * Math.sin(distance) * Math.cos(bearing);
  const targetPhi = Math.asin(Math.max(-1, Math.min(1, sinPhi)));
  const targetLambda = lambda + Math.atan2(
    Math.sin(bearing) * Math.sin(distance) * Math.cos(phi),
    Math.cos(distance) - Math.sin(phi) * Math.sin(targetPhi),
  );

  return {
    latitude: round(targetPhi * 180 / Math.PI, 6),
    longitude: round(normalizeLongitude(targetLambda * 180 / Math.PI), 6),
  };
}

export function buildGmbRankGrid(input: GmbRankGridInput): GmbRankGridPoint[] {
  assertGrid(input);

  const half = (input.gridSize - 1) / 2;
  const points: GmbRankGridPoint[] = [];

  for (let gridRow = 0; gridRow < input.gridSize; gridRow += 1) {
    for (let gridCol = 0; gridCol < input.gridSize; gridCol += 1) {
      const northM = (half - gridRow) * input.spacingM;
      const eastM = (gridCol - half) * input.spacingM;
      points.push({
        gridRow,
        gridCol,
        ...destination(input.centerLat, input.centerLng, northM, eastM),
      });
    }
  }

  return points;
}

function percent(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : round(numerator * 100 / denominator, 1);
}

export function summarizeGmbRankGrid(
  gridSize: GmbRankGridSize,
  searchDepth: number,
  observations: readonly GmbRankObservation[],
): GmbRankSummary {
  if (!validGridSize(gridSize) || !Number.isInteger(searchDepth) ||
      searchDepth < 1 || searchDepth > 100 || !Array.isArray(observations) ||
      observations.length > gridSize ** 2) {
    throw new RangeError("Invalid local rank scan results.");
  }

  const seen = new Set<string>();
  const ranks: number[] = [];
  let notFoundPoints = 0;
  let errorPoints = 0;

  for (const point of observations) {
    if (!point || !Number.isInteger(point.gridRow) || !Number.isInteger(point.gridCol) ||
        point.gridRow < 0 || point.gridCol < 0 ||
        point.gridRow >= gridSize || point.gridCol >= gridSize) {
      throw new RangeError("Invalid local rank point coordinates.");
    }

    const pointKey = `${point.gridRow}:${point.gridCol}`;

    if (seen.has(pointKey)) {
      throw new RangeError("Duplicate local rank point.");
    }

    seen.add(pointKey);

    if (point.status === "ranked") {
      if (!Number.isInteger(point.rank) || point.rank < 1 || point.rank > searchDepth) {
        throw new RangeError("Invalid observed rank.");
      }
      ranks.push(point.rank);
    } else {
      if (point.rank !== null) {
        throw new RangeError("Unranked local rank points must not include a rank.");
      }
      if (point.status === "not_found") {
        notFoundPoints += 1;
      } else if (point.status === "error") {
        errorPoints += 1;
      } else if (point.status !== "pending") {
        throw new RangeError("Invalid local rank point status.");
      }
    }
  }

  const totalPoints = gridSize ** 2;
  const rankedPoints = ranks.length;
  const checkedPoints = rankedPoints + notFoundPoints;
  const pendingPoints = totalPoints - checkedPoints - errorPoints;

  return {
    totalPoints,
    checkedPoints,
    rankedPoints,
    notFoundPoints,
    errorPoints,
    pendingPoints,
    coveragePercent: percent(checkedPoints, totalPoints) ?? 0,
    rankedPercent: percent(rankedPoints, checkedPoints),
    top3Percent: searchDepth >= 3 ? percent(ranks.filter((rank) => rank <= 3).length, checkedPoints) : null,
    top10Percent: searchDepth >= 10 ? percent(ranks.filter((rank) => rank <= 10).length, checkedPoints) : null,
    averageRank: rankedPoints ? round(ranks.reduce((sum, rank) => sum + rank, 0) / rankedPoints, 2) : null,
    bestRank: rankedPoints ? Math.min(...ranks) : null,
  };
}
