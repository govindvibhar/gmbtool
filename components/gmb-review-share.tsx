"use client";

import { useId, useMemo, useState } from "react";
import { Copy, Download, ExternalLink, MessageCircle } from "lucide-react";
import { DEFAULT_REVIEW_MESSAGE, reviewShareMessage, validatedGoogleReviewUri, whatsAppReviewShareUri } from "@/lib/gmb/review-link";
import { buildReviewQr } from "@/lib/gmb/review-qr";

const actionClass = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50";

export function GmbReviewShare({ reviewUri }: { reviewUri: string | null }) {
  const messageId = useId();
  const linkId = useId();
  const [message, setMessage] = useState(DEFAULT_REVIEW_MESSAGE);
  const [notice, setNotice] = useState("");
  const link = validatedGoogleReviewUri(reviewUri);
  const qr = useMemo(() => buildReviewQr(link), [link]);
  const shareLink = whatsAppReviewShareUri(link, message);

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setNotice("Clipboard unavailable. Select the text and copy manually.");
    }
  }

  return (
    <section className="space-y-4 rounded-xl border bg-background p-4 sm:p-5" aria-label="Review link and QR code">
      <div>
        <h4 className="text-base font-semibold">Request honest reviews</h4>
        <p className="mt-1 text-sm text-muted-foreground">Share the review link Google returned for this selected business. No messages are sent automatically.</p>
      </div>
      {!link ? (
        <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">Google did not return a supported review link for this location. <a href="https://support.google.com/business/answer/16816815" target="_blank" rel="noopener noreferrer" className="font-medium underline">Get your review link in Google Business Profile.</a></p>
      ) : (
        <>
          <div className="space-y-2">
            <label htmlFor={linkId} className="block text-sm font-medium">Google review link</label>
            <input id={linkId} value={link} readOnly className="w-full rounded-lg border bg-card p-3 text-sm" />
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void copy(link, "Review link")} className={actionClass}><Copy className="size-4" aria-hidden="true" /> Copy link</button>
              <a href={link} target="_blank" rel="noopener noreferrer" className={actionClass}>Open Google link <ExternalLink className="size-4" aria-hidden="true" /></a>
            </div>
          </div>
          {qr ? (
            <div className="flex flex-col items-center gap-4 rounded-lg border p-4 sm:flex-row">
              <svg role="img" aria-label="QR code for the Google review link" viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" className="size-44 shrink-0 border bg-white">
                <rect width={qr.size} height={qr.size} fill="#fff" />
                <path d={qr.path} fill="#000" />
              </svg>
              <div className="space-y-2">
                <p className="text-sm font-medium">Printable review QR code</p>
                <p className="text-xs text-muted-foreground">Download the locally generated SVG. Confirm it opens the correct business before printing or sharing.</p>
                <a href={qr.downloadUri} download="google-review-qr.svg" className={actionClass}><Download className="size-4" aria-hidden="true" /> Download QR code</a>
              </div>
            </div>
          ) : <p className="text-sm text-muted-foreground">QR code could not be generated. You can still copy the review link.</p>}
          <div className="space-y-2">
            <label htmlFor={messageId} className="block text-sm font-medium">Editable review request message</label>
            <textarea id={messageId} rows={4} maxLength={500} value={message} onChange={(event) => { setMessage(event.target.value); setNotice(""); }} className="w-full resize-y rounded-lg border bg-card p-3 text-sm" />
            <p className="text-xs text-muted-foreground">The selected review link is appended. WhatsApp opens an editable draft; choose the recipients and send it yourself.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={!shareLink} onClick={() => { const text = reviewShareMessage(link, message); if (text !== null) void copy(text, "Review request"); }} className={actionClass}><Copy className="size-4" aria-hidden="true" /> Copy request</button>
              {shareLink && <a href={shareLink} target="_blank" rel="noopener noreferrer" className={actionClass}><MessageCircle className="size-4" aria-hidden="true" /> Open WhatsApp draft</a>}
            </div>
          </div>
          {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
        </>
      )}
      <p className="text-xs leading-5 text-muted-foreground">Ask real customers for honest feedback regardless of sentiment. Never offer incentives or pressure customers for positive ratings.</p>
    </section>
  );
}
