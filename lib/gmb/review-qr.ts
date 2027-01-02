import qrcode from "qrcode-generator";
import { validatedGoogleReviewUri } from "./review-link";

export interface ReviewQr {
  size: number;
  path: string;
  downloadUri: string;
}

export function buildReviewQr(value: unknown): ReviewQr | null {
  const reviewUri = validatedGoogleReviewUri(value);
  if (!reviewUri) return null;

  try {
    const qr = qrcode(0, "M");
    qr.addData(reviewUri, "Byte");
    qr.make();

    const modules = qr.getModuleCount();
    const margin = 4;
    const size = modules + margin * 2;
    const runs: string[] = [];
    for (let row = 0; row < modules; row++) {
      for (let col = 0; col < modules; ) {
        if (!qr.isDark(row, col)) {
          col++;
          continue;
        }
        const start = col;
        while (col < modules && qr.isDark(row, col)) col++;
        runs.push(`M${start + margin} ${row + margin}h${col - start}v1h-${col - start}z`);
      }
    }
    const path = runs.join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="512" height="512" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
    return { size, path, downloadUri: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` };
  } catch {
    return null;
  }
}
