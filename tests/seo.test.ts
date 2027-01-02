import assert from "node:assert/strict";
import test from "node:test";
import { auditSeo } from "../lib/audit/seo";
import type { CrawlResult, CrawledPage } from "../lib/crawler/crawl";
import type { CrawlPageData } from "../lib/crawler/extract";

const url = "https://shop.example.com/";
const capture: CrawlPageData = {
  url,
  title: "Local shop",
  metaDescription: "Find products and opening hours for our local shop.",
  metaRobots: null,
  googlebot: null,
  viewport: "width=device-width, initial-scale=1",
  author: null,
  language: "en",
  canonical: url,
  headings: [{ level: 1, text: "Local shop", followingText: "Products available in store." }],
  h1Count: 1,
  h2Count: 0,
  images: [],
  imageCount: 0,
  missingAltCount: 0,
  emptyAltCount: 0,
  links: [],
  linkCount: 0,
  schema: [],
  microdataTypes: [],
  openGraphTitle: null,
  openGraphDescription: null,
  text: "Local shop products available in store.",
  wordCount: 6,
};

function page(data: CrawlPageData | null, requestedUrl = url, status = 200): CrawledPage {
  return { requestedUrl, finalUrl: requestedUrl, status, elapsedMs: 20, data, error: data ? null : "Not found" };
}

function result(pages: CrawledPage[]): CrawlResult {
  return { startUrl: url, startedAt: "2027-01-01T00:00:00Z", finishedAt: "2027-01-01T00:00:01Z", pages };
}

test("valid scanned pages earn a bounded score and unscanned pages remain unscored", () => {
  const seo = auditSeo(result([page(capture), page(null, url + "missing", 404)]));
  assert.equal(seo.score, 100);
  assert.equal(seo.scoredPages, 1);
  assert.equal(seo.attemptedPages, 2);
  assert.equal(seo.pages[1].score, null);
  assert.ok(seo.issues.some((issue) => issue.type === "page_not_scanned"));
  assert.equal(auditSeo(result([page(null, url, 404)])).score, null);
});

test("real indexability, heading and image issues affect the score with evidence", () => {
  const seo = auditSeo(result([page({
    ...capture,
    title: "",
    metaRobots: "noindex",
    h1Count: 0,
    headings: [],
    imageCount: 2,
    missingAltCount: 1,
  })]));
  assert.ok(seo.score !== null && seo.score >= 0 && seo.score < 100);
  for (const type of ["missing_title", "noindex", "missing_h1", "missing_image_alt"]) {
    assert.ok(seo.issues.some((issue) => issue.type === type && issue.evidence.length > 0), type);
  }
});

test("duplicate scanned pages are counted as issues only for distinct URLs", () => {
  const seo = auditSeo(result([page(capture), page({ ...capture, url: url + "about" }, url + "about")]));
  assert.ok(seo.issues.some((issue) => issue.type === "duplicate_title"));
  assert.ok(seo.issues.some((issue) => issue.type === "duplicate_meta_description"));
  const repeated = auditSeo(result([page(capture), page(capture)]));
  assert.equal(repeated.scoredPages, 1);
  assert.ok(!repeated.issues.some((issue) => issue.type === "duplicate_title"));
});
