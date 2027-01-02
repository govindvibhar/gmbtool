import type { CrawlResult, CrawledPage } from "../crawler/crawl";

export type IssueSeverity = "critical" | "high" | "medium" | "low";

export interface SeoIssue {
  severity: IssueSeverity;
  type: string;
  fix: string;
  evidence: string;
  url: string;
}

export interface SeoPageAudit {
  url: string;
  score: number | null;
  issues: SeoIssue[];
}

export interface SeoAudit {
  version: 1;
  score: number | null;
  attemptedPages: number;
  scoredPages: number;
  pages: SeoPageAudit[];
  issues: SeoIssue[];
}

type DuplicateCounts = {
  titles: Map<string, Set<string>>;
  descriptions: Map<string, Set<string>>;
};

function normalized(value: string | null): string {
  return (value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function noindex(value: string | null): boolean {
  return /(?:^|[\s,])(?:noindex|none)(?:$|[\s,])/i.test(value ?? "");
}

function urlOf(page: CrawledPage): string {
  return page.data?.url ?? page.finalUrl ?? page.requestedUrl;
}

function addDuplicate(
  map: Map<string, Set<string>>,
  value: string | null,
  url: string,
): void {
  const key = normalized(value);
  if (!key) return;
  const urls = map.get(key) ?? new Set<string>();
  urls.add(url);
  map.set(key, urls);
}

function duplicates(result: CrawlResult): DuplicateCounts {
  const titles = new Map<string, Set<string>>();
  const descriptions = new Map<string, Set<string>>();
  for (const page of result.pages) {
    const data = page.data;
    if (!data || page.rendering === "partial" || noindex(data.metaRobots) || noindex(data.googlebot)) continue;
    addDuplicate(titles, data.title, data.url);
    addDuplicate(descriptions, data.metaDescription, data.url);
  }
  return { titles, descriptions };
}

function auditPage(page: CrawledPage, counts: DuplicateCounts): SeoPageAudit {
  const url = urlOf(page);
  const issues: SeoIssue[] = [];
  let earned = 0;
  let possible = 0;

  const issue = (
    severity: IssueSeverity,
    type: string,
    fix: string,
    evidence: string,
  ): void => {
    issues.push({ severity, type, fix, evidence, url });
  };

  const check = (
    passed: boolean,
    weight: number,
    severity: IssueSeverity,
    type: string,
    fix: string,
    evidence: string,
  ): void => {
    possible += weight;
    if (passed) earned += weight;
    else issue(severity, type, fix, evidence);
  };

  const data = page.data;
  if (page.rendering === "partial") return { url, score: null, issues };
  if (!data) {
    issue(
      page.status === 404 || page.status === 410 ? "high" : "medium",
      "page_not_scanned",
      "Review the response and crawling restrictions. Repair missing pages or access errors if the page is intended to be public.",
      page.status ? `HTTP ${page.status}` : "No page content was collected.",
    );
    return { url, score: null, issues };
  }

  const indexable = !noindex(data.metaRobots) && !noindex(data.googlebot);
  const title = normalized(data.title);
  const description = normalized(data.metaDescription);

  check(indexable, 20, "critical", "noindex",
    "Check whether this page should be indexed. Remove noindex only if indexing is intended.",
    "A robots meta directive requests no indexing.");

  check(Boolean(title), 15, "high", "missing_title",
    "Write a unique, descriptive title that matches the page content.",
    "The HTML title is empty.");

  if (title.length > 65) {
    issue("low", "long_title", "Consider a concise title with important information near the beginning.",
      `Title contains ${title.length} characters; search display width can vary.`);
  }

  check(Boolean(description), 10, "medium", "missing_meta_description",
    "Write a useful, unique meta description summarizing the page.",
    "No non-empty meta description was found.");

  if (description.length > 160) {
    issue("low", "long_meta_description", "Consider a concise description with the most useful information first.",
      `Description contains ${description.length} characters; snippets may be rewritten or truncated.`);
  }

  check(data.h1Count > 0 && data.headings.some((h) => h.level === 1 && Boolean(normalized(h.text))),
    12, "high", "missing_h1", "Add a descriptive main heading that identifies the page topic.",
    "No non-empty H1 was found in the captured headings.");

  if (data.h1Count > 1) {
    issue("low", "multiple_h1", "Review heading hierarchy and ensure the page has a clear main topic.",
      `${data.h1Count} H1 elements found; multiple H1 elements are not automatically an SEO error.`);
  }

  check(Boolean(data.viewport?.trim()), 10, "medium", "missing_viewport",
    "Set a responsive viewport and verify the layout on small screens.",
    "No non-empty viewport meta tag was found.");

  check(Boolean(data.language?.trim()), 5, "low", "missing_language",
    "Declare the page language with the HTML lang attribute.",
    "No HTML language was found.");

  check(url.startsWith("https://"), 10, "high", "insecure_url",
    "Serve the page over HTTPS and redirect HTTP visitors to HTTPS.",
    "The captured page URL does not use HTTPS.");

  if (data.imageCount > 0) {
    const missing = Math.max(0, Math.min(data.imageCount, data.missingAltCount));
    possible += 8;
    earned += 8 * (1 - missing / data.imageCount);
    if (missing > 0) {
      issue("medium", "missing_image_alt", "Add descriptive alt text for informative images and empty alt text for decorative images.",
        `${missing} of ${data.imageCount} images lack an alt attribute.`);
    }
  }

  if (!data.canonical && indexable) {
    issue("low", "missing_canonical", "Consider a canonical URL where duplicate or alternate URLs exist.",
      "No usable canonical link was detected.");
  }

  if (data.schema.some((entry) => !entry.valid)) {
    check(false, 5, "medium", "invalid_json_ld",
      "Review JSON-LD for invalid JSON or blocks that exceeded the crawler capture limit.",
      "At least one captured JSON-LD block could not be parsed.");
  } else if (data.schema.length > 0) {
    possible += 5;
    earned += 5;
  }

  if (indexable && title) {
    const count = counts.titles.get(title)?.size ?? 0;
    check(count <= 1, 5, "medium", "duplicate_title",
      "Use distinct titles for pages with distinct content; consolidate true duplicates when appropriate.",
      `${count} scanned indexable URLs share this title.`);
  }

  if (indexable && description) {
    const count = counts.descriptions.get(description)?.size ?? 0;
    check(count <= 1, 5, "low", "duplicate_meta_description",
      "Write a distinct meta description for each important page.",
      `${count} scanned indexable URLs share this description.`);
  }

  return { url, score: Math.round(100 * earned / possible), issues };
}

export function auditSeo(result: CrawlResult): SeoAudit {
  const counts = duplicates(result);
  const pages = result.pages.map((page) => auditPage(page, counts));
  const scored = new Map<string, number>();
  for (const page of pages) {
    if (page.score !== null) scored.set(page.url, page.score);
  }
  const scores = [...scored.values()];
  return {
    version: 1,
    score: scores.length ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length) : null,
    attemptedPages: pages.length,
    scoredPages: scores.length,
    pages,
    issues: pages.flatMap((page) => page.issues),
  };
}
