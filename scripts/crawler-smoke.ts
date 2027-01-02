import assert from "node:assert/strict";
import { crawlWebsite } from "../lib/crawler/crawl";
import { auditSeo } from "../lib/audit/seo";

async function main() {
  const result = await crawlWebsite("https://example.com/");
  const scanned = result.pages.filter(page => page.data !== null);
  assert.ok(scanned.length >= 1, "Chromium must extract at least one public HTML page.");
  assert.ok(scanned.some(page => page.data?.title.includes("Example Domain")), "Fixture title must be extracted.");
  assert.ok(result.pages.length <= 10);
  const seo = auditSeo(result);
  assert.ok(typeof seo.score === "number" && seo.score >= 0 && seo.score <= 100, "SEO audit must produce a valid score.");
  console.log(JSON.stringify({ scanned: scanned.length, seoScore: seo.score }));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
