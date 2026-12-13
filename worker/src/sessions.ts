import { newToken, sha256Hex } from "./alerts";
import type { Env } from "./types";

/** A session ends after 14 days without use, and 90 days after sign-in at the latest. */
export const SESSION_IDLE_MS = 14 * 86400_000;
export const SESSION_MAX_MS = 90 * 86400_000;
/** last_used is written at most this often, so normal traffic doesn't write to D1 on every request. */
const TOUCH_EVERY_MS = 3600_000;

export interface SessionUser {
  sub: string; // user id
  name: string;
  sid: string; // session id
}

interface SessionRow {
  id: string;
  user_id: string;
  name: string;
  created_at: number;
  last_used: number;
}

/** Creates a session and returns its token. The token is random; only its hash is stored. */
export async function createSession(env: Env, userId: string, device: string | null): Promise<string> {
  const token = `tc_${newToken()}${newToken()}`;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO sessions (id, token_hash, user_id, device, created_at, last_used, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(crypto.randomUUID(), await sha256Hex(token), userId, device, now, now, now + SESSION_IDLE_MS)
    .run();
  return token;
}

const SELECT = `SELECT s.id, s.user_id, u.name, s.created_at, s.last_used
                FROM sessions s JOIN users u ON u.id = s.user_id`;

async function touch(env: Env, row: SessionRow): Promise<SessionUser> {
  const now = Date.now();
  if (now - row.last_used > TOUCH_EVERY_MS) {
    const expires = Math.min(now + SESSION_IDLE_MS, row.created_at + SESSION_MAX_MS);
    await env.DB.prepare(`UPDATE sessions SET last_used = ?, expires_at = ? WHERE id = ?`).bind(now, expires, row.id).run();
  }
  return { sub: row.user_id, name: row.name, sid: row.id };
}

/** The signed-in user for a session token, or null if it's unknown, expired or revoked. */
export async function authenticate(env: Env, token: string): Promise<SessionUser | null> {
  if (!token.startsWith("tc_")) return null;
  const row = await env.DB.prepare(`${SELECT} WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`)
    .bind(await sha256Hex(token), Date.now())
    .first<SessionRow>();
  return row ? touch(env, row) : null;
}

/** Same check by session id (used for WebSocket tickets, which carry the session id). */
export async function sessionById(env: Env, sid: string): Promise<SessionUser | null> {
  const row = await env.DB.prepare(`${SELECT} WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ?`)
    .bind(sid, Date.now())
    .first<SessionRow>();
  return row ? touch(env, row) : null;
}

export async function listSessions(env: Env, userId: string) {
  const { results } = await env.DB.prepare(
    `SELECT id, device, created_at AS createdAt, last_used AS lastUsed, expires_at AS expiresAt
     FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_used DESC`,
  )
    .bind(userId, Date.now())
    .all();
  return results;
}

export async function revokeSession(env: Env, userId: string, sid: string): Promise<boolean> {
  const [r] = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL`).bind(Date.now(), sid, userId),
    // A signed-out device stops getting pushes, even if the app couldn't unregister itself.
    env.DB.prepare(`DELETE FROM push_tokens WHERE session_id = ? AND user_id = ?`).bind(sid, userId),
  ]);
  return r.meta.changes > 0;
}

/** Signs a user out everywhere (optionally keeping one session, e.g. the device asking). */
export async function revokeAllSessions(env: Env, userId: string, keepSid?: string): Promise<number> {
  const [r] = await env.DB.batch([
    env.DB.prepare(`UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?`).bind(Date.now(), userId, keepSid ?? ""),
    env.DB.prepare(`DELETE FROM push_tokens WHERE user_id = ? AND (session_id IS NULL OR session_id != ?)`).bind(userId, keepSid ?? ""),
  ]);
  return r.meta.changes;
}

/** A short label for the sessions list, e.g. "Android app" or "Chrome on Windows". */
export function deviceLabel(req: Request): string | null {
  const ua = req.headers.get("User-Agent") ?? "";
  if (!ua) return null;
  if (/okhttp|Expo|Dalvik/i.test(ua)) return "Android app";
  if (/CFNetwork|Darwin/i.test(ua) && !/Mozilla/.test(ua)) return "iOS app";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  if (browser || os) return [browser, os].filter(Boolean).join(" on ");
  return ua.slice(0, 60);
}
