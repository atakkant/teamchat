import { storedChannelStorage } from "./channel-storage";
import type { Env } from "./types";

/**
 * Who watches TeamChat itself? Monitors, heartbeats and reminders all depend on the job that runs
 * every minute. GET /api/health answers 200 only while that job is running without errors, so
 * something outside Cloudflare can check it.
 */
const LATE_AFTER_MS = 5 * 60_000;

export async function recordCronRun(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO server_keys (name, value, created_at) VALUES ('cron_ok', ?1, ?2) ON CONFLICT(name) DO UPDATE SET value = ?1`,
  )
    .bind(String(now), now)
    .run();
}

export async function health(env: Env, now = Date.now()) {
  const row = await env.DB.prepare(`SELECT value FROM server_keys WHERE name = 'cron_ok'`).first<{ value: string }>();
  const last = row ? Number(row.value) : null;
  const storage = await storedChannelStorage(env);
  return {
    ok: last !== null && now - last < LATE_AFTER_MS,
    lastGoodRun: last === null ? null : new Date(last).toISOString(),
    secondsAgo: last === null ? null : Math.max(0, Math.round((now - last) / 1000)),
    channelStorage: storage === null ? null : storage || "default",
  };
}
