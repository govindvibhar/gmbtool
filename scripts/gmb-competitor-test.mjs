import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const root = await mkdtemp(join(tmpdir(), "rankpulse-competitor-"));
try {
  for (const name of ["local-rank-provider", "local-rank-parser", "competitor-comparison"]) {
    const source = (await readFile(new URL("../lib/gmb/" + name + ".ts", import.meta.url), "utf8"))
      .replace('import "server-only";', "")
      .replace('import * as Sentry from "@sentry/nextjs";', "const Sentry = { captureException() {} };")
      .replaceAll(/from "(\.\/[^"]+)"/g, 'from "$1.mjs"');
    await writeFile(join(root, name + ".mjs"), ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText);
  }
  const parser = await import(pathToFileURL(join(root, "local-rank-parser.mjs")));
  const { compareGmbCompetitors } = await import(pathToFileURL(join(root, "competitor-comparison.mjs")));
  const results = (ids, coverage = "complete") => ({
    coverage, organicResults: ids.map((placeId, index) => ({ placeId, organicRank: index + 1, raw: "must not be retained" })),
  });
  const point = (gridRow, gridCol, ids, coverage) => ({ gridRow, gridCol, status: "checked", results: results(ids, coverage) });
  await test("normalization strips raw fields and preserves verified rank results", () => {
    const interpret = parser.createGmbRankInterpreter(payload => payload);
    const output = interpret({ provider: "bright_data_serp", receivedAt: "2027-01-02T10:00:00Z", payload: results(["rival", "own"]) }, "own", 3);
    assert.equal(output.rank, 2);
    assert.deepEqual(output.normalizedResults.organicResults, [{ placeId: "rival", organicRank: 1 }, { placeId: "own", organicRank: 2 }]);
    assert.throws(() => parser.parseNormalizedGmbRankResults(results(["own", "own"])));
  });
  await test("comparison excludes incomplete prefix and missing points from denominator", () => {
    const result = compareGmbCompetitors({ targetPlaceId: "own", gridSize: 3, searchDepth: 3, points: [
      point(0, 0, ["rival", "own", "other"]),
      point(0, 1, ["rival", "other"]),
      point(0, 2, ["own"], "prefix"),
      { gridRow: 1, gridCol: 0, status: "error", results: null },
    ] });
    assert.equal(result.comparablePoints, 2);
    assert.equal(result.ownBusiness.visibilityPercent, 50);
    assert.equal(result.ownBusiness.averageRank, 2);
    assert.equal(result.competitors[0].placeId, "rival");
    assert.equal(result.competitors[0].visibilityPercent, 100);
    assert.equal(result.competitors[0].metadata, null);
  });
  await test("missing data is unknown, not zero visibility; duplicates rejected", () => {
    const config = { targetPlaceId: "own", gridSize: 3, searchDepth: 3 };
    const empty = compareGmbCompetitors({ ...config, points: [] });
    assert.equal(empty.ownBusiness.visibilityPercent, null);
    assert.deepEqual(empty.competitors, []);
    assert.throws(() => compareGmbCompetitors({ ...config, points: [point(0,0,["own"]), point(0,0,["rival"])] }));
  });
} finally {
  await rm(root, { recursive: true, force: true });
}
