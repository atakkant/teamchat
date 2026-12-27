import { type AlertContext, handleAlert } from "./incidents";
import { parseSentry } from "./sources";
import type { AlertInfo, Env, Severity } from "./types";

// ---------- Tokens ----------

export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Payload parsing ----------

export function normalizeSeverity(raw: unknown): Severity {
  const s = String(raw ?? "").toLowerCase();
  if (/^(resolved|ok|recovered|up|success|green)$/.test(s)) return "resolved";
  if (/^(critical|crit|error|err|fatal|emergency|alert|high|p1|page|down|firing|red)$/.test(s)) return "critical";
  if (/^(warning|warn|medium|p2|p3|degraded|yellow)$/.test(s)) return "warning";
  return "info";
}

interface ParsedAlert {
  severity: Severity;
  title: string;
  text: string;
  key?: string | null;
  ignore?: string; // recognised, but nothing to post (e.g. a Sentry issue was assigned)
}

type Json = Record<string, unknown>;

export class InvalidAlertJson extends Error {
  constructor() {
    super("The body is sent as JSON but isn't valid JSON");
  }
}
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));

/**
 * Accepts what monitoring tools typically send:
 *  - plain text body
 *  - generic JSON: { title, text|message|description, severity|level|status }
 *  - Prometheus Alertmanager / Grafana alerting: { status, alerts: [{ status, labels, annotations }], ... }
 */
export function parseAlertPayload(contentType: string, raw: string, headers?: Headers): ParsedAlert {
  let body: Json;
  if (!contentType.includes("json")) {
    // Browsers send error reports as text/plain JSON (navigator.sendBeacon can't set a JSON
    // content type without a CORS preflight). Accept that when it's clearly an alert object.
    const text = raw.trim();
    let asJson: unknown = null;
    if (text.startsWith("{")) {
      try {
        asJson = JSON.parse(text);
      } catch {
        /* plain text that happens to start with { */
      }
    }
    const o = asJson && typeof asJson === "object" ? (asJson as Json) : null;
    if (!o || typeof o.title !== "string") return { severity: "info", title: text.split("\n")[0].slice(0, 120), text };
    body = o;
  } else {
    try {
      body = JSON.parse(raw) as Json;
    } catch {
      // Refuse rather than guess: posting it as "info" quietly turned broken critical alerts into
      // ones that never page anyone. The sender sees the 400 and can fix its JSON.
      throw new InvalidAlertJson();
    }
  }
  if (!body || typeof body !== "object") throw new InvalidAlertJson();

  const sentry = parseSentry(headers?.get("Sentry-Hook-Resource") ?? null, body);
  if (sentry) return sentry;

  // Alertmanager / Grafana unified alerting
  if (Array.isArray(body.alerts)) {
    const alerts = body.alerts as Json[];
    const firing = alerts.filter((a) => a.status !== "resolved");
    const common = (body.commonLabels ?? {}) as Json;
    const severityLabel = common.severity ?? (firing[0]?.labels as Json | undefined)?.severity;
    const severity: Severity =
      body.status === "resolved" || firing.length === 0
        ? "resolved"
        : severityLabel
          ? normalizeSeverity(severityLabel)
          : "critical"; // a firing alert with no severity label is treated as critical
    const lines = alerts.slice(0, 10).map((a) => {
      const labels = (a.labels ?? {}) as Json;
      const ann = (a.annotations ?? {}) as Json;
      const name = str(labels.alertname ?? "alert");
      const where = str(labels.instance ?? labels.job ?? labels.service ?? "");
      const detail = str(ann.summary ?? ann.description ?? ann.message ?? "");
      return `${a.status === "resolved" ? "✓" : "•"} ${name}${where ? ` (${where})` : ""}${detail ? `: ${detail}` : ""}`;
    });
    if (alerts.length > 10) lines.push(`…and ${alerts.length - 10} more`);
    const title = str(body.title ?? common.alertname ?? (alerts[0]?.labels as Json | undefined)?.alertname ?? "Alert");
    return { severity, title: title.slice(0, 200), text: lines.join("\n"), key: str(body.groupKey ?? "") || null };
  }

  const text = str(body.text ?? body.message ?? body.description ?? body.body ?? body.details ?? "");
  const title = str(body.title ?? body.subject ?? body.summary ?? body.name ?? text.split("\n")[0] ?? "Alert");
  return {
    severity: normalizeSeverity(body.severity ?? body.level ?? body.priority ?? body.status),
    title: title.slice(0, 200),
    text: text === title ? "" : text,
    key: str(body.key ?? body.dedup_key ?? body.fingerprint ?? body.groupKey ?? "").slice(0, 200) || null,
  };
}

// ---------- Posting into a channel ----------

/**
 * Posts an alert from a webhook, monitor or heartbeat. Critical and warning alerts open an incident
 * (or fold into the open one); see incidents.ts.
 */
export async function postAlert(
  env: Env,
  channelId: string,
  bot: { id: string; name: string },
  alert: AlertInfo,
  text: string,
  ctx: AlertContext = {},
): Promise<boolean> {
  return handleAlert(env, channelId, bot, alert, text, ctx);
}

// ---------- Uptime monitors ----------

const FAILURES_BEFORE_DOWN = 2; // two failed checks in a row (about 2 minutes) before alerting
const CHECK_TIMEOUT_MS = 10_000;
// Stay well under per-invocation subrequest limits. Each run takes the least recently checked monitor
// of every workspace first, then the second of each, and so on, so a workspace with many monitors
// slows down only its own checks. Workspaces are also capped at 25 monitors (index.ts).
const MAX_MONITORS_PER_RUN = 40;

interface MonitorRow {
  id: string;
  channel_id: string;
  name: string;
  url: string;
  keyword: string | null;
  status: "unknown" | "up" | "down";
  fail_count: number;
  last_change: number | null;
  server_host: string | null;
}

export interface CheckResult {
  ok: boolean;
  error: string | null;
  latency: number;
  /** Evidence for incidents: the HTTP status, where the redirects ended, the keyword result and the start of a failing body. */
  statusCode?: number;
  finalUrl?: string;
  keywordFound?: boolean | null;
  snippet?: string;
}

const SNIPPET_CHARS = 500;

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 1024 * 1024; // keyword checks read at most 1 MB of the page

/**
 * Why a monitor may not fetch this URL, or null if it may. Monitors run on the server, so without this
 * a workspace admin could make it fetch private or link-local addresses (or this server itself).
 * Hostnames that resolve to private addresses can't be reached from Cloudflare's network anyway.
 */
export function monitorUrlProblem(url: URL, ownHost?: string): string | null {
  if (url.protocol !== "https:" && url.protocol !== "http:") return "Only http(s) URLs";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (ownHost && host === ownHost.toLowerCase()) return "A monitor can't check this TeamChat server itself";
  if (host === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return "Private hostnames aren't allowed";
  if (host.startsWith("[")) {
    // IPv6 literal: only global unicast (2000::/3) outside documentation, Teredo and 6to4-mapped ranges.
    const v6 = host.slice(1, -1);
    if (!/^[23][0-9a-f]{0,3}:/.test(v6) || /^2001:(db8|0?:)|^2002:/.test(v6)) return "Private or reserved IP addresses aren't allowed";
    return null;
  }
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/); // the URL parser has already normalised 0x7f.1 etc.
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    const reserved =
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
    if (reserved) return "Private or reserved IP addresses aren't allowed";
  }
  return null;
}

/** Reads up to MAX_BODY_BYTES of a response as text, then stops downloading. */
async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (bytes < MAX_BODY_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text;
}

/** ownHost is this server's hostname: refused for the URL and for every redirect hop. */
export async function checkUrl(url: string, keyword: string | null, ownHost?: string | null): Promise<CheckResult> {
  const started = Date.now();
  try {
    // Follow redirects by hand, so every hop gets the same address check as the URL itself.
    let target = new URL(url);
    let res: Response | null = null;
    for (let hop = 0; ; hop++) {
      const problem = monitorUrlProblem(target, ownHost ?? undefined);
      if (problem) return { ok: false, error: hop ? `Redirected to a blocked address: ${problem}` : problem, latency: Date.now() - started };
      res = await fetch(target.toString(), {
        redirect: "manual",
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
        headers: { "User-Agent": "TeamChat-Uptime/1.0", "Cache-Control": "no-cache" },
      });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("Location") : null;
      if (!location) break;
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) return { ok: false, error: `More than ${MAX_REDIRECTS} redirects`, latency: Date.now() - started };
      target = new URL(location, target);
    }
    const latency = Date.now() - started;
    const base = { latency, statusCode: res.status, finalUrl: target.toString() };
    if (res.status >= 400) {
      const snippet = (await readCapped(res).catch(() => "")).slice(0, SNIPPET_CHARS);
      return { ok: false, error: `HTTP ${res.status} ${res.statusText}`.trim(), ...base, keywordFound: null, snippet };
    }
    if (keyword) {
      const body = await readCapped(res);
      if (!body.includes(keyword)) {
        return { ok: false, error: `Response doesn't contain "${keyword}"`, ...base, keywordFound: false, snippet: body.slice(0, SNIPPET_CHARS) };
      }
      return { ok: true, error: null, ...base, keywordFound: true };
    }
    await res.body?.cancel();
    return { ok: true, error: null, ...base, keywordFound: null };
  } catch (err) {
    const latency = Date.now() - started;
    const e = err as Error;
    const error = e.name === "TimeoutError" ? `No response within ${CHECK_TIMEOUT_MS / 1000}s` : e.message || String(e);
    return { ok: false, error, latency };
  }
}

export function formatDuration(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 1) return "less than a minute";
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"}${h % 24 ? ` ${h % 24} h` : ""}`;
}

/** Runs every minute from the cron trigger. Alerts only on state changes, so a long outage sends one alert. */
export async function runMonitors(env: Env, check = checkUrl): Promise<void> {
  // Monitors added before server_host existed borrow any known one: every monitor is on the same server.
  const { results } = await env.DB.prepare(
    `SELECT id, channel_id, name, url, keyword, status, fail_count, last_change,
            COALESCE(server_host, (SELECT server_host FROM monitors WHERE server_host IS NOT NULL LIMIT 1)) AS server_host
     FROM (
       SELECT m.*, ROW_NUMBER() OVER (
         PARTITION BY c.workspace_id ORDER BY m.last_checked IS NOT NULL, m.last_checked
       ) AS turn
       FROM monitors m JOIN channels c ON c.id = m.channel_id
     )
     ORDER BY turn, last_checked IS NOT NULL, last_checked LIMIT ?`,
  )
    .bind(MAX_MONITORS_PER_RUN)
    .all<MonitorRow>();

  // If an alert can't be posted, its monitor's row isn't updated, so the next run finds the same
  // change and tries again. One monitor failing doesn't stop the others.
  const one = async (m: MonitorRow) => {
    const r = await check(m.url, m.keyword, m.server_host);
    const now = Date.now();
    let status = m.status;
    let failCount = r.ok ? 0 : m.fail_count + 1;
    let changed = false;

    if (r.ok && m.status !== "up") {
      status = "up";
      changed = true;
      if (m.status === "down") {
        const downFor = m.last_change ? ` after ${formatDuration(now - m.last_change)}` : "";
        await postAlert(
          env,
          m.channel_id,
          { id: `monitor:${m.id}`, name: "Uptime monitor" },
          { severity: "resolved", title: `${m.name} is back up`, source: m.name },
          `${m.url} is responding again${downFor} (${r.latency} ms).`,
        );
      }
    } else if (!r.ok && m.status !== "down" && failCount >= FAILURES_BEFORE_DOWN) {
      status = "down";
      changed = true;
      await postAlert(
        env,
        m.channel_id,
        { id: `monitor:${m.id}`, name: "Uptime monitor" },
        { severity: "critical", title: `${m.name} is DOWN`, source: m.name },
        `${m.url}\n${r.error} (failed ${failCount} checks in a row)`,
        {
          evidence: {
            monitor: m.name,
            url: m.url,
            finalUrl: r.finalUrl ?? null,
            statusCode: r.statusCode ?? null,
            error: r.error,
            latencyMs: r.latency,
            keyword: m.keyword,
            keywordFound: r.keywordFound ?? null,
            responseSnippet: r.snippet ?? null,
            failedChecksInARow: failCount,
          },
        },
      );
    }

    await env.DB.prepare(
      `UPDATE monitors SET status = ?, fail_count = ?, last_checked = ?, last_error = ?, last_latency = ?,
         last_change = CASE WHEN ? THEN ? ELSE last_change END
       WHERE id = ?`,
    )
      .bind(status, failCount, now, r.error, r.latency, changed ? 1 : 0, now, m.id)
      .run();
  };
  await Promise.all(results.map((m) => one(m).catch((err) => console.error(`Monitor ${m.id} failed, will try again`, err))));
}
