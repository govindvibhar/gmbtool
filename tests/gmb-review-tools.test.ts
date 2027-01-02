import assert from "node:assert/strict";
import test from "node:test";
import jsQR from "jsqr";
import { buildReviewQr } from "../lib/gmb/review-qr";
import { DEFAULT_REVIEW_MESSAGE, reviewShareMessage, validatedGoogleReviewUri, whatsAppReviewShareUri } from "../lib/gmb/review-link";

const reviewLink = "https://search.google.com/local/writereview?placeid=ChIJabc123_-";
const shortReviewLink = "https://g.page/r/ABC_123/review";

test("only supported HTTPS Google review-specific links are accepted", () => {
  assert.equal(validatedGoogleReviewUri(reviewLink), reviewLink);
  assert.equal(validatedGoogleReviewUri(shortReviewLink), shortReviewLink);
  assert.equal(validatedGoogleReviewUri(shortReviewLink + "?gm"), shortReviewLink + "?gm");
  for (const value of [
    null, undefined, {}, "", "http://g.page/r/ABC/review",
    "https://g.page/r/ABC", "https://maps.google.com/", "https://www.google.com/maps/place/ABC",
    "https://google.com.example.org/local/writereview?placeid=A", "https://google.com/url?q=https://example.org",
    "https://user@search.google.com/local/writereview?placeid=A",
    "https://search.google.com/local/writereview?placeid=A&placeid=B",
    "https://search.google.com/local/writereview?placeid=A&next=https://example.org",
    "https://search.google.com/local/writereview?placeid=", "https://g.page/r/ABC/review#other",
    "javascript:alert(1)", "https://g.page/r/ABC/review\n",
  ]) {
    assert.equal(validatedGoogleReviewUri(value), null, String(value));
    assert.equal(buildReviewQr(value), null);
  }
});

test("WhatsApp shares only an editable message and review link, with no recipient or sending action", () => {
  const message = "धन्यवाद! Please leave honest feedback.";
  const share = whatsAppReviewShareUri(reviewLink, message);
  assert.ok(share);
  const uri = new URL(share);
  assert.equal(uri.origin, "https://wa.me");
  assert.equal(uri.pathname, "/");
  assert.equal(uri.searchParams.get("text"), message + "\n\n" + reviewLink);
  assert.deepEqual([...uri.searchParams.keys()], ["text"]);
  assert.equal(reviewShareMessage(reviewLink, DEFAULT_REVIEW_MESSAGE), DEFAULT_REVIEW_MESSAGE + "\n\n" + reviewLink);
  assert.equal(reviewShareMessage(reviewLink, "  "), reviewLink);
  assert.equal(whatsAppReviewShareUri("https://example.org", message), null);
  assert.equal(whatsAppReviewShareUri(reviewLink, "a".repeat(501)), null);
  assert.equal(whatsAppReviewShareUri(reviewLink, "\ud800"), null);
});

test("the downloadable SVG QR code decodes to the exact authorized review URI", () => {
  for (const link of [reviewLink, shortReviewLink]) {
    const qr = buildReviewQr(link);
    assert.ok(qr);
    assert.ok(qr.size > 21);
    assert.ok(qr.downloadUri.startsWith("data:image/svg+xml;charset=utf-8,"));
    const downloaded = decodeURIComponent(qr.downloadUri.split(",")[1]);
    assert.ok(downloaded.includes(`viewBox="0 0 ${qr.size} ${qr.size}"`));
    const path = /<path d="([^"]+)"/.exec(downloaded)?.[1];
    assert.equal(path, qr.path);
    assert.ok(path);

    const scale = 8;
    const width = qr.size * scale;
    const image = new Uint8ClampedArray(width * width * 4).fill(255);
    const matches = [...path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)];
    assert.equal(matches.map((item) => item[0]).join(""), path);
    for (const [, xText, yText, lengthText, backwardsText] of matches) {
      const x = Number(xText);
      const y = Number(yText);
      const length = Number(lengthText);
      assert.equal(lengthText, backwardsText);
      assert.ok(x >= 4 && y >= 4 && x + length <= qr.size - 4 && y < qr.size - 4);
      for (let row = y * scale; row < (y + 1) * scale; row++) {
        for (let col = x * scale; col < (x + length) * scale; col++) {
          const index = (row * width + col) * 4;
          image[index] = image[index + 1] = image[index + 2] = 0;
        }
      }
    }
    const decoded = jsQR(image, width, width);
    assert.equal(decoded?.data, link);
  }
});
