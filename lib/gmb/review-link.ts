const GOOGLE_REVIEW_HOSTS = new Set(["search.google.com", "www.google.com", "google.com"]);
const MAX_LINK_LENGTH = 1024;
const MAX_MESSAGE_LENGTH = 500;

export const DEFAULT_REVIEW_MESSAGE = "Thank you for choosing us! If you would like to share your experience, please leave an honest review on Google.";

export function validatedGoogleReviewUri(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_LINK_LENGTH || value !== value.trim() ||
      /[\x00-\x20\x7f\\]/.test(value)) return null;

  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;

    if (GOOGLE_REVIEW_HOSTS.has(url.hostname) && url.pathname === "/local/writereview") {
      const placeId = url.searchParams.get("placeid");
      const keys = [...url.searchParams.keys()];
      if (!placeId || !/^[A-Za-z0-9_-]{1,256}$/.test(placeId) ||
          keys.length !== 1 || keys[0] !== "placeid") return null;
      return url.href;
    }

    if (url.hostname === "g.page" &&
        /^\/(?:r\/)?[A-Za-z0-9_-]{1,256}\/review\/?$/.test(url.pathname) &&
        (!url.search || url.search === "?gm")) return url.href;

    return null;
  } catch {
    return null;
  }
}

export function reviewShareMessage(reviewUri: unknown, message: string): string | null {
  const uri = validatedGoogleReviewUri(reviewUri);
  const text = message.trim();
  if (!uri || text.length > MAX_MESSAGE_LENGTH || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return null;
  return text ? `${text}\n\n${uri}` : uri;
}

export function whatsAppReviewShareUri(reviewUri: unknown, message: string): string | null {
  const text = reviewShareMessage(reviewUri, message);
  if (text === null) return null;
  try {
    return `https://wa.me/?text=${encodeURIComponent(text)}`;
  } catch {
    return null;
  }
}
