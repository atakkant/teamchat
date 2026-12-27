import { MAX_REMINDERS, REMIND_EVERY_MS } from "./alert-timing";
import { RETRY_DELAYS_SECONDS, resultOf, send } from "./delivery";
import { deliverPhone, phoneDestinations } from "./phone";
import { runTriage } from "./triage";
import type { Env, NotifyJob, QueueJob, RetryJob, Severity } from "./types";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

interface ExpoPushMessage {
  to: string;
  title: string;
  body: string;
  sound: "default";
  data: Record<string, string>;
  channelId?: string; // Android notification channel ("messages" or "alerts")
  priority?: "default" | "normal" | "high";
  interruptionLevel?: "active" | "time-sensitive"; // iOS: time-sensitive breaks through Focus modes
  categoryId?: string; // "alert" shows the Acknowledge button on the notification
}

const SEVERITY_ICON: Record<Severity, string> = {
  critical: "🔴",
  warning: "🟠",
  info: "🔵",
  resolved: "✅",
};

/**
 * The names @mentioned in a message, lowercased. Names can contain spaces, so "@Mia Chen" and
 * "@MiaChen" both mention Mia Chen. At each @ the longest matching name wins, so "@Mia Chen" doesn't
 * also mention someone called Mia, and a name must end at a word boundary ("@Mia" isn't "@Miach").
 * The web and mobile renderers highlight mentions with the same rule.
 */
export function mentionedNames(text: string, names: string[]): Set<string> {
  const variants = names
    .flatMap((n) => {
      const lower = n.toLowerCase();
      return [lower, lower.replace(/\s+/g, "")].map((v) => ({ v, name: lower }));
    })
    .filter((x) => x.v)
    .sort((a, b) => b.v.length - a.v.length);
  const lower = text.toLowerCase();
  const found = new Set<string>();
  for (const m of lower.matchAll(/(^|[\s(])@/g)) {
    const start = m.index! + m[0].length;
    const hit = variants.find(({ v }) => lower.startsWith(v, start) && !/[\p{L}\p{N}_]/u.test(lower[start + v.length] ?? ""));
    if (hit) found.add(hit.name);
  }
  return found;
}

/**
 * Decides who gets a push for a message:
 *  - Alerts (from webhooks and monitors): every member, in any channel.
 *  - Alert channels (notify = 'all'): every member, for every message.
 *  - DMs: the other person.
 *  - Other channels: people @mentioned by name, or everyone on @channel / @here.
 * The author is always skipped. People with the channel open right now are skipped too,
 * except for alerts: those always reach the phone, even if the web app is open on a desk.
 */
async function recipientsFor(env: Env, job: NotifyJob): Promise<string[]> {
  const [{ results: members }, channel] = await Promise.all([
    env.DB.prepare(`SELECT u.id, u.name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ?`)
      .bind(job.channelId)
      .all<{ id: string; name: string }>(),
    env.DB.prepare(`SELECT notify FROM channels WHERE id = ?`).bind(job.channelId).first<{ notify: string }>(),
  ]);

  const isAlert = !!job.message.alert;
  const notifyAll = channel?.notify === "all";
  const text = job.message.text.toLowerCase();
  const everyone = /(^|\s)@(channel|here|everyone)\b/.test(text);
  const mentioned = mentionedNames(job.message.text, members.map((m) => m.name));
  const skip = new Set([job.message.userId, ...(isAlert ? [] : job.onlineUserIds)]);

  return members
    .filter((m) => !skip.has(m.id))
    .filter((m) => {
      if (isAlert || notifyAll || job.channelKind === "dm" || everyone) return true;
      return mentioned.has(m.name.toLowerCase());
    })
    .map((m) => m.id);
}

/**
 * Push tokens of these people whose session is still signed in. D1 allows 100 bound parameters per
 * query, so a big channel is looked up in batches (one query for everyone failed above 100 people).
 */
async function pushTokensFor(env: Env, userIds: string[]): Promise<{ token: string }[]> {
  const tokens: { token: string }[] = [];
  for (let i = 0; i < userIds.length; i += 90) {
    const ids = userIds.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT p.token FROM push_tokens p LEFT JOIN sessions s ON s.id = p.session_id
       WHERE p.user_id IN (${ids.map(() => "?").join(",")})
         AND (p.session_id IS NULL OR (s.revoked_at IS NULL AND s.expires_at > ?))`,
    )
      .bind(...ids, Date.now())
      .all<{ token: string }>();
    tokens.push(...results);
  }
  return tokens;
}

/** Sends in chunks of 100 (Expo's limit). Never throws; returns the tokens worth trying again. */
async function sendExpoPushes(env: Env, messages: ExpoPushMessage[]): Promise<string[]> {
  const again: string[] = [];
  for (let i = 0; i < messages.length; i += 100) again.push(...(await sendExpoChunk(env, messages.slice(i, i + 100))));
  return again;
}

async function sendExpoChunk(env: Env, chunk: ExpoPushMessage[]): Promise<string[]> {
  const tokens = chunk.map((m) => m.to);
  let res: Response;
  try {
    res = await send(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(chunk),
    });
  } catch (err) {
    console.error("Expo push failed", err);
    return tokens;
  }
  const result = resultOf(res.status);
  if (result !== "ok") {
    console.error("Expo push failed", res.status, (await res.text().catch(() => "")).slice(0, 500));
    return result === "temporary" ? tokens : [];
  }

  // Expo took the request; each ticket says whether it took that phone's push.
  const answer = (await res.json().catch(() => null)) as { data?: { status: "ok" | "error"; details?: { error?: string } }[] } | null;
  const failed = (answer?.data ?? []).flatMap((ticket, i) => (ticket.status === "error" && tokens[i] ? [{ token: tokens[i], ticket }] : []));
  for (const { token, ticket } of failed) console.error("Expo push error", token.slice(0, 30), JSON.stringify(ticket));
  const having = (error: string) => failed.filter((f) => f.ticket.details?.error === error).map((f) => f.token);

  // Remove tokens for uninstalled apps so we stop sending to them.
  const dead = having("DeviceNotRegistered");
  if (dead.length) {
    await env.DB.prepare(`DELETE FROM push_tokens WHERE token IN (${dead.map(() => "?").join(",")})`)
      .bind(...dead)
      .run()
      .catch((err) => console.error("Couldn't remove dead push tokens", err));
  }
  return having("MessageRateExceeded");
}

function pushFor(job: NotifyJob): Omit<ExpoPushMessage, "to"> {
  const alert = job.message.alert;
  if (alert) {
    const urgent = alert.severity === "critical" || alert.severity === "warning";
    const prefix = job.reminder ? `Reminder ${job.reminder}: ` : "";
    return {
      title: `${prefix}${SEVERITY_ICON[alert.severity]} ${alert.title}`.slice(0, 200),
      body: (job.message.text || `#${job.channelName} · ${alert.source}`).slice(0, 240),
      sound: "default",
      channelId: urgent ? "alerts" : "messages",
      priority: urgent ? "high" : "default",
      interruptionLevel: alert.severity === "critical" ? "time-sensitive" : "active",
      categoryId: urgent ? "alert" : undefined,
      data: { channelId: job.channelId, messageId: job.message.id, severity: alert.severity },
    };
  }
  return {
    title: job.channelKind === "dm" ? job.message.userName : `#${job.channelName}`,
    body: (job.channelKind === "dm"
      ? job.message.text || "Sent a file"
      : `${job.message.userName}: ${job.message.text || "sent a file"}`
    ).slice(0, 180),
    sound: "default",
    channelId: "messages",
    data: { channelId: job.channelId, messageId: job.message.id },
  };
}

/** Whether an alert that couldn't be delivered still needs to be: not once someone has the incident or it's over. */
async function stillNeeded(env: Env, job: NotifyJob): Promise<boolean> {
  const alert = job.message.alert;
  if (!alert?.incidentId || (alert.severity !== "critical" && alert.severity !== "warning")) return true;
  const incident = await env.DB.prepare(`SELECT status FROM incidents WHERE id = ?`).bind(alert.incidentId).first<{ status: string }>();
  return incident?.status === "open";
}

/**
 * Sends a notification to everyone's phones, browsers and routes, or, for a retry, to the ones that
 * couldn't be reached before. Destinations are looked up again, so a retry doesn't go to someone who
 * has left the channel or signed out. Throws only before anything is sent, so the job can be repeated.
 */
async function deliver(env: Env, job: NotifyJob, retry?: RetryJob): Promise<void> {
  if (retry && !(await stillNeeded(env, job))) return;
  const userIds = await recipientsFor(env, job);
  if (!userIds.length) return;
  const [tokens, phone] = await Promise.all([pushTokensFor(env, userIds), phoneDestinations(env, job, userIds)]);
  const only = retry && new Set(retry.only);
  const wanted = (id: string) => !only || only.has(id);

  const push = pushFor(job);
  const again = (
    await Promise.all([
      deliverPhone(env, job, { ...phone, browsers: phone.browsers.filter((b) => wanted(b.endpoint)), routes: phone.routes.filter((r) => wanted(r.id)) }, push),
      sendExpoPushes(env, tokens.filter((t) => wanted(t.token)).map((t) => ({ to: t.token, ...push }))),
    ])
  ).flat();
  if (again.length) await retryLater(env, job, again, (retry?.attempt ?? 0) + 1);
}

/** Queues the destinations that failed for another try. Never throws: that would send to all the others again. */
async function retryLater(env: Env, job: NotifyJob, only: string[], attempt: number): Promise<void> {
  const delaySeconds = RETRY_DELAYS_SECONDS[attempt - 1];
  if (!delaySeconds) {
    console.error(`Gave up on ${only.length} destination(s) of message ${job.message.id}`);
    return;
  }
  for (let i = 0; i < only.length; i += 100) {
    const body: RetryJob = { kind: "retry", job, only: only.slice(i, i + 100), attempt };
    for (let tries = 1; ; tries++) {
      try {
        await env.NOTIFY_QUEUE.send(body, { delaySeconds });
        break;
      } catch (err) {
        console.error("Couldn't queue a retry", err);
        if (tries === 3) break;
        await new Promise((r) => setTimeout(r, 200 * tries));
      }
    }
  }
}

export async function handleNotifyBatch(batch: MessageBatch<QueueJob>, env: Env): Promise<void> {
  // New notifications first: a retry may wait for a service that's down, and a triage for the AI.
  const rank = (j: QueueJob) => (j.kind === "triage" ? 2 : j.kind === "retry" ? 1 : 0);
  for (const msg of [...batch.messages].sort((a, b) => rank(a.body) - rank(b.body))) {
    const body = msg.body;
    if (body.kind === "triage") {
      await runTriage(env, body.incidentId); // never throws; a failed triage isn't retried
      msg.ack();
      continue;
    }
    try {
      await (body.kind === "retry" ? deliver(env, body.job, body) : deliver(env, body));
      msg.ack();
    } catch (err) {
      console.error("Notification failed, will retry", err);
      msg.retry({ delaySeconds: RETRY_DELAYS_SECONDS[Math.min(msg.attempts, RETRY_DELAYS_SECONDS.length) - 1] });
    }
  }
}

/**
 * Runs every minute: critical alerts nobody has acknowledged get pushed again every 5 minutes,
 * up to MAX_REMINDERS times. Acknowledging (or a RESOLVED alert from the same source) stops it.
 */
export async function runReminders(env: Env, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT p.message_id, p.channel_id, p.source_id, p.alert_key, p.title, p.text, p.source_name, p.created_at, p.repeats, p.incident_id,
            c.name AS channel_name, c.kind AS channel_kind
     FROM (
       SELECT p.*, ROW_NUMBER() OVER (PARTITION BY c.workspace_id ORDER BY p.created_at) AS turn
       FROM pending_alerts p JOIN channels c ON c.id = p.channel_id
       WHERE p.acked_at IS NULL AND p.last_notified <= ? AND p.repeats < ?
     ) p JOIN channels c ON c.id = p.channel_id
     ORDER BY p.turn, p.created_at LIMIT 50`,
  )
    .bind(now - REMIND_EVERY_MS, MAX_REMINDERS)
    .all<{
      message_id: string;
      channel_id: string;
      source_id: string;
      alert_key: string | null;
      title: string;
      text: string;
      source_name: string;
      created_at: number;
      repeats: number;
      incident_id: string | null;
      channel_name: string;
      channel_kind: NotifyJob["channelKind"];
    }>();

  for (const p of results) {
    const reminder = p.repeats + 1;
    const job: NotifyJob = {
      channelId: p.channel_id,
      channelName: p.channel_name,
      channelKind: p.channel_kind,
      onlineUserIds: [],
      reminder,
      message: {
        id: p.message_id, // same id, so acknowledging from the reminder acks the original alert
        channelId: p.channel_id,
        userId: p.source_id,
        userName: p.source_name,
        text: `Not acknowledged yet. ${p.text}`.trim(),
        attachment: null,
        alert: { severity: "critical", title: p.title, source: p.source_name, key: p.alert_key, incidentId: p.incident_id },
        createdAt: p.created_at,
      },
    };
    try {
      // Counted after it's queued: if that fails, the next run sends it.
      await env.NOTIFY_QUEUE.send(job);
      await env.DB.prepare(`UPDATE pending_alerts SET repeats = ?, last_notified = ? WHERE message_id = ? AND acked_at IS NULL`)
        .bind(reminder, now, p.message_id)
        .run();
    } catch (err) {
      console.error("Reminder failed, will try again", err);
    }
  }
}
