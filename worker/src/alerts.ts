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
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));

/**
 * Accepts what monitoring tools typically send:
 *  - plain text body
 *  - generic JSON: { title, text|message|description, severity|level|status }
 *  - Prometheus Alertmanager / Grafana alerting: { status, alerts: [{ status, labels, annotations }], ... }
 */
export function parseAlertPayload(contentType: string, raw: string): ParsedAlert {
  if (!contentType.includes("json")) {
    const text = raw.trim();
    return { severity: "info", title: text.split("\n")[0].slice(0, 120), text };
  }

  let body: Json;
  try {
    body = JSON.parse(raw) as Json;
  } catch {
    return { severity: "info", title: "Webhook", text: raw.trim() };
  }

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

interface ChannelRow {
  id: string;
  name: string;
  kind: string;
  workspace_id: string | null;
}

/** Posts an alert message into a channel through its Durable Object (so it's stored, broadcast and pushed). */
export async function postAlert(
  env: Env,
  channelId: string,
  bot: { id: string; name: string },
  alert: AlertInfo,
  text: string,
): Promise<boolean> {
  const ch = await env.DB.prepare(`SELECT id, name, kind, workspace_id FROM channels WHERE id = ?`).bind(channelId).first<ChannelRow>();
  if (!ch) return false;
  const stub = env.CHANNEL.get(env.CHANNEL.idFromName(ch.id));
  const res = await stub.fetch("https://channel/post", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-User-Id": `bot:${bot.id}`,
      "X-User-Name": bot.name,
      "X-Channel-Id": ch.id,
      "X-Channel-Name": ch.name,
      "X-Channel-Kind": ch.kind,
      "X-Workspace-Id": ch.workspace_id ?? "default",
    },
    body: JSON.stringify({ text, alert }),
  });
  return res.ok;
}

// ---------- Uptime monitors ----------

const FAILURES_BEFORE_DOWN = 2; // two failed checks in a row (about 2 minutes) before alerting
const CHECK_TIMEOUT_MS = 10_000;
// Stay well under per-invocation subrequest limits. Monitors are checked oldest-first, so with more
// than this many across all workspaces each one is simply checked less often than once a minute.
// A hosted, multi-tenant setup would want a per-workspace cap or a queue here.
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
}

export interface CheckResult {
  ok: boolean;
  error: string | null;
  latency: number;
}

export async function checkUrl(url: string, keyword: string | null): Promise<CheckResult> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      headers: { "User-Agent": "TeamChat-Uptime/1.0", "Cache-Control": "no-cache" },
    });
    const latency = Date.now() - started;
    if (res.status >= 400) return { ok: false, error: `HTTP ${res.status} ${res.statusText}`.trim(), latency };
    if (keyword) {
      const body = await res.text();
      if (!body.includes(keyword)) return { ok: false, error: `Response doesn't contain "${keyword}"`, latency };
    } else {
      await res.body?.cancel();
    }
    return { ok: true, error: null, latency };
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
  const { results } = await env.DB.prepare(
    `SELECT id, channel_id, name, url, keyword, status, fail_count, last_change FROM monitors
     ORDER BY last_checked IS NOT NULL, last_checked LIMIT ?`,
  )
    .bind(MAX_MONITORS_PER_RUN)
    .all<MonitorRow>();

  await Promise.all(
    results.map(async (m) => {
      const r = await check(m.url, m.keyword);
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
        );
      }

      await env.DB.prepare(
        `UPDATE monitors SET status = ?, fail_count = ?, last_checked = ?, last_error = ?, last_latency = ?,
           last_change = CASE WHEN ? THEN ? ELSE last_change END
         WHERE id = ?`,
      )
        .bind(status, failCount, now, r.error, r.latency, changed ? 1 : 0, now, m.id)
        .run();
    }),
  );
}
