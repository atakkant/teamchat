import { formatDuration, postAlert, sha256Hex } from "./alerts";
import type { Env } from "./types";

export interface HeartbeatRow {
  id: string;
  channel_id: string;
  name: string;
  period_sec: number;
  grace_sec: number;
  status: "new" | "up" | "late" | "failed";
  last_ping: number | null;
  last_change: number | null;
  created_at: number;
}

const bot = (h: { id: string }) => ({ id: `heartbeat:${h.id}`, name: "Heartbeat" });
const every = (sec: number) => formatDuration(sec * 1000);

/**
 * A job checked in. `failed` = it called /fail to report an error.
 * Returns false for an unknown token.
 */
export async function recordPing(env: Env, token: string, failed: boolean, message: string): Promise<boolean> {
  const h = await env.DB.prepare(
    `SELECT id, channel_id, name, period_sec, grace_sec, status, last_ping, last_change, created_at
     FROM heartbeats WHERE token_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<HeartbeatRow>();
  if (!h) return false;

  const now = Date.now();
  const detail = message.trim().slice(0, 2000);

  if (failed) {
    // Every reported failure is an alert. While the incident is open, later failures fold into it.
    await postAlert(
      env,
      h.channel_id,
      bot(h),
      { severity: "critical", title: `${h.name} reported a failure`, source: h.name },
      detail || "The job called its /fail URL.",
      { payload: message || undefined, evidence: { heartbeat: h.name, periodSec: h.period_sec, lastPing: h.last_ping } },
    );
    await env.DB.prepare(
      `UPDATE heartbeats SET status = 'failed', last_ping = ?, last_message = ?,
         last_change = CASE WHEN status = 'failed' THEN last_change ELSE ? END
       WHERE id = ?`,
    )
      .bind(now, detail || null, now, h.id)
      .run();
    return true;
  }

  if (h.status === "late" || h.status === "failed") {
    const since = h.last_change ? ` after ${formatDuration(now - h.last_change)}` : "";
    await postAlert(
      env,
      h.channel_id,
      bot(h),
      { severity: "resolved", title: `${h.name} is checking in again`, source: h.name },
      h.status === "late" ? `Received a check-in${since}.` : `The job succeeded${since}.`,
    );
  }
  await env.DB.prepare(
    `UPDATE heartbeats SET status = 'up', last_ping = ?, last_message = NULL,
       last_change = CASE WHEN status = 'up' THEN last_change ELSE ? END
     WHERE id = ?`,
  )
    .bind(now, now, h.id)
    .run();
  return true;
}

/**
 * Runs every minute from the cron trigger. A heartbeat is overdue when nothing arrived within
 * period + grace of its last ping (or of its creation, if it never pinged). One alert per miss.
 */
export async function checkHeartbeats(env: Env, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare(
    // Overdue heartbeats, most overdue first, taking turns between workspaces so one can't crowd out the rest.
    `SELECT id, channel_id, name, period_sec, grace_sec, status, last_ping, last_change, created_at FROM (
       SELECT h.*, COALESCE(h.last_ping, h.created_at) + (h.period_sec + h.grace_sec) * 1000 AS due,
              ROW_NUMBER() OVER (
                PARTITION BY c.workspace_id ORDER BY COALESCE(h.last_ping, h.created_at) + (h.period_sec + h.grace_sec) * 1000
              ) AS turn
       FROM heartbeats h JOIN channels c ON c.id = h.channel_id
       WHERE h.status IN ('new', 'up') AND ?1 > COALESCE(h.last_ping, h.created_at) + (h.period_sec + h.grace_sec) * 1000
     )
     ORDER BY turn, due
     LIMIT 100`,
  )
    .bind(now)
    .all<HeartbeatRow>();

  // If an alert can't be posted, its heartbeat stays overdue and the next run tries again. One
  // failing doesn't stop the others.
  const one = async (h: HeartbeatRow) => {
    const text = h.last_ping
      ? `Expected a check-in every ${every(h.period_sec)}. The last one was ${formatDuration(now - h.last_ping)} ago.`
      : `It was set up ${formatDuration(now - h.created_at)} ago and has never checked in. Is the job calling its URL?`;
    await postAlert(
      env,
      h.channel_id,
      bot(h),
      { severity: "critical", title: `${h.name} missed its check-in`, source: h.name },
      text,
      { evidence: { heartbeat: h.name, periodSec: h.period_sec, graceSec: h.grace_sec, lastPing: h.last_ping } },
    );
    await env.DB.prepare(`UPDATE heartbeats SET status = 'late', last_change = ? WHERE id = ?`).bind(now, h.id).run();
  };
  for (const h of results) await one(h).catch((err) => console.error(`Heartbeat ${h.id} failed, will try again`, err));
}
