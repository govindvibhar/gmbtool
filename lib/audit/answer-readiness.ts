import type { CrawlResult } from "../crawler/crawl";
import type { CrawlPageData } from "../crawler/extract";
import type { SeoIssue } from "./seo";

export type SignalStatus = "detected" | "not_detected" | "not_applicable";

export interface ReadinessSignal {
  type: string;
  status: SignalStatus;
  evidence: string;
}

export interface ReadinessSection {
  score: number | null;
  signals: ReadinessSignal[];
}

export interface ReadinessPage {
  url: string;
  aeo: ReadinessSection;
  geo: ReadinessSection;
  issues: SeoIssue[];
}

export interface AnswerReadinessAudit {
  version: 1;
  aeoScore: number | null;
  geoScore: number | null;
  scoredPages: number;
  pages: ReadinessPage[];
  issues: SeoIssue[];
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function wordCount(text: string): number {
  let count = 0;
  for (const segment of segmenter.segment(text)) {
    if (segment.isWordLike) count++;
  }
  return count;
}

function isQuestion(text: string): boolean {
  const heading = text.trim();
  return /[?？]\s*$/.test(heading) ||
    /^(?:how|what|why|when|where|who|which|can|could|should|does|do|is|are|will|would)\b/i.test(heading) ||
    /^(?:क्या|कैसे|क्यों|कब|कहाँ|कहां|कौन|कितना|कितनी|कितने)(?:\s|$)/u.test(heading);
}

function schemaType(value: string): string {
  return value.trim().split(/[/#:]/).pop()?.toLowerCase() ?? "";
}

function hasType(data: CrawlPageData, name: string): boolean {
  const types = [
    ...data.schema.filter((entry) => entry.valid).flatMap((entry) => entry.types),
    ...data.microdataTypes,
  ];
  return types.some((type) => schemaType(type) === name.toLowerCase());
}

function authorName(value: unknown, depth = 0): boolean {
  if (depth > 3) return false;
  if (typeof value === "string") return Boolean(value.trim());
  if (Array.isArray(value)) return value.slice(0, 20).some((item) => authorName(item, depth + 1));
  if (value && typeof value === "object" && "name" in value) {
    return typeof value.name === "string" && Boolean(value.name.trim());
  }
  return false;
}

function hasStructuredAuthor(data: CrawlPageData): boolean {
  const queue = data.schema.filter((entry) => entry.valid).map((entry) => entry.data);
  for (let index = 0; index < queue.length && index < 300; index++) {
    const item = queue[index];
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item)) {
      queue.push(...item.slice(0, 30));
      continue;
    }
    const record = item as Record<string, unknown>;
    if (authorName(record.author)) return true;
    for (const child of Object.values(record).slice(0, 50)) {
      if (child && typeof child === "object") queue.push(child);
    }
  }
  return false;
}

function section(signals: ReadinessSignal[]): ReadinessSection {
  const applicable = signals.filter((signal) => signal.status !== "not_applicable");
  return {
    score: applicable.length
      ? Math.round(100 * applicable.filter((signal) => signal.status === "detected").length / applicable.length)
      : null,
    signals,
  };
}

function average(scores: (number | null)[]): number | null {
  const values = scores.filter((score): score is number => score !== null);
  return values.length
    ? Math.round(values.reduce((sum, score) => sum + score, 0) / values.length)
    : null;
}

function auditPage(data: CrawlPageData): ReadinessPage {
  const issues: SeoIssue[] = [];
  const questions = data.headings.filter((heading) => heading.level === 2 && isQuestion(heading.text));
  const answers = questions.map((heading) => wordCount(heading.followingText));
  const conciseAnswers = answers.filter((count) => count >= 40 && count <= 70).length;
  const faq = hasType(data, "FAQPage");
  const contentPage = data.wordCount >= 100 || questions.length > 0 ||
    ["Article", "BlogPosting", "NewsArticle", "FAQPage"].some((type) => hasType(data, type));
  const signal = (
    type: string,
    applicable: boolean,
    detected: boolean,
    evidence: string,
    fix: string,
  ): ReadinessSignal => {
    const status: SignalStatus = !applicable ? "not_applicable" : detected ? "detected" : "not_detected";
    if (status === "not_detected") {
      issues.push({ url: data.url, severity: "low", type, evidence, fix });
    }
    return {
      type,
      status,
      evidence: applicable ? evidence : "Not assessed for this type of captured page.",
    };
  };

  const aeo = section([
    signal("aeo_question_headings", contentPage, questions.length > 0,
      `${questions.length} question-like H2 headings detected in the captured content.`,
      "Where useful to visitors, use natural question headings that match common search intent."),
    signal("aeo_concise_answers", questions.length > 0, conciseAnswers === questions.length,
      `${conciseAnswers} of ${questions.length} question headings have 40–70 captured words in following sibling content.`,
      "When appropriate, put a clear direct answer after each question. A 40–70 word answer is a readability heuristic, not a ranking requirement."),
    signal("aeo_faq_schema", faq || questions.length >= 2, faq,
      faq ? "FAQPage schema type detected; its full semantics were not validated." : "No FAQPage schema type detected.",
      "If this page contains genuine visible FAQs, consider matching FAQPage structured data. Do not add fake FAQs solely for search visibility."),
  ]);

  const stats = data.text.match(/(?:\p{N}+(?:[.,]\p{N}+)?\s*(?:%|percent\b|percentage\b|प्रतिशत|फीसदी)|\p{N}+(?:[.,]\p{N}+)?\s+(?:million|billion|thousand|crore|lakh|users|customers|respondents|participants|लाख|करोड़|लोग|ग्राहक)(?![\p{L}\p{M}\p{N}]))/giu) ?? [];
  const quotes = data.text.match(/(?:"[^"\n]{20,400}"|“[^”\n]{20,400}”|‘[^’\n]{20,400}’|«[^»\n]{20,400}»)/gu) ?? [];
  const sourceLinks = data.links.filter((link) => !link.internal &&
    /(?:\b(?:source|sources|citation|reference|research|study|report|data|statistics|survey|journal|publication)\b|स्रोत|अध्ययन|शोध|रिपोर्ट|आंकड़े|आँकड़े)/iu.test(link.text));
  const author = Boolean(data.author?.trim()) || hasStructuredAuthor(data);
  const geo = section([
    signal("geo_statistics", contentPage, stats.length > 0,
      `${stats.length} statistical or quantitative expressions detected in captured text; accuracy was not verified.`,
      "Where relevant, support claims with accurate dated statistics from reliable sources. Never invent figures."),
    signal("geo_quotations", contentPage, quotes.length > 0,
      `${quotes.length} quotation-like passages detected; attribution was not verified.`,
      "Where useful, include genuine expert quotes with attribution and a source."),
    signal("geo_source_links", contentPage, sourceLinks.length > 0,
      `${sourceLinks.length} external links with source-like anchor text detected; credibility was not verified.`,
      "Link factual claims to trustworthy original sources using meaningful anchor text."),
    signal("geo_author", contentPage, author,
      author ? "Author metadata or structured author name detected." : "No author metadata or structured author name detected.",
      "For authored informational content, display a genuine author or responsible organization and relevant credentials."),
  ]);

  return { url: data.url, aeo, geo, issues };
}

export function auditAnswerReadiness(result: CrawlResult): AnswerReadinessAudit {
  const byUrl = new Map<string, ReadinessPage>();
  for (const page of result.pages) {
    if (page.data && page.rendering !== "partial" && !byUrl.has(page.data.url)) {
      byUrl.set(page.data.url, auditPage(page.data));
    }
  }
  const pages = [...byUrl.values()];
  return {
    version: 1,
    aeoScore: average(pages.map((page) => page.aeo.score)),
    geoScore: average(pages.map((page) => page.geo.score)),
    scoredPages: pages.filter((page) => page.aeo.score !== null || page.geo.score !== null).length,
    pages,
    issues: pages.flatMap((page) => page.issues),
  };
}
