import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";
import * as Sentry from "@sentry/nextjs";
import { chromium, type Browser, type BrowserContext, type Request } from "playwright";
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
const MAX_RENDER_REQUESTS = 24;
const MAX_RENDER_BYTES = 5 * 1024 * 1024;
const MAX_RENDER_RESOURCE_BYTES = 2 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 10000;

const browserOptions = {
  headless: true,
  chromiumSandbox: true,
  proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
  args: [
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
  ],
};

const contextOptions = {
  serviceWorkers: "block" as const,
  offline: true,
  acceptDownloads: false,
  userAgent: USER_AGENT,
};

export type Rendering = "static" | "javascript" | "partial";

export interface Resource {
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
  rendering?: Rendering;
  renderingNote?: string;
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
  accept = "text/html,application/xhtml+xml,text/plain;q=0.9",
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
          Accept: accept,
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
  fetcher = fetchResource,
  accept?: string,
): Promise<Resource> {
  let target = start;
  const visited = new Set<string>();

  for (let index = 0; index <= MAX_REDIRECTS; index++) {
    if (visited.has(target.href)) throw new CrawlUrlError("Redirect loop.");
    visited.add(target.href);

    await guard?.(target);
    const response = await fetcher(target, maxBytes, deadline, accept);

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

function createRobotsGuard(scope: URL, deadline: number, fetcher = fetchResource) {
  const cache = new Map<string, Promise<(url: URL) => boolean>>();

  const load = async (url: URL) => {
    const response = await followRedirects(
      new URL("/robots.txt", url),
      scope,
      MAX_ROBOTS_BYTES,
      deadline,
      undefined,
      fetcher,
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

export function shouldRenderJavaScript(data: CrawlPageData, html: string): boolean {
  const executable = /<script\b(?![^>]*\btype\s*=\s*["']?(?:application\/ld\+json|application\/json|importmap))[^>]*>/i.test(html);
  const shell = /\bid\s*=\s*["'](?:root|app|__next|__nuxt)["']/i.test(html);
  return executable && (data.wordCount < 80 || data.h1Count === 0 || (shell && data.wordCount < 150));
}

export function renderRequestUrl(
  input: string,
  scope: URL,
  method: string,
  resourceType: string,
): URL | null {
  if (method !== "GET" || !["script", "stylesheet", "xhr", "fetch"].includes(resourceType)) return null;
  try {
    const url = normalizeInternalCrawlUrl(input, scope);
    return url.origin === scope.origin ? url : null;
  } catch {
    return null;
  }
}

export function permittedRenderMime(resourceType: string, mime: string): boolean {
  const type = mime.split(";", 1)[0].trim().toLowerCase();
  if (resourceType === "script") return /^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)$/.test(type);
  if (resourceType === "stylesheet") return type === "text/css";
  return type === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(type) || type === "text/plain";
}

const renderCsp = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "worker-src 'none'",
  "sandbox allow-scripts allow-same-origin",
].join("; ");

type ResourceFetcher = typeof fetchResource;

async function renderJavascript(
  browser: Browser,
  resource: Resource,
  baseline: CrawlPageData,
  deadline: number,
  guard: (url: URL) => Promise<void>,
  fetcher: ResourceFetcher,
): Promise<{ data: CrawlPageData; rendering: Rendering; renderingNote?: string }> {
  const partial = (data = baseline) => ({
    data,
    rendering: "partial" as const,
    renderingNote: "JavaScript rendering was incomplete; cross-origin, unsafe or oversized requests and unsupported resources are blocked. This page is not scored.",
  });
  const renderDeadline = Math.min(deadline, Date.now() + RENDER_TIMEOUT_MS);
  const context = await browser.newContext({ ...contextOptions, javaScriptEnabled: true });
  try {
    let incomplete = false;
    await context.exposeBinding("__rankpulseRenderBlocked", () => { incomplete = true; });
    await context.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        if (/^(script-src|connect-src|style-src|worker-src)/.test(event.effectiveDirective)) {
          const report = (globalThis as typeof globalThis & { __rankpulseRenderBlocked?: () => Promise<void> }).__rankpulseRenderBlocked;
          void report?.();
        }
      });
      for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport", "Worker", "SharedWorker"]) {
        Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
      }
    });
    await context.routeWebSocket("**/*", (socket) => socket.close({ code: 1008 }));
    const page = await context.newPage();
    context.on("page", (other) => { if (other !== page) void other.close().catch(() => undefined); });
    let served = false;
    let requests = 0;
    let bytes = 0;
    let active = 0;
    const isMain = (request: Request): boolean => {
      try { return request.frame() === page.mainFrame(); } catch { return false; }
    };
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (!served && isMain(request) && request.isNavigationRequest() && request.url() === resource.url.href && request.method() === "GET") {
        served = true;
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": resource.headers["content-type"] ?? "text/html",
            "content-security-policy": renderCsp,
            "x-content-type-options": "nosniff",
            "x-dns-prefetch-control": "off",
            "referrer-policy": "no-referrer",
          },
          body: resource.body,
        });
        return;
      }
      const resourceType = request.resourceType();
      const url = renderRequestUrl(request.url(), resource.url, request.method(), resourceType);
      if (!url || request.isNavigationRequest() || !isMain(request) || requests >= MAX_RENDER_REQUESTS || active >= 4 || bytes >= MAX_RENDER_BYTES) {
        if (["script", "stylesheet", "xhr", "fetch"].includes(resourceType) || request.isNavigationRequest()) incomplete = true;
        await route.abort().catch(() => undefined);
        return;
      }
      requests++;
      active++;
      try {
        const exactOriginGuard = async (target: URL) => {
          if (target.origin !== resource.url.origin) throw new CrawlUrlError("Render redirect outside origin.");
          await guard(target);
        };
        const asset = await followRedirects(url, resource.url, MAX_RENDER_RESOURCE_BYTES, renderDeadline, exactOriginGuard, fetcher, "*/*");
        const mime = asset.headers["content-type"] ?? "";
        if (asset.status < 200 || asset.status >= 300 || !permittedRenderMime(resourceType, mime) || bytes + asset.body.length > MAX_RENDER_BYTES) {
          throw new CrawlUrlError("Render resource not supported.");
        }
        bytes += asset.body.length;
        await route.fulfill({
          status: 200,
          headers: { "content-type": mime, "x-content-type-options": "nosniff" },
          body: asset.body,
        });
      } catch {
        incomplete = true;
        await route.abort().catch(() => undefined);
      } finally {
        active--;
      }
    });
    page.on("pageerror", () => { incomplete = true; });
    page.on("requestfailed", (request) => {
      if (["script", "stylesheet", "xhr", "fetch"].includes(request.resourceType())) incomplete = true;
    });
    await page.goto(resource.url.href, { waitUntil: "domcontentloaded", timeout: timeLeft(renderDeadline, 8000) });
    await page.waitForLoadState("networkidle", { timeout: timeLeft(renderDeadline, 3000) });
    await page.waitForTimeout(timeLeft(renderDeadline, 500));
    if (!served || page.url() !== resource.url.href) return partial();
    const cdp = await context.newCDPSession(page);
    const tree = await cdp.send("Page.getFrameTree");
    const world = await cdp.send("Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "RankPulseExtraction" });
    const response = await within(cdp.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression: `(${extractPageData.toString()})()`,
      returnByValue: true,
      timeout: timeLeft(renderDeadline, 3000),
    }), timeLeft(renderDeadline, 3000));
    const data = response.result.value as CrawlPageData | undefined;
    if (!data || response.exceptionDetails || data.url !== resource.url.href || data.wordCount <= baseline.wordCount && data.h1Count <= baseline.h1Count && data.title === baseline.title) return partial();
    if (incomplete) return partial(data);
    return { data, rendering: "javascript", renderingNote: "Rendered using bounded same-origin JavaScript and read-only resources; third-party content is not loaded." };
  } catch {
    return partial();
  } finally {
    await context.close();
  }
}

function publicError(error: unknown): string {
  if (error instanceof CrawlUrlError) return error.message;
  Sentry.captureException(new Error("Crawler operation failed."));
  return "Could not complete the website request.";
}

export async function crawlWebsite(input: string): Promise<CrawlResult> {
  return crawlWebsiteWithFetcher(input, fetchResource);
}

export async function crawlWebsiteWithFetcher(input: string, fetcher: ResourceFetcher): Promise<CrawlResult> {
  const start = normalizeCrawlUrl(input);
  const startTime = Date.now();
  const deadline = startTime + CRAWL_TIMEOUT_MS;
  const pages: CrawledPage[] = [];
  const queue: URL[] = [start];
  const discovered = new Set<string>([start.href]);
  const fetched = new Set<string>();
  const guard = createRobotsGuard(start, deadline, fetcher);

  try {
    await guard(start);

    const browser = await chromium.launch({
      ...browserOptions,
      timeout: timeLeft(deadline, 10000),
    });

    try {
      const context = await browser.newContext({
        ...contextOptions,
        javaScriptEnabled: false,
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
            const resource = await followRedirects(url, start, MAX_HTML_BYTES, deadline, guard, fetcher);
            entry.finalUrl = resource.url.href;
            entry.status = resource.status;
            discovered.add(resource.url.href);
            fetched.add(resource.url.href);

            if (resource.status < 200 || resource.status >= 300) {
              throw new CrawlUrlError(`Website returned HTTP ${resource.status}.`);
            }

            const baseline = await extractResource(context, resource, deadline);
            if (shouldRenderJavaScript(baseline, resource.body.toString("utf8"))) {
              const rendered = await renderJavascript(browser, resource, baseline, deadline, guard, fetcher);
              Object.assign(entry, rendered);
            } else {
              entry.data = baseline;
              entry.rendering = "static";
            }
            const data = entry.data ?? baseline;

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
