import { type ApiToken, tokenChannels } from "./tokens";
import type { Env } from "./types";

/**
 * What API tokens can do. The REST endpoints (/api/v1/*) and the MCP server share these, so both
 * see exactly the same data with the same limits. Every function only ever reads the token's own
 * channels.
 */

export async function describeToken(env: Env, token: ApiToken) {
  return {
    id: token.id,
    name: token.name,
    workspaceId: token.workspaceId,
    scopes: token.scopes,
    channels: await tokenChannels(env, token),
  };
}

/** Uptime monitors and heartbeats in the token's channels. Heartbeat URLs are secrets and never included. */
export async function listMonitors(env: Env, token: ApiToken) {
  const channels = await tokenChannels(env, token);
  const ids = JSON.stringify(channels.map((c) => c.id));
  const names = new Map(channels.map((c) => [c.id, c.name]));
  const [monitors, heartbeats] = await Promise.all([
    env.DB.prepare(
      `SELECT id, channel_id, name, url, keyword, status, last_checked, last_change, last_error, last_latency
       FROM monitors WHERE channel_id IN (SELECT value FROM json_each(?)) ORDER BY name`,
    )
      .bind(ids)
      .all<{
        id: string;
        channel_id: string;
        name: string;
        url: string;
        keyword: string | null;
        status: string;
        last_checked: number | null;
        last_change: number | null;
        last_error: string | null;
        last_latency: number | null;
      }>(),
    env.DB.prepare(
      `SELECT id, channel_id, name, period_sec, grace_sec, status, last_ping, last_change, last_message
       FROM heartbeats WHERE channel_id IN (SELECT value FROM json_each(?)) ORDER BY name`,
    )
      .bind(ids)
      .all<{
        id: string;
        channel_id: string;
        name: string;
        period_sec: number;
        grace_sec: number;
        status: string;
        last_ping: number | null;
        last_change: number | null;
        last_message: string | null;
      }>(),
  ]);
  return {
    monitors: monitors.results.map((m) => ({
      id: m.id,
      channel: names.get(m.channel_id),
      name: m.name,
      url: m.url,
      keyword: m.keyword,
      status: m.status,
      lastChecked: m.last_checked,
      lastChange: m.last_change,
      lastError: m.last_error,
      latencyMs: m.last_latency,
    })),
    heartbeats: heartbeats.results.map((h) => ({
      id: h.id,
      channel: names.get(h.channel_id),
      name: h.name,
      periodSec: h.period_sec,
      graceSec: h.grace_sec,
      status: h.status,
      lastPing: h.last_ping,
      lastChange: h.last_change,
      lastMessage: h.last_message,
    })),
  };
}
