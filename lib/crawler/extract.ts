export interface CrawlHeading {
  level: 1 | 2;
  text: string;
  followingText: string;
}

export interface CrawlImage {
  src: string | null;
  alt: string | null;
}

export interface CrawlLink {
  href: string;
  text: string;
  rel: string;
  internal: boolean;
}

export interface CrawlSchema {
  valid: boolean;
  types: string[];
  data: unknown;
}

export interface CrawlPageData {
  url: string;
  title: string;
  metaDescription: string | null;
  metaRobots: string | null;
  googlebot: string | null;
  viewport: string | null;
  author: string | null;
  language: string | null;
  canonical: string | null;
  headings: CrawlHeading[];
  h1Count: number;
  h2Count: number;
  images: CrawlImage[];
  imageCount: number;
  missingAltCount: number;
  emptyAltCount: number;
  links: CrawlLink[];
  linkCount: number;
  schema: CrawlSchema[];
  microdataTypes: string[];
  openGraphTitle: string | null;
  openGraphDescription: string | null;
  text: string;
  wordCount: number;
}

export function extractPageData(): CrawlPageData {
  const clean = (value: string | null | undefined, max = 1000): string =>
    (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

  const attribute = (selector: string, name: string): string | null => {
    const value = document.querySelector(selector)?.getAttribute(name);
    return value == null ? null : clean(value);
  };

  const safeUrl = (value: string | null): string | null => {
    if (!value || value.length > 2048) return null;

    try {
      const url = new URL(value, document.baseURI);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password
      ) {
        return null;
      }
      url.hash = "";
      return url.href.length <= 2048 ? url.href : null;
    } catch {
      return null;
    }
  };

  const schemaTypes = (value: unknown): string[] => {
    const types = new Set<string>();
    const queue: unknown[] = [value];

    for (let index = 0; index < queue.length && index < 200; index++) {
      const entry = queue[index];
      if (Array.isArray(entry)) {
        queue.push(...entry.slice(0, 200));
        continue;
      }

      if (!entry || typeof entry !== "object") continue;

      const object = entry as Record<string, unknown>;
      const type = object["@type"];
      if (typeof type === "string") types.add(clean(type, 200));
      if (Array.isArray(type)) {
        for (const item of type.slice(0, 50)) {
          if (typeof item === "string") types.add(clean(item, 200));
        }
      }

      if (object["@graph"]) queue.push(object["@graph"]);
    }

    return [...types].filter(Boolean).slice(0, 100);
  };

  const headingNodes = document.querySelectorAll("h1,h2");
  const headings: CrawlHeading[] = [];

  for (const heading of Array.from(headingNodes).slice(0, 120)) {
    const following: string[] = [];
    let sibling = heading.nextElementSibling;

    for (let index = 0; sibling && index < 5; index++) {
      if (/^H[1-6]$/.test(sibling.tagName)) break;
      following.push(clean(sibling.textContent, 1000));
      sibling = sibling.nextElementSibling;
    }

    headings.push({
      level: heading.tagName === "H1" ? 1 : 2,
      text: clean(heading.textContent),
      followingText: clean(following.join(" "), 4000),
    });
  }

  const imageNodes = document.querySelectorAll("img");
  const images = Array.from(imageNodes)
    .slice(0, 200)
    .map((image) => ({
      src: safeUrl(image.currentSrc || image.getAttribute("src")),
      alt: image.hasAttribute("alt") ? clean(image.getAttribute("alt")) : null,
    }));

  const linkNodes = document.querySelectorAll("a[href]");
  const links: CrawlLink[] = [];
  const seen = new Set<string>();
  const hostname = new URL(document.URL).hostname;

  for (const link of Array.from(linkNodes).slice(0, 1000)) {
    const href = safeUrl(link.getAttribute("href"));
    if (!href || seen.has(href)) continue;
    seen.add(href);

    links.push({
      href,
      text: clean(link.textContent, 300),
      rel: clean(link.getAttribute("rel"), 200),
      internal: new URL(href).hostname === hostname,
    });

    if (links.length >= 300) break;
  }

  const schema: CrawlSchema[] = [];

  for (const script of Array.from(
    document.querySelectorAll('script[type="application/ld+json" i]'),
  ).slice(0, 20)) {
    const raw = script.textContent?.trim() ?? "";

    if (!raw || raw.length > 25000) {
      schema.push({ valid: false, types: [], data: null });
      continue;
    }

    try {
      const data: unknown = JSON.parse(raw);
      const valid = data !== null && typeof data === "object";
      schema.push({
        valid,
        types: valid ? schemaTypes(data) : [],
        data: valid ? data : null,
      });
    } catch {
      schema.push({ valid: false, types: [], data: null });
    }
  }

  const microdataTypes = new Set<string>();
  for (const element of Array.from(
    document.querySelectorAll("[itemscope][itemtype]"),
  ).slice(0, 100)) {
    for (const type of (element.getAttribute("itemtype") ?? "").split(/\s+/)) {
      if (type) microdataTypes.add(clean(type, 250));
    }
  }

  const body = document.body;
  const copy = body?.cloneNode(true) as HTMLElement | undefined;
  copy?.querySelectorAll("script,style,template,noscript,svg").forEach((node) => {
    node.remove();
  });

  const fullText = (body?.innerText ?? copy?.textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();

  return {
    url: document.URL,
    title: clean(document.title),
    metaDescription: attribute('meta[name="description" i]', "content"),
    metaRobots: attribute('meta[name="robots" i]', "content"),
    googlebot: attribute('meta[name="googlebot" i]', "content"),
    viewport: attribute('meta[name="viewport" i]', "content"),
    author: attribute('meta[name="author" i]', "content"),
    language: document.documentElement.lang || null,
    canonical: safeUrl(
      document.querySelector('link[rel~="canonical" i]')?.getAttribute("href") ??
        null,
    ),
    headings,
    h1Count: document.querySelectorAll("h1").length,
    h2Count: document.querySelectorAll("h2").length,
    images,
    imageCount: imageNodes.length,
    missingAltCount: document.querySelectorAll("img:not([alt])").length,
    emptyAltCount: document.querySelectorAll('img[alt=""]').length,
    links,
    linkCount: linkNodes.length,
    schema,
    microdataTypes: [...microdataTypes].slice(0, 100),
    openGraphTitle: attribute('meta[property="og:title" i]', "content"),
    openGraphDescription: attribute('meta[property="og:description" i]', "content"),
    text: fullText.slice(0, 20000),
    wordCount: fullText ? fullText.split(" ").length : 0,
  };
}
