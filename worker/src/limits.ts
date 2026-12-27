import type { Provider } from "./ai";
import type { Env } from "./types";

/**
 * Fixed-window counters in D1. `hit` counts one event and returns false once `limit` events
 * have already been counted in the current window. The upsert is a single statement, so
 * concurrent requests can't both slip under the limit.
 */
export async function hit(env: Env, key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
  if (limit <= 0) return false;
  const window = Math.floor(now / windowMs);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ?
     RETURNING count`,
  )
    .bind(`${key}:${window}`, (window + 1) * windowMs, limit)
    .first<{ count: number }>();
  return row !== null;
}

/** True if `limit` events were already counted in the current window (counts nothing itself). */
export async function isLimited(env: Env, key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT count FROM rate_limits WHERE key = ?`)
    .bind(`${key}:${Math.floor(now / windowMs)}`)
    .first<{ count: number }>();
  return (row?.count ?? 0) >= limit;
}

/** Gives back one event (used when a later check in the same request fails). */
async function refund(env: Env, key: string, windowMs: number, now: number): Promise<void> {
  await env.DB.prepare(`UPDATE rate_limits SET count = count - 1 WHERE key = ? AND count > 0`)
    .bind(`${key}:${Math.floor(now / windowMs)}`)
    .run();
}

export async function cleanupLimits(env: Env, now = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM rate_limits WHERE expires_at < ?`).bind(now),
    // Expired or revoked sessions are kept for a week (so "signed out" can still be explained), then deleted.
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1 OR revoked_at < ?1`).bind(now - 7 * 86400_000),
  ]);
}

const MINUTE = 60_000;
const DAY = 86400_000;

export function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : fallback;
}

export function aiLimits(env: Env) {
  return {
    perMinute: num(env.AI_LIMIT_PER_MINUTE, 5),
    perDay: num(env.AI_LIMIT_PER_DAY, 50),
    claudePerDay: num(env.AI_LIMIT_CLAUDE_PER_DAY, 20),
    workspacePerDay: num(env.AI_LIMIT_WORKSPACE_PER_DAY, 300),
    // A ceiling for the whole server, so many accounts or workspaces can't add up to an unbounded bill.
    serverPerDay: num(env.AI_LIMIT_SERVER_PER_DAY, 1000),
  };
}

/**
 * Counts one AI reply against the asking person's quota and their workspace's quota.
 * Returns null if it's allowed, or a message explaining which limit was hit.
 */
export async function takeAIQuota(
  env: Env,
  q: { userId: string; workspaceId: string; provider: Provider; agentName: string },
  now = Date.now(),
): Promise<string | null> {
  const l = aiLimits(env);
  const checks: { key: string; limit: number; window: number; message: string }[] = [
    {
      key: `ai:user:${q.userId}:min`,
      limit: l.perMinute,
      window: MINUTE,
      message: `Slow down a little: you can ask the AI teammates ${l.perMinute} times a minute. Try again in a minute.`,
    },
    {
      key: `ai:user:${q.userId}:day`,
      limit: l.perDay,
      window: DAY,
      message: `You've used your ${l.perDay} AI requests for today. The limit resets at midnight UTC.`,
    },
  ];
  if (q.provider === "anthropic") {
    checks.push({
      key: `ai:user:${q.userId}:claude:day`,
      limit: l.claudePerDay,
      window: DAY,
      message: `You've used your ${l.claudePerDay} ${q.agentName} requests for today (it's the most expensive model). @llama is still available; the limit resets at midnight UTC.`,
    });
  }
  checks.push({
    key: `ai:ws:${q.workspaceId}:day`,
    limit: l.workspacePerDay,
    window: DAY,
    message: `This workspace has used its ${l.workspacePerDay} AI requests for today. The limit resets at midnight UTC.`,
  });
  checks.push({
    key: `ai:server:day`,
    limit: l.serverPerDay,
    window: DAY,
    message: `The AI teammates have reached this server's limit for today. The limit resets at midnight UTC.`,
  });

  const taken: typeof checks = [];
  for (const c of checks) {
    if (!(await hit(env, c.key, c.limit, c.window, now))) {
      for (const t of taken) await refund(env, t.key, t.window, now);
      return c.message;
    }
    taken.push(c);
  }
  return null;
}
