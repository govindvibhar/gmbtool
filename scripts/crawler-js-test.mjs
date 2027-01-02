import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
const dns = load("node:dns/promises");

load.extensions[".ts"] = (module, filename) => {
  const source = fs.readFileSync(filename, "utf8");
  module._compile(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText, filename);
};

const { normalizeCrawlUrl, isPublicCrawlIPv4, resolvePublicCrawlIPv4 } = load("../lib/crawler/url.ts");
const { parseRobots, renderRequestUrl, permittedRenderMime, shouldRenderJavaScript, crawlWebsiteWithFetcher } = load("../lib/crawler/crawl.ts");
const { auditSeo } = load("../lib/audit/seo.ts");
const { auditAnswerReadiness } = load("../lib/audit/answer-readiness.ts");

const base = new URL("https://rankpulse-fixture.com/");
const data = { url: base.href, wordCount: 0, h1Count: 0, title: "" };
const robotsFixture = "User-agent: *\nDisallow: /blocked";

async function securityTests() {
  const isAllowed = parseRobots(robotsFixture);
  assert.equal(isAllowed(base), true);
  assert.equal(isAllowed(new URL("/blocked", base)), false);
  assert.equal(isAllowed(new URL("/blocked?query=1", base)), false);
  for (const url of ["http://127.0.0.1/x", "http://169.254.169.254/x", "http://2130706433/", "http://[::1]/", "http://localhost/", "http://foo.internal/"]) {
    assert.throws(() => normalizeCrawlUrl(url));
    assert.equal(renderRequestUrl(url, base, "GET", "script"), null);
  }
  for (const [url, method, type] of [
    ["https://evil.com/app.js", "GET", "script"],
    ["http://rankpulse-fixture.com/app.js", "GET", "script"],
    ["https://rankpulse-fixture.com:444/app.js", "GET", "script"],
    ["https://rankpulse-fixture.com/app.js", "POST", "fetch"],
    ["https://rankpulse-fixture.com/page", "GET", "document"],
    ["https://rankpulse-fixture.com/socket", "GET", "websocket"],
  ]) assert.equal(renderRequestUrl(url, base, method, type), null);
  assert.equal(renderRequestUrl("/app.js", base, "GET", "script").href, base.href + "app.js");
  assert.equal(permittedRenderMime("script", "text/html"), false);
  assert.equal(permittedRenderMime("script", "application/javascript; charset=utf-8"), true);
  assert.equal(permittedRenderMime("fetch", "application/json"), true);
  assert.equal(permittedRenderMime("fetch", "text/html"), false);
  assert.equal(isPublicCrawlIPv4("10.0.0.1"), false);
  assert.equal(isPublicCrawlIPv4("8.8.8.8"), true);
  const resolve = dns.resolve4;
  try {
    dns.resolve4 = async () => ["8.8.8.8", "127.0.0.1"];
    await assert.rejects(resolvePublicCrawlIPv4(base), /non-public/);
    dns.resolve4 = async () => ["8.8.8.8"];
    assert.deepEqual(await resolvePublicCrawlIPv4(base), ["8.8.8.8"]);
    dns.resolve4 = async () => ["127.0.0.1"];
    await assert.rejects(resolvePublicCrawlIPv4(base), /non-public/);
  } finally { dns.resolve4 = resolve; }
  assert.equal(shouldRenderJavaScript(data, '<div id="root"></div><script src="/app.js"></script>'), true);
  assert.equal(shouldRenderJavaScript(data, '<script type="application/ld+json">{}</script>'), false);
  const partial = { pages: [{ rendering: "partial", data, requestedUrl: base.href, finalUrl: base.href, status: 200 }] };
  assert.equal(auditSeo(partial).score, null);
  assert.equal(auditSeo(partial).issues.length, 0);
  assert.equal(auditAnswerReadiness(partial).scoredPages, 0);
  console.log("Crawler URL, mixed/rebound DNS, MIME, rendering trigger and partial scoring tests passed.");
}

async function browserTests() {
  const fetched = [];
  const body = '<html lang="en"><head><title>Loading</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
  const script = `const root = document.getElementById("root"); fetch("/content.json").then(r=>r.json()).then(d=>{ document.title=d.title; root.innerHTML="<h1>"+d.title+"</h1><a href='/about'>About</a>"; });`;
  const fetcher = async (url) => {
    fetched.push(url.href);
    let type = "text/html", value = body, status = 200, headers = {};
    if (url.pathname === "/robots.txt") { type = "text/plain"; value = robotsFixture; }
    else if (url.pathname === "/app.js") { type = "application/javascript"; value = script; }
    else if (url.pathname === "/content.json") { type = "application/json"; value = JSON.stringify({title:"Rendered React-style app"}); }
    else if (url.pathname === "/about") { value = "<title>About</title><h1>About</h1>"; }
    return { url, status, headers: { ...headers, "content-type": type }, body: Buffer.from(value) };
  };
  const valid = await crawlWebsiteWithFetcher(base.href, fetcher);
  assert.equal(valid.pages[0].rendering, "javascript", JSON.stringify(valid.pages[0]));
  assert.equal(valid.pages[0].data.title, "Rendered React-style app");
  assert.equal(valid.pages[0].data.h1Count, 1);
  assert.ok(valid.pages.some(p => p.finalUrl === base.href + "about"));
  assert.ok(fetched.includes(base.href + "content.json"));

  fetched.length = 0;
  const attempted = await crawlWebsiteWithFetcher(base.href, async (url) => {
    const resource = await fetcher(url);
    if (url.pathname === "/app.js") resource.body = Buffer.from(
      script + `; fetch("http://169.254.169.254/blocked").catch(()=>{}); fetch("/blocked").catch(()=>{}); fetch("/redirect.json").catch(()=>{}); fetch("/post", {method:"POST"}).catch(()=>{}); try { new WebSocket("wss://rankpulse-fixture.com/socket") } catch {};`);
    if (url.pathname === "/redirect.json") return { ...resource, status: 302, headers: { location: "http://127.0.0.1/" }, body: Buffer.alloc(0) };
    return resource;
  });
  assert.equal(attempted.pages[0].rendering, "partial");
  assert.equal(fetched.some(url => /169\.254|127\.0\.0\.1|\/blocked|\/post|\/socket/.test(url)), false, fetched.join("\n"));
  assert.ok(fetched.includes(base.href + "redirect.json"));
  console.log("Sandboxed Chromium rendered synthetic JS app, found rendered links, blocked private/redirect/robots/POST/WebSocket requests.");
}

(async () => {
  await securityTests();
  if (process.argv.includes("--browser")) await browserTests();
})().catch((error) => { console.error(error); process.exitCode = 1; });
