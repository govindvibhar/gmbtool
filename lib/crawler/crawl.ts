import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import * as Sentry from "@sentry/nextjs";
import { chromium, type BrowserContext } from "playwright";
import { extractPageData, type CrawlPageData } from "./extract";
import {
  CrawlUrlError,
  normalizeCrawlUrl,
  normalizeInternalCrawlUrl,
  resolvePublicCrawlIPv4,
} from "./url";

const USER_AGENT = "RankPulseBot";
const MAX_PAGES = 10;
const MAX_REDIRECTS = 3;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_ROBOTS_BYTES = 256 * 1024;
const CRAWL_TIMEOUT_MS = 90000;

interface Resource {
  url: URL;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

export interface CrawledPage {
  requestedUrl: string;
  finalUrl: string | null;
  status: number | null;
  elapsedMs: number;
  data: CrawlPageData | null;
  error: string | null;
}

export interface CrawlResult {
  startUrl: string;
  startedAt: string;
  finishedAt: string;
  pages: CrawledPage[];
}

function timeLeft(deadline: number, max: number): number {
  const remaining = Math.min(deadline - Date.now(), max);
  if (remaining <= 0) throw new CrawlUrlError("Crawl time limit exceeded.");
  return remaining;
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new CrawlUrlError("Crawl operation timed out.")),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchResource(
  url: URL,
  maxBytes: number,
  deadline: number,
): Promise<Resource> {
  const dnsTimeout = timeLeft(deadline, 5000);
  const addresses = await within(resolvePublicCrawlIPv4(url), dnsTimeout);
  const secure = url.protocol === "https:";
  const request = secure ? httpsRequest : httpRequest;
  const timeout = timeLeft(deadline, 8000);

  return new Promise((resolve, reject) => {
    const req = request(
      {
        protocol: url.protocol,
        hostname: addresses[0],
        port: secure ? 443 : 80,
        family: 4,
        method: "GET",
        path: url.pathname + url.search,
        agent: false,
        ...(secure
          ? {
              servername: url.hostname,
              rejectUnauthorized: true,
              checkServerIdentity: (_: string, cert: Parameters<typeof checkServerIdentity>[1]) =>
                checkServerIdentity(url.hostname, cert),
            }
          : {}),
        headers: {
          Host: url.host,
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
          "Accept-Encoding": "identity",
          Connection: "close",
        },
        signal: AbortSignal.timeout(timeout),
        maxHeaderSize: 16384,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const headers = response.headers;

        if (status < 200 || status >= 300) {
          resolve({ url, status, headers, body: Buffer.alloc(0) });
          response.destroy();
          return;
        }

        const encoding = headers["content-encoding"];
        if (encoding && encoding.toLowerCase() !== "identity") {
          response.destroy();
          reject(new CrawlUrlError("Unsupported response encoding."));
          return;
        }

        const length = Number(headers["content-length"]);
        if (Number.isFinite(length) && length > maxBytes) {
          response.destroy();
          reject(new CrawlUrlError("Response exceeds the crawl size limit."));
          return;
        }

        let size = 0;
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            response.destroy();
            reject(new CrawlUrlError("Response exceeds the crawl size limit."));
            return;
          }
          chunks.push(chunk);
        });

        response.on("error", reject);
        response.on("aborted", () => {
          reject(new CrawlUrlError("Website response was interrupted."));
        });
        response.on("end", () => {
          resolve({ url, status, headers, body: Buffer.concat(chunks) });
        });
      },
    );

    req.on("error", reject);
    req.end();
  });
}

function normalizeRobotsPath(value: string): string {
  return value
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => {
      const character = String.fromCharCode(Number.parseInt(hex, 16));
      return /^[a-z0-9._~-]$/i.test(character)
        ? character
        : `%${hex.toUpperCase()}`;
    })
    .replace(/[^\x00-\x7F]/gu, (character) => encodeURIComponent(character));
}

function matchesRobotsPattern(path: string, pattern: string): boolean {
  const anchored = pattern.endsWith("$");
  const value = anchored ? pattern.slice(0, -1) : pattern;

  if (!value.includes("*")) {
    return anchored ? path === value : path.startsWith(value);
  }

  const parts = value.split("*");
  const first = parts.shift() ?? "";
  if (!path.startsWith(first)) return false;

  let position = first.length;
  let end = path.length;

  if (anchored) {
    const last = parts.pop() ?? "";
    if (!path.endsWith(last)) return false;
    end -= last.length;
    if (end < position) return false;
  }

  for (const part of parts) {
    if (!part) continue;
    const found = path.indexOf(part, position);
    if (found < 0 || found + part.length > end) return false;
    position = found + part.length;
  }

  return true;
}

export function parseRobots(text: string): (url: URL) => boolean {
  const groups: RobotsGroup[] = [];
  let group: RobotsGroup | undefined;
  let hasRules = false;
  let count = 0;

  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.split("#", 1)[0].trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;

    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === "user-agent") {
      if (!group || hasRules) {
        group = { agents: [], rules: [] };
        groups.push(group);
        hasRules = false;
      }
      group.agents.push(value.toLowerCase());
    } else if (group && (key === "allow" || key === "disallow")) {
      hasRules = true;
      if (!value) continue;
      count++;
      if (count > 2000 || value.length > 2048) {
        throw new CrawlUrlError("Robots directives exceed supported limits.");
      }
      group.rules.push({ allow: key === "allow", pattern: normalizeRobotsPath(value) });
    }
  }

  const specific = groups.filter((entry) =>
    entry.agents.includes(USER_AGENT.toLowerCase()),
  );
  const applicable = specific.length
    ? specific
    : groups.filter((entry) => entry.agents.includes("*"));
  const rules = applicable.flatMap((entry) => entry.rules);

  return (url: URL) => {
    const path = normalizeRobotsPath(url.pathname + url.search);
    let best = -1;
    let allowed = true;

    for (const rule of rules) {
      if (!matchesRobotsPattern(path, rule.pattern)) continue;

      const strength = rule.pattern.replace(/\*/g, "").replace(/\$$/, "").length;
      if (strength > best || (strength === best && rule.allow)) {
        best = strength;
        allowed = rule.allow;
      }
    }

    return allowed;
  };
}

async function followRedirects(
  start: URL,
  scope: URL,
  maxBytes: number,
  deadline: number,
  guard?: (url: URL) => Promise<void>,
): Promise<Resource> {
  let target = start;
  const visited = new Set<string>();

  for (let index = 0; index <= MAX_REDIRECTS; index++) {
    if (visited.has(target.href)) throw new CrawlUrlError("Redirect loop.");
    visited.add(target.href);

    await guard?.(target);
    const response = await fetchResource(target, maxBytes, deadline);

    if (![301,302,303,307,308].includes(response.status)) return response;
    const location = response.headers.location;

    if (!location || index === MAX_REDIRECTS) {
      throw new CrawlUrlError("Redirect limit exceeded.");
    }

    const next = normalizeInternalCrawlUrl(new URL(location, target).href, scope);
    if (target.protocol === "https:" && next.protocol !== "https:") {
      throw new CrawlUrlError("Insecure redirect rejected.");
    }
    target = next;
  }

  throw new CrawlUrlError("Redirect limit exceeded.");
}

function createRobotsGuard(scope: URL, deadline: number) {
  const cache = new Map<string, Promise<(url: URL) => boolean>>();

  const load = async (url: URL) => {
    const response = await followRedirects(
      new URL("/robots.txt", url),
      scope,
      MAX_ROBOTS_BYTES,
      deadline,
    );

    if ([404, 410].includes(response.status)) return () => true;

    if (response.status < 200 || response.status >= 300) {
      throw new CrawlUrlError("Could not verify crawl permissions.");
    }

    const contentType = response.headers["content-type"] ?? "";
    if (contentType.toLowerCase().includes("text/html")) {
      throw new CrawlUrlError("Robots response is not a text file.");
    }

    return parseRobots(response.body.toString("utf8"));
  };

  return async (url: URL): Promise<void> => {
    let rules = cache.get(url.origin);
    if (!rules) {
      rules = load(url);
      cache.set(url.origin, rules);
    }

    if (!(await rules)(url)) {
      throw new CrawlUrlError("Website robots.txt disallows this page.");
    }
  };
}

async function extractResource(
  context: BrowserContext,
  resource: Resource,
  deadline: number,
): Promise<CrawlPageData> {
  const contentType = resource.headers["content-type"] ?? "";

  if (!/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) {
    throw new CrawlUrlError("Response is not an HTML page.");
  }

  const page = await context.newPage();

  try {
    let served = false;

    await page.route("**/*", async (route) => {
      if (
        !served &&
        route.request().isNavigationRequest() &&
        route.request().url() === resource.url.href &&
        route.request().frame() === page.mainFrame()
      ) {
        served = true;
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": contentType,
            "content-security-policy": "default-src 'none'; base-uri 'self'; form-action 'none'; frame-src 'none'; object-src 'none'",
            "x-content-type-options": "nosniff",
          },
          body: resource.body,
        });
      } else {
        await route.abort();
      }
    });

    await page.goto(resource.url.href, {
      waitUntil: "domcontentloaded",
      timeout: timeLeft(deadline, 8000),
    });

    if (page.url() !== resource.url.href || !served) {
      throw new CrawlUrlError("Unexpected browser navigation.");
    }

    const timeout = timeLeft(deadline, 6000);
    return await within(page.evaluate(extractPageData), timeout);
  } finally {
    await page.close();
  }
}

function publicError(error: unknown): string {
  if (error instanceof CrawlUrlError) return error.message;
  Sentry.captureException(new Error("Crawler operation failed."));
  return "Could not complete the website request.";
}

export async function crawlWebsite(input: string): Promise<CrawlResult> {
  const start = normalizeCrawlUrl(input);
  const startTime = Date.now();
  const deadline = startTime + CRAWL_TIMEOUT_MS;
  const pages: CrawledPage[] = [];
  const queue: URL[] = [start];
  const discovered = new Set<string>([start.href]);
  const fetched = new Set<string>();
  const guard = createRobotsGuard(start, deadline);

  try {
    await guard(start);

    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: timeLeft(deadline, 10000),
      args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
    });

    try {
      const context = await browser.newContext({
        javaScriptEnabled: false,
        serviceWorkers: "block",
        offline: true,
        acceptDownloads: false,
        userAgent: USER_AGENT,
      });

      try {
        while (queue.length && pages.length < MAX_PAGES && Date.now() < deadline) {
          const url = queue.shift();
          if (!url) break;
          if (fetched.has(url.href)) continue;

          const pageStart = Date.now();
          const entry: CrawledPage = {
            requestedUrl: url.href,
            finalUrl: null,
            status: null,
            elapsedMs: 0,
            data: null,
            error: null,
          };

          try {
            const resource = await followRedirects(url, start, MAX_HTML_BYTES, deadline, guard);
            entry.finalUrl = resource.url.href;
            entry.status = resource.status;
            discovered.add(resource.url.href);
            fetched.add(resource.url.href);

            if (resource.status < 200 || resource.status >= 300) {
              throw new CrawlUrlError(`Website returned HTTP ${resource.status}.`);
            }

            const data = await extractResource(context, resource, deadline);
            entry.data = data;

            for (const link of data.links) {
              if (!link.internal || discovered.size >= 100) continue;

              try {
                const candidate = normalizeInternalCrawlUrl(link.href, start);
                if (discovered.has(candidate.href)) continue;
                discovered.add(candidate.href);
                queue.push(candidate);
              } catch {
                continue;
              }
            }
          } catch (error) {
            entry.error = publicError(error);
          }

          entry.elapsedMs = Date.now() - pageStart;
          pages.push(entry);
          if (!entry.data && pages.length === 1) break;
        }
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  } catch (error) {
    const message = publicError(error);
    if (!pages.length) throw new CrawlUrlError(message);
  }

  return {
    startUrl: start.href,
    startedAt: new Date(startTime).toISOString(),
    finishedAt: new Date().toISOString(),
    pages,
  };
}
