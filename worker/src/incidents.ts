import { MAX_REMINDERS, alertTiming } from "./alert-timing";
import { channelStub } from "./channel-storage";
import { cut, redact, redactPayload, redactValue } from "./redact";
import type { AlertInfo, ChatMessage, Env, Severity } from "./types";

/**
 * Incidents. A critical or warning alert opens one; repeats of the same alert (same channel, source
 * and key) fold into it instead of posting again, so an error storm is one incident and one push.
 * A webhook alert without a key is grouped by its title (see groupKeyFor). A RESOLVED alert closes it, using the same matching rule as auto-resolve always has: with a key,
 * the incidents with that key; without one, every open incident from that source.
 *
 * Repeats notify again when they arrive after a quiet period, or when a critical incident nobody
 * acknowledged keeps firing after its reminders ended (alert-timing.ts).
 *
 * The latest alert message is the incident's card in the channel. Reminders (pending_alerts) still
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
  notified_at: number | null;
  notify: "opened" | "escalated" | "recurred" | "still_firing" | null; // a message is due
  notify_severity: "critical" | "warning" | null;
  notify_id: string | null;
  claimed_until: number | null;
}

/** Extra context stored with an alert: the sender's raw payload and, for monitors, the check result. */
export interface AlertContext {
  payload?: string;
  evidence?: Record<string, unknown>;
  /** Called before the alert posts an info message or opens an incident; throws to refuse it. Repeats don't call it. */
  beforeNew?: () => Promise<void>;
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

/** The alert didn't reach the channel. The sender gets a 503, so it can send it again. */
export class AlertDeliveryError extends Error {
  constructor() {
    super("The alert couldn't be posted. Send it again.");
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

/**
 * Posts a message into a channel through its Durable Object (stored, broadcast and pushed). Throws if
 * it couldn't. With opts.id, the message is the caller's to retry: posting the same id again never
 * adds a second message, and it only succeeds once its reminder and its push are queued too.
 */
export async function postToChannel(
  env: Env,
  ch: ChannelRow,
  author: { userId: string; userName: string },
  text: string,
  alert: AlertInfo | null = null,
  opts: { id?: string; remind?: boolean } = {},
): Promise<ChatMessage> {
  const stub = await channelStub(env, ch.id);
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
    body: JSON.stringify({ text, alert, ...opts }),
  });
  if (!res.ok) throw new Error(`The channel answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return ((await res.json()) as { message: ChatMessage }).message;
}

function eventStatement(env: Env, incidentId: string, type: string, actor: string | null, text: string | null, data?: unknown) {
  return env.DB.prepare(`INSERT INTO incident_events (incident_id, at, type, actor, text, data) VALUES (?, ?, ?, ?, ?, ?)`).bind(
    incidentId,
    Date.now(),
    type,
    actor,
    text ? text.slice(0, MAX_TEXT) : null,
    data === undefined ? null : JSON.stringify(data),
  );
}

async function addEvent(...args: Parameters<typeof eventStatement>) {
  await eventStatement(...args).run();
}

function eventData(messageId: string | null, ctx: AlertContext) {
  return {
    messageId,
    payload: ctx.payload ? redactPayload(ctx.payload) : undefined,
    evidence: ctx.evidence ? redactValue(ctx.evidence) : undefined,
  };
}

const eventText = (alert: AlertInfo, text: string) => redact(cut(text ? `${alert.title}\n${text}` : alert.title, 2 * MAX_TEXT));

/** Called after an incident opens (set by the AI triage milestone; a no-op until then). */
export type OnIncidentOpened = (env: Env, incident: IncidentRow) => Promise<void>;
let onOpened: OnIncidentOpened | null = null;
export function setOnIncidentOpened(fn: OnIncidentOpened) {
  onOpened = fn;
}

/**
 * Handles an alert from a webhook, monitor or heartbeat: opens, folds into, or resolves an incident,
 * and posts the alert message when one is needed. Returns false if the channel doesn't exist. Throws
 * if a message that was needed couldn't be posted: the caller must report that or try again.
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
    await ctx.beforeNew?.();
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
    // The message goes last: if it fails, a retry finds nothing left to close and just posts it.
    for (const { id } of closed) {
      await addEvent(env, id, "resolve", alert.source, eventText(alert, text), eventData(null, ctx));
      const r = await getIncident(env, id);
      if (r) await closeReminders(env, r, "resolved automatically");
      await notifyIncident(env, ch.id, id);
    }
    await postToChannel(env, ch, author, text, { ...alert, incidentId: closed[0]?.id ?? null }).catch((err) => {
      console.error("Posting a RESOLVED alert failed", err);
      throw new AlertDeliveryError();
    });
    return true;
  }

  if (ctx.beforeNew) {
    const known = await env.DB.prepare(`SELECT 1 FROM incidents WHERE channel_id = ? AND source_id = ? AND group_key = ? AND status != 'resolved'`)
      .bind(ch.id, author.userId, groupKey)
      .first();
    if (!known) await ctx.beforeNew();
  }

  // Critical or warning: open a new incident or fold into the open one, and decide whether this alert
  // makes a message due, all in one statement: the values it compares are the ones from before this
  // alert, so when several arrive at once only one of them finds that it does. A message stays due
  // until it's posted. If a critical alert arrives while a warning's message is due (perhaps being
  // posted right now), it makes a new one due.
  const { quietMs, renotifyMs } = alertTiming(env);
  const notifyId = crypto.randomUUID();
  const escalates = `(severity = 'warning' AND excluded.severity = 'critical')`;
  const recurs = `(excluded.last_alert_at - last_alert_at >= ${quietMs})`;
  const stillFiring = `(severity = 'critical' AND status = 'open' AND excluded.last_alert_at - COALESCE(notified_at, opened_at) >= ${renotifyMs}
    AND NOT EXISTS (SELECT 1 FROM pending_alerts p WHERE p.incident_id = incidents.id AND p.acked_at IS NULL
                    AND (p.repeats < ${MAX_REMINDERS} OR excluded.last_alert_at - p.last_notified < ${renotifyMs})))`;
  const worse = `(${escalates} OR (notify_severity = 'warning' AND excluded.severity = 'critical'))`;
  const unposted = `(notify IS NULL AND message_id IS NULL)`; // left by a version that lost failed posts
  const due = `(${worse} OR (notify IS NULL AND (message_id IS NULL OR ${recurs} OR ${stillFiring})))`;
  const reopens = `(${escalates} OR (notify IS NULL AND ${recurs}))`;
  const row = await env.DB.prepare(
    `INSERT INTO incidents (id, workspace_id, channel_id, source_id, source_type, source_ref, source_name, group_key, title, severity,
                            opened_at, last_alert_at, notify, notify_severity, notify_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'opened', ?, ?)
     ON CONFLICT(channel_id, source_id, group_key) WHERE status != 'resolved'
     DO UPDATE SET
       alert_count = alert_count + 1,
       last_alert_at = MAX(last_alert_at, excluded.last_alert_at),
       notify = CASE WHEN ${escalates} THEN 'escalated' WHEN notify IS NOT NULL THEN notify WHEN ${unposted} THEN 'opened'
                     WHEN ${recurs} THEN 'recurred' WHEN ${stillFiring} THEN 'still_firing' END,
       notify_severity = CASE WHEN ${unposted} AND severity = 'critical' THEN 'critical' WHEN ${due} THEN excluded.notify_severity ELSE notify_severity END,
       notify_id = CASE WHEN ${due} THEN excluded.notify_id ELSE notify_id END,
       severity = CASE WHEN ${escalates} THEN 'critical' ELSE severity END,
       status = CASE WHEN ${reopens} THEN 'open' ELSE status END,
       acked_at = CASE WHEN ${reopens} THEN NULL ELSE acked_at END,
       acked_by = CASE WHEN ${reopens} THEN NULL ELSE acked_by END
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
      alert.severity,
      notifyId,
    )
    .first<IncidentRow>();
  if (!row) return false;

  const posted = row.notify ? await postDue(env, ch, author, row.id, alert, text, ctx) : false;
  if (!posted && row.alert_count <= MAX_REPEAT_EVENTS) {
    await addEvent(env, row.id, "repeat", alert.source, eventText(alert, text), eventData(null, ctx));
  }
  if (row.alert_count > 1) await notifyIncident(env, ch.id, row.id);
  return true;
}

const CLAIM_MS = 30_000;
const WAIT_FOR_OTHER_MS = 10_000;

/**
 * Posts the message an incident is due, and records why in its timeline. When several alerts arrive
 * together one of them claims the message and the others wait for it, so an alert is only reported as
 * delivered once its message is in the channel. If the claimant fails, a waiting one takes over; if
 * none is waiting, the message stays due and the incident's next alert posts it. Throws
 * AlertDeliveryError if it couldn't be posted; returns false if another request posted it.
 */
async function postDue(
  env: Env,
  ch: ChannelRow,
  author: { userId: string; userName: string },
  incidentId: string,
  alert: AlertInfo,
  text: string,
  ctx: AlertContext,
): Promise<boolean> {
  const giveUp = Date.now() + WAIT_FOR_OTHER_MS;
  for (;;) {
    const now = Date.now();
    const row = await env.DB.prepare(
      `UPDATE incidents SET claimed_until = ?1 WHERE id = ?2 AND notify IS NOT NULL AND status != 'resolved'
         AND (claimed_until IS NULL OR claimed_until < ?3) RETURNING *`,
    )
      .bind(now + CLAIM_MS, incidentId, now)
      .first<IncidentRow>();
    if (row) {
      try {
        await postClaimed(env, ch, author, row, alert, text, ctx);
        return true;
      } catch (err) {
        console.error("Posting an alert failed", err);
        await env.DB.prepare(`UPDATE incidents SET claimed_until = NULL WHERE id = ? AND claimed_until = ?`)
          .bind(incidentId, row.claimed_until)
          .run()
          .catch(() => {}); // it runs out by itself
        throw new AlertDeliveryError();
      }
    }
    const current = await getIncident(env, incidentId);
    if (!current?.notify || current.status === "resolved") return false;
    if (Date.now() > giveUp) throw new AlertDeliveryError();
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function postClaimed(
  env: Env,
  ch: ChannelRow,
  author: { userId: string; userName: string },
  row: IncidentRow,
  alert: AlertInfo,
  text: string,
  ctx: AlertContext,
): Promise<void> {
  // Whatever became due since, an incident with no message yet is only opening now, and one that has
  // a message isn't.
  const kind = !row.message_id ? "opened" : row.notify === "opened" ? "escalated" : row.notify!;
  const why =
    kind === "recurred"
      ? `This is back: it was quiet for a while and is firing again (${row.alert_count} alerts so far).`
      : kind === "still_firing"
        ? `Still firing, and nobody has acknowledged it (${row.alert_count} alerts so far).`
        : "";
  const severity = row.notify_severity ?? alert.severity;
  // The id was chosen when the message became due, so posting it again after a lost answer finds the
  // message that's already there instead of adding another.
  const msg = await postToChannel(
    env,
    ch,
    author,
    [why, text].filter(Boolean).join("\n\n"),
    { ...alert, severity, incidentId: row.id },
    { id: row.notify_id!, remind: kind !== "still_firing" },
  );
  const [done] = await env.DB.batch<IncidentRow>([
    // Something more severe may have become due while this was being posted; that stays due.
    env.DB.prepare(
      `UPDATE incidents SET message_id = ?1, notified_at = ?2, claimed_until = NULL,
         notify = CASE WHEN notify_id = ?1 THEN NULL ELSE notify END,
         notify_severity = CASE WHEN notify_id = ?1 THEN NULL ELSE notify_severity END,
         notify_id = CASE WHEN notify_id = ?1 THEN NULL ELSE notify_id END
       WHERE id = ?3 RETURNING *`,
    ).bind(msg.id, Date.now(), row.id),
    eventStatement(env, row.id, kind === "opened" ? "alert" : kind, alert.source, eventText(alert, text), eventData(msg.id, ctx)),
    // The new message has reminders of its own, so an older one's stop.
    env.DB.prepare(
      `UPDATE pending_alerts SET acked_by = 'replaced by a newer message', acked_at = ?1
       WHERE incident_id = ?2 AND message_id != ?3 AND acked_at IS NULL AND ?4`,
    ).bind(Date.now(), row.id, msg.id, kind === "still_firing" ? 0 : 1),
  ]);
  const incident = done.results[0];
  // Resolved while the message was on its way: don't keep reminding people about it.
  if (incident?.status === "resolved") await closeReminders(env, incident, incident.resolved_by ?? "resolved automatically");
  if (kind === "opened" && incident && onOpened) {
    await onOpened(env, incident).catch((err) => console.error("onIncidentOpened failed", err));
  }
}

/**
 * Runs every minute from the cron trigger. A webhook that never says "resolved" would leave its
 * incidents open forever, so those with no alert for a day are resolved. Monitors and heartbeats
 * report their own recovery, so theirs stay open until it happens.
 */
export async function autoResolveIncidents(env: Env, now = Date.now()): Promise<void> {
  const { autoResolveMs } = alertTiming(env);
  if (!autoResolveMs) return;
  const { results } = await env.DB.prepare(
    `UPDATE incidents SET status = 'resolved', resolved_at = ?1, resolved_by = 'resolved automatically'
     WHERE status != 'resolved' AND last_alert_at <= ?2 AND id IN (
       SELECT id FROM incidents
       WHERE status != 'resolved' AND source_type = 'webhook' AND last_alert_at <= ?2 AND notify IS NULL
       ORDER BY last_alert_at LIMIT 50
     )
     RETURNING *`,
  )
    .bind(now, now - autoResolveMs)
    .all<IncidentRow>();
  const hours = autoResolveMs / 3600_000;
  for (const r of results) {
    await addEvent(env, r.id, "resolve", "TeamChat", `Resolved automatically: no alerts for ${hours} hour${hours === 1 ? "" : "s"}.`, { automatic: true });
    await closeReminders(env, r, "resolved automatically");
    await notifyIncident(env, r.channel_id, r.id);
  }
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
  await (await channelStub(env, channelId))
    .fetch("https://channel/incident", { method: "POST", body: JSON.stringify(summarize(r)) })
    .catch(() => {});
}

/** Every alert message of this incident (its first one, escalations, recurrences). */
async function incidentMessages(env: Env, r: IncidentRow): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT message_id AS id FROM pending_alerts WHERE incident_id = ?1
     UNION SELECT json_extract(data, '$.messageId') FROM incident_events
           WHERE incident_id = ?1 AND type IN ('alert', 'escalated', 'recurred', 'still_firing')`,
  )
    .bind(r.id)
    .all<{ id: string | null }>();
  return [...new Set([r.message_id, ...results.map((x) => x.id)])].filter((id): id is string => !!id);
}

/** Stops every reminder for this incident and marks their messages as handled. */
async function closeReminders(env: Env, r: IncidentRow, by: string): Promise<void> {
  await env.DB.prepare(`UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE incident_id = ? AND acked_at IS NULL`)
    .bind(by, Date.now(), r.id)
    .run();
  await (await channelStub(env, r.channel_id))
    .fetch("https://channel/close-acks", { method: "POST", body: JSON.stringify({ messageIds: await incidentMessages(env, r), by }) })
    .catch(() => {});
}

/**
 * Called by the channel when someone acknowledges an alert message: the incident is acknowledged
 * and its other reminders stop. Returns its messages, for the channel to mark.
 */
export async function incidentAcknowledged(env: Env, incidentId: string, by: string): Promise<string[]> {
  const r = await env.DB.prepare(
    `UPDATE incidents SET status = 'acknowledged', acked_at = ?, acked_by = ? WHERE id = ? AND status = 'open' RETURNING *`,
  )
    .bind(Date.now(), by, incidentId)
    .first<IncidentRow>();
  if (!r) return [];
  await addEvent(env, r.id, "ack", by, null);
  await env.DB.prepare(`UPDATE pending_alerts SET acked_by = ?, acked_at = ? WHERE incident_id = ? AND acked_at IS NULL`)
    .bind(by, Date.now(), r.id)
    .run();
  await notifyIncident(env, r.channel_id, r.id);
  return incidentMessages(env, r);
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
  await addEvent(env, r.id, "update", actor.name, clean);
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
    const post = actor.isAgent
      ? postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, clean, {
          severity: "resolved",
          title: `Resolved: ${r.title}`.slice(0, 200),
          source: actor.name,
          incidentId: r.id,
        })
      : postToChannel(env, ch, { userId: actor.userId, userName: actor.name }, `**Resolved ${r.title}**${clean ? `: ${clean}` : ""}`);
    await post.catch((err) => console.error("Posting the resolution failed", err)); // it is resolved either way
  }
  await notifyIncident(env, r.channel_id, r.id);
  return summarize(updated);
}

/** Severity helper for clients and briefs. */
export function isIncidentSeverity(s: Severity): s is "critical" | "warning" {
  return s === "critical" || s === "warning";
}
