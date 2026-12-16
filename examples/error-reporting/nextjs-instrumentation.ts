// TeamChat error reporting for Next.js (App Router, Next 15+): server errors.
// Save as `instrumentation.ts` in your project root (or src/), or merge onRequestError into the
// one you have, and set TEAMCHAT_WEBHOOK_URL in your environment (Vercel: Project → Settings →
// Environment Variables). Keep the URL secret: it isn't sent to browsers.
//
// Next.js calls onRequestError for errors in server components, route handlers, server actions
// and middleware. Repeats of the same error fold into one TeamChat incident.

const sent = new Map<string, number>();

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export async function onRequestError(
  err: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routerKind: string; routePath: string; routeType: string; renderSource?: string },
): Promise<void> {
  const webhook = process.env.TEAMCHAT_WEBHOOK_URL;
  if (!webhook) return;
  const e = err instanceof Error ? err : new Error(String(err));
  const digest = (e as Error & { digest?: string }).digest;
  const frame = (e.stack ?? "").split("\n").find((l) => /^\s+at /.test(l))?.trim().replace(/:\d+(:\d+)?\)?$/, "") ?? "";
  const key = `err:${hash(`${e.name}|${e.message.replace(/\b[0-9a-f]{8,}\b|\d+/gi, "#")}|${frame}|${context.routePath}`)}`;
  const now = Date.now();
  if (now - (sent.get(key) ?? 0) < 60_000) return;
  sent.set(key, now);

  const stack = (e.stack ?? "").split("\n").slice(0, 25).join("\n");
  try {
    await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: `Next.js ${context.routeType} error: ${e.name}: ${e.message}`.slice(0, 200),
        text: [`${request.method} ${request.path}`, `Route: ${context.routePath} (${context.routerKind}, ${context.routeType})`, digest && `Digest: ${digest}`, stack]
          .filter(Boolean)
          .join("\n"),
        severity: "critical",
        key,
        source: "teamchat-snippet",
        runtime: `nextjs ${process.env.NEXT_RUNTIME ?? "nodejs"}`,
        error: { name: e.name, message: e.message, stack, digest },
        context: { path: request.path, method: request.method, ...context },
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // never let error reporting throw
  }
}
