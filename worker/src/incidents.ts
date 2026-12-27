import { redact, redactPayload } from "./redact";
import type { AlertInfo, ChatMessage, Env, Severity } from "./types";

/**
 * Incidents. A critical or warning alert opens one; repeats of the same alert (same channel, source
 * and key) fold into it instead of posting again, so an error storm is one incident and one push.
 * A webhook alert without a key is grouped by its title (see groupKeyFor). A RESOLVED alert closes it, using the same matching rule as auto-resolve always has: with a key,
 * the incidents with that key; without one, every open incident from that source.
 *
 * The first alert message is the incident's card in the channel. Reminders (pending_alerts) still
 * work per message and carry the incident id, so acknowledging or resolving the incident stops them.
 */

export type IncidentStatus = "open" | "acknowledged" | "resolved";

export interface IncidentRow {
  id: string;
  workspace_id: string;
  channel_id: string;
  source_id: string;
  source_type: string;
  source_ref: string | null;
  source_name: string;
  group_key: string;
  title: string;
  severity: "critical" | "warning";
  status: IncidentStatus;
  message_id: string | null;
  alert_count: number;
  opened_at: number;
  last_alert_at: number;
  acked_at: number | null;
  acked_by: string | null;
  resolved_at: number | null;
  resolved_by: string | null;
  triage_state: string | null;
}

/** Extra context stored with an alert: the sender's raw payload and, for monitors, the check result. */
export interface AlertContext {
  payload?: string;
  evidence?: Record<string, unknown>;
}

interface ChannelRow {
  id: string;
  name: string;
  kind: string;
  workspace_id: string | null;
}

const MAX_REPEAT_EVENTS = 20; // later repeats only bump the count
const MAX_TEXT = 4000;

export class IncidentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function sourceOf(botId: string): { type: string; ref: string | null } {
  const m = botId.match(/^(hook|monitor|heartbeat):(.+)$/);
  if (!m) return { type: "other", ref: null };
  return { type: m[1] === "hook" ? "webhook" : m[1], ref: m[2] };
}

const TITLE_KEY = "~title:"; // derived from the title
const SENT_KEY = "~key:"; // a sender's key that starts with "~", escaped so it can't pass for a derived one

/**
 * What decides whether two alerts are the same problem. The sender's key, if there is one. Without
 * one, a webhook can report many unrelated problems, so its title decides: lowercase, with numbers
 * and long hex ids left out ("Job 41 failed" and "Job 42 failed" are the same). A monitor or a
 * heartbeat watches one thing, so it has one incident however its alerts are worded.
 */
export function groupKeyFor(sourceType: string, key: string | null | undefined, title: string): string {
  if (key) return key.startsWith("~") ? SENT_KEY + key : key;
  if (sourceType !== "webhook") return "";
  const normal = title
    .toLowerCase()
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\b[0-9a-f]{8,}\b|\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  return TITLE_KEY + normal;
}

/** The key as the sender wrote it, or null if it sent none. */
function sentKey(groupKey: string): string | null {
  if (groupKey.startsWith(SENT_KEY)) return groupKey.slice(SENT_KEY.length);
  return groupKey.startsWith(TITLE_KEY) ? null : groupKey || null;
}

async function channelRow(env: Env, channelId: string): Promise<ChannelRow | null> {
  return env.DB.prepare(`SELECT id, name, kind, workspace_id FROM channels WHERE id = ?`).bind(channelId).first<ChannelRow>();
}

/** Posts a message into a channel through its Durable Object (stored, broadcast and pushed). */
export async function postToChannel(
  env: Env,
  ch: ChannelRow,
  author: { userId: string; userName: string },
  text: string,
  alert: AlertInfo | null = null,
): Promise<ChatMessage | null> {
  const stub = env.CHANNEL.get(env.CHANNEL.idFromName(ch.id));
  const res = await stub.fetch("https://channel/post", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-User-Id": author.userId,
      "X-User-Name": author.userName,
      "X-Channel-Id": ch.id,
      "X-Channel-Name": ch.name,
      "X-Channel-Kind": ch.kind,
      "X-Workspace-Id": ch.workspace_id ?? "default",
    },
    body: JSON.stringify({ text, alert }),
  });
  if (!res.ok) return null;
  return ((await res.json()) as { message: ChatMessage }).message;
}

async function addEvent(env: Env, incidentId: string, type: string, actor: string | null, text: string | null, data?: unknown) {
  await env.DB.prepare(`INSERT INTO incident_events (incident_id, at, type, actor, text, data) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(incidentId, Date.now(), type, actor, text ? text.slice(0, MAX_TEXT) : null, data === undefined ? null : JSON.stringify(data))
    .run();
}

function eventData(messageId: string | null, ctx: AlertContext) {
  return {
    messageId,
    payload: ctx.payload ? redactPayload(ctx.payload) : undefined,
    evidence: ctx.evidence ? JSON.parse(redact(JSON.stringify(ctx.evidence))) : undefined,
  };
}

/** Called after an incident opens (set by the AI triage milestone; a no-op until then). */
export type OnIncidentOpened = (env: Env, incident: IncidentRow) => Promise<void>;
let onOpened: OnIncidentOpened | null = null;
export function setOnIncidentOpened(fn: OnIncidentOpened) {
  onOpened = fn;
}

/**
 * Handles an alert from a webhook, monitor or heartbeat: opens, folds into, or resolves an incident,
 * and posts the alert message when one is needed. Returns false if the channel doesn't exist.
 */
export async function handleAlert(
  env: Env,
  channelId: string,
  bot: { id: string; name: string },
  alert: AlertInfo,
  text: string,
  ctx: AlertContext = {},
): Promise<boolean> {
  const ch = await channelRow(env, channelId);
  if (!ch) return false;
  const author = { userId: `bot:${bot.id}`, userName: bot.name };
  const workspaceId = ch.workspace_id ?? "default";

  // Test alerts and info messages don't open incidents.
  if (bot.id.startsWith("test:") || alert.severity === "info") {
    await postToChannel(env, ch, author, text, alert);
    return true;
  }

  const now = Date.now();
  const src = sourceOf(bot.id);
  const groupKey = groupKeyFor(src.type, alert.key, redact(alert.title));

  if (alert.severity === "resolved") {
    const { results: closed } = await env.DB.prepare(
      `UPDATE incidents SET status = 'resolved', resolved_at = ?, resolved_by = ?
       WHERE channel_id = ? AND source_id = ? AND status != 'resolved' ${alert.key ? "AND group_key = ?" : ""}
       RETURNING id`,
    )
      .bind(...[now, "resolved automatically", ch.id, author.userId, ...(alert.key ? [groupKey] : [])])
      .all<{ id: string }>();
    const msg = await postToChannel(env, ch, author, text, { ...alert, incidentId: closed[0]?.id ?? null });
    for (const { id } of closed) {
      await addEvent(env, id, "resolve", alert.source, `${alert.title}${text ? `\n${redact(text)}` : ""}`, eventData(msg?.id ?? null, ctx));
      const r = await getIncident(env, id);
      if (r) await closeReminders(env, r, "resolved automatically");
      await notifyIncident(env, ch.id, id);
    }
    return true;
  }

  // Critical or warning: open a new incident or fold into the open one, in one statement.
  const row = await env.DB.prepare(
    `INSERT INTO incidents (id, workspace_id, channel_id, source_id, source_type, source_ref, source_name, group_key, title, severity,
                            opened_at, last_alert_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, source_id, group_key) WHERE status != 'resolved'
     DO UPDATE SET alert_count = alert_count + 1, last_alert_at = excluded.last_alert_at
     RETURNING *`,
  )
    .bind(
      crypto.randomUUID(),
      workspaceId,
      ch.id,
      author.userId,
      src.type,
      src.ref,
      alert.source,
      groupKey,
      redact(alert.title).slice(0, 200),
      alert.severity,
      now,
      now,
    )
    .first<IncidentRow>();
  if (!row) return false;

  if (row.alert_count === 1) {
    const msg = await postToChannel(env, ch, author, text, { ...alert, incidentId: row.id });
    if (msg) await env.DB.prepare(`UPDATE incidents SET message_id = ? WHERE id = ?`).bind(msg.id, row.id).run();
    await addEvent(env, row.id, "alert", alert.source, `${alert.title}${text ? `\n${redact(text)}` : ""}`, eventData(msg?.id ?? null, ctx));
    row.message_id = msg?.id ?? null;
    if (onOpened) await onOpened(env, row).catch((err) => console.error("onIncidentOpened failed", err));
    return true;
  }

  // A repeat. A warning that turns critical is worth a new message and push; anything else folds silently.
  if (row.severity === "warning" && alert.severity === "critical") {
    await env.DB.prepare(`UPDATE incidents SET severity = 'critical', status = 'open', acked_at = NULL, acked_by = NULL WHERE id = ?`)
      .bind(row.id)
      .run();
    const msg = await postToChannel(env, ch, author, text, { ...alert, incidentId: row.id });
    await addEvent(env, row.id, "escalated", alert.source, `${alert.title}${text ? `\n${redact(text)}` : ""}`, eventData(msg?.id ?? null, ctx));
  } else if (row.alert_count <= MAX_REPEAT_EVENTS) {
    await addEvent(env, row.id, "repeat", alert.source, `${alert.title}${text ? `\n${redact(text)}` : ""}`, eventData(null, ctx));
  }
  await notifyIncident(env, ch.id, row.id);
  return true;
}

// ---------- Reading ----------

export interface IncidentSummary {
  id: string;
  channelId: string;
  title: string;
  severity: "critical" | "warning";
  status: IncidentStatus;
  source: { type: string; name: string; id: string | null };
  key: string | null;
  messageId: string | null;
  alertCount: number;
  openedAt: number;
  lastAlertAt: number;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
  resolvedAt: number | null;
  resolvedBy: string | null;
  triage: string | null;
}

export function summarize(r: IncidentRow): IncidentSummary {
  return {
    id: r.id,
    channelId: r.channel_id,
    title: r.title,
    severity: r.severity,
    status: r.status,
    source: { type: r.source_type, name: r.source_name, id: r.source_ref },
    key: sentKey(r.group_key),
    messageId: r.message_id,
    alertCount: r.alert_count,
    openedAt: r.opened_at,
    lastAlertAt: r.last_alert_at,
    acknowledgedAt: r.acked_at,
    acknowledgedBy: r.acked_by,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    triage: r.triage_state,
  };
}

export async function getIncident(env: Env, id: string): Promise<IncidentRow | null> {
  return env.DB.prepare(`SELECT * FROM incidents WHERE id = ?`).bind(id).first<IncidentRow>();
}

/** Incidents in these channels, newest first. status: "open" means open or acknowledged. */
export async function listIncidents(
  env: Env,
  channelIds: string[],
  opts: { status?: "open" | "resolved" | "all"; limit?: number } = {},
): Promise<IncidentSummary[]> {
  if (!channelIds.length) return [];
  const status = opts.status ?? "open";
  const where = status === "open" ? `AND status != 'resolved'` : status === "resolved" ? `AND status = 'resolved'` : "";
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 200);
  const { results } = await env.DB.prepare(
    `SELECT * FROM incidents WHERE channel_id IN (SELECT value FROM json_each(?)) ${where} ORDER BY opened_at DESC LIMIT ?`,
  )
    .bind(JSON.stringify(channelIds), limit)
    .all<IncidentRow>();
  return results.map(summarize);
}

export interface IncidentEvent {
  at: number;
  type: string;
  actor: string | null;
  text: string | null;
  data: Record<string, unknown> | null;
}

export async function incidentEvents(env: Env, id: string): Promise<IncidentEvent[]> {
  const { results } = await env.DB.prepare(
    `SELECT at, type, actor, text, data FROM incident_events WHERE incident_id = ? ORDER BY id LIMIT 500`,
  )
    .bind(id)
    .all<{ at: number; type: string; actor: string | null; text: string | null; data: string | null }>();
  return results.map((e) => ({ ...e, data: e.data ? (JSON.parse(e.data) as Record<string, unknown>) : null }));
}

/** The incident with its whole timeline. Everything in it was redacted when it was stored. */
export async function incidentDetail(env: Env, r: IncidentRow) {
  const ch = await env.DB.prepare(`SELECT name FROM channels WHERE id = ?`).bind(r.channel_id).first<{ name: string }>();
  return { ...summarize(r), channel: ch?.name ?? null, timeline: await incidentEvents(env, r.id) };
}

// ---------- Acting ----------

/** Tells the channel's open clients that an incident changed, so cards update without a reload. */
async function notifyIncident(env: Env, channelId: string, incidentId: string): Promise<void> {
  const r = await getIncident(env, incidentId);
  if (!r) return;
  await env.CHANNEL.get(env.CHANNEL.idFromName(channelId))
    .fetch("https://channel/incident", { method: "POST", body: JSON.stringify(summarize(r)) })
    .catch(() => {});
}

/** Stops every reminder for this incident and marks their messages as handled. */
async function closeReminders(env: Env, r: IncidentRow, by: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE incident_id = ? AND acked_at IS NULL RETURNING message_id`,
  )
    .bind(by, Date.now(), r.id)
    .all<{ message_id: string }>();
  const ids = new Set(results.map((x) => x.message_id));
  if (r.message_id) ids.add(r.message_id);
  await env.CHANNEL.get(env.CHANNEL.idFromName(r.channel_id))
    .fetch("https://channel/close-acks", { method: "POST", body: JSON.stringify({ messageIds: [...ids], by }) })
    .catch(() => {});
}

/**
 * Called by the channel when someone acknowledges an alert message: the incident is acknowledged
 * and its other reminders stop.
 */
export async function incidentAcknowledged(env: Env, incidentId: string, by: string): Promise<void> {
  const r = await env.DB.prepare(
    `UPDATE incidents SET status = 'acknowledged', acked_at = ?, acked_by = ? WHERE id = ? AND status = 'open' RETURNING *`,
  )
    .bind(Date.now(), by, incidentId)
    .first<IncidentRow>();
  if (!r) return;
  await addEvent(env, r.id, "ack", by, null);
  await env.DB.prepare(`UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE incident_id = ? AND acked_at IS NULL`)
    .bind(by, Date.now(), r.id)
    .run();
  await notifyIncident(env, r.channel_id, r.id);
}

export async function acknowledgeIncident(env: Env, r: IncidentRow, by: string): Promise<{ incident: IncidentSummary; alreadyAcknowledged: boolean }> {
  if (r.status === "resolved") throw new IncidentError(409, "This incident is already resolved");
  if (r.status === "acknowledged") return { incident: summarize(r), alreadyAcknowledged: true };
  await incidentAcknowledged(env, r.id, by);
  await closeReminders(env, r, by);
  return { incident: summarize((await getIncident(env, r.id))!), alreadyAcknowledged: false };
}

/** A person's or agent's actor identity for posting into the channel. */
export interface Actor {
  name: string; // shown in the timeline
  userId: string; // channel author id: a person's id, or bot:agent:<token id>
  isAgent: boolean;
}

export async function postIncidentUpdate(env: Env, r: IncidentRow, actor: Actor, text: string): Promise<IncidentSummary> {
  const clean = text.trim().slice(0, MAX_TEXT);
  if (!clean) throw new IncidentError(400, "The update is empty");
  const ch = await channelRow(env, r.channel_id);
  if (!ch) throw new IncidentError(404, "The incident's channel no longer exists");
  await addEvent(env, r.id, "update", actor.name, clean);
  if (actor.isAgent) {
    // An info alert from the agent: it shows in the channel and is pushed to everyone in it.
    await postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, clean, {
      severity: "info",
      title: `Update: ${r.title}`.slice(0, 200),
      source: actor.name,
      incidentId: r.id,
    });
  } else {
    await postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, `**Update on ${r.title}:** ${clean}`);
  }
  return summarize(r);
}

export async function resolveIncident(env: Env, r: IncidentRow, actor: Actor, note: string): Promise<IncidentSummary> {
  if (r.status === "resolved") throw new IncidentError(409, "This incident is already resolved");
  const by = actor.name;
  const updated = await env.DB.prepare(
    `UPDATE incidents SET status = 'resolved', resolved_at = ?, resolved_by = ? WHERE id = ? AND status != 'resolved' RETURNING *`,
  )
    .bind(Date.now(), by, r.id)
    .first<IncidentRow>();
  if (!updated) throw new IncidentError(409, "This incident is already resolved");
  const clean = note.trim().slice(0, MAX_TEXT);
  await addEvent(env, r.id, "resolve", by, clean || null);
  await closeReminders(env, updated, `resolved by ${by}`);
  const ch = await channelRow(env, r.channel_id);
  if (ch) {
    if (actor.isAgent) {
      await postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, clean, {
        severity: "resolved",
        title: `Resolved: ${r.title}`.slice(0, 200),
        source: actor.name,
        incidentId: r.id,
      });
    } else {
      await postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, `**Resolved ${r.title}**${clean ? `: ${clean}` : ""}`);
    }
  }
  await notifyIncident(env, r.channel_id, r.id);
  return summarize(updated);
}

/** Severity helper for clients and briefs. */
export function isIncidentSeverity(s: Severity): s is "critical" | "warning" {
  return s === "critical" || s === "warning";
}
