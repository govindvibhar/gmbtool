import { resolve4 } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import * as Sentry from "@sentry/nextjs";

const blockedNetworks = new BlockList();

const restrictedNetworks: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
];

for (const [address, prefix] of restrictedNetworks) {
  blockedNetworks.addSubnet(address, prefix, "ipv4");
}

const restrictedSuffixes = [
  "localhost",
  "local",
  "internal",
  "lan",
  "corp",
  "arpa",
  "onion",
  "test",
  "invalid",
  "example",
];

export class CrawlUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrawlUrlError";
  }
}

export function normalizeCrawlUrl(input: string, base?: URL): URL {
  const value = input.trim();

  if (!value || value.length > 2048) {
    throw new CrawlUrlError("Invalid URL length.");
  }

  let url: URL;

  try {
    url = new URL(value, base);
  } catch {
    throw new CrawlUrlError("Invalid URL.");
  }

  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new CrawlUrlError("Only public HTTP and HTTPS URLs are supported.");
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const labels = hostname.split(".");

  if (
    isIP(hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    hostname.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    ) ||
    restrictedSuffixes.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
    )
  ) {
    throw new CrawlUrlError("A public domain name is required.");
  }

  url.hostname = hostname;
  url.hash = "";

  if (url.href.length > 2048) {
    throw new CrawlUrlError("Invalid URL length.");
  }

  return url;
}

export function normalizeInternalCrawlUrl(input: string, startUrl: URL): URL {
  const scope = normalizeCrawlUrl(startUrl.href);
  const candidate = normalizeCrawlUrl(input, scope);

  if (
    candidate.hostname !== scope.hostname ||
    (scope.protocol === "https:" && candidate.protocol !== "https:")
  ) {
    throw new CrawlUrlError("URL is outside the crawl scope.");
  }

  return candidate;
}

export function isPublicCrawlIPv4(address: string): boolean {
  return isIP(address) === 4 && !blockedNetworks.check(address, "ipv4");
}

export async function resolvePublicCrawlIPv4(
  input: string | URL,
): Promise<readonly string[]> {
  const url = normalizeCrawlUrl(typeof input === "string" ? input : input.href);

  let addresses: string[];

  try {
    addresses = await resolve4(url.hostname);
  } catch {
    Sentry.captureException(new CrawlUrlError("Crawler DNS resolution failed."));
    throw new CrawlUrlError("The website could not be resolved.");
  }

  if (
    addresses.length === 0 ||
    addresses.some((address) => !isPublicCrawlIPv4(address))
  ) {
    throw new CrawlUrlError("The website has a non-public IPv4 address.");
  }

  return Object.freeze([...new Set(addresses)]);
}
