"use client";
// TeamChat error reporting for Next.js (App Router): errors in the browser.
// Save as `app/global-error.tsx` (it catches errors the other error boundaries don't), and add the
// same useEffect to your `app/error.tsx` files if you have them.
//
// Browser code can't keep a secret (the URL is visible to anyone who opens your site), so create a
// separate webhook with "Used by: a web page" and put it in NEXT_PUBLIC_TEAMCHAT_BROWSER_WEBHOOK_URL.
// TeamChat accepts only warnings and info from it, never "critical" or "resolved", and limits it to
// 20 alerts a minute. Never use a server's webhook here.
import { useEffect } from "react";

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function reportBrowserError(error: Error & { digest?: string }) {
  const webhook = process.env.NEXT_PUBLIC_TEAMCHAT_BROWSER_WEBHOOK_URL;
  if (!webhook || typeof window === "undefined") return;
  const key = `err:${hash(`${error.name}|${error.message.replace(/\b[0-9a-f]{8,}\b|\d+/gi, "#")}`)}`;
  const seen = `teamchat:${key}`;
  try {
    if (Date.now() - Number(sessionStorage.getItem(seen) ?? 0) < 60_000) return;
    sessionStorage.setItem(seen, String(Date.now()));
  } catch {
    /* storage blocked */
  }
  const body = JSON.stringify({
    title: `Browser error: ${error.name}: ${error.message}`.slice(0, 200),
    text: [`Page: ${location.pathname}`, error.digest && `Digest: ${error.digest}`, `Browser: ${navigator.userAgent}`, (error.stack ?? "").split("\n").slice(0, 15).join("\n")]
      .filter(Boolean)
      .join("\n"),
    severity: "warning",
    key,
    source: "teamchat-snippet",
    runtime: "nextjs browser",
  });
  // text/plain so the browser sends it without a CORS preflight.
  if (!navigator.sendBeacon?.(webhook, new Blob([body], { type: "text/plain" }))) {
    fetch(webhook, { method: "POST", mode: "no-cors", keepalive: true, headers: { "Content-Type": "text/plain" }, body }).catch(() => {});
  }
}

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => reportBrowserError(error), [error]);
  return (
    <html>
      <body>
        <h2>Something went wrong.</h2>
        <button onClick={() => reset()}>Try again</button>
      </body>
    </html>
  );
}
