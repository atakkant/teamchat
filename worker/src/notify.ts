import { MAX_REMINDERS, REMIND_EVERY_MS } from "./alert-timing";
import { deliverPhone } from "./phone";
import { runTriage } from "./triage";
import type { Env, NotifyJob, Severity, TriageQueueJob } from "./types";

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

/**
 * Sends in chunks of 100 (Expo's limit). Throws, so the job is retried, only if nothing was sent:
 * retrying after a partial failure would push the same message twice to the people already reached.
 */
async function sendExpoPushes(env: Env, messages: ExpoPushMessage[]): Promise<void> {
  let sent = 0;
  let lastError: unknown = null;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    try {
      await sendExpoChunk(env, chunk);
      sent++;
    } catch (err) {
      lastError = err;
      console.error("Expo push chunk failed", err);
    }
  }
  if (!sent && lastError) throw lastError;
}

async function sendExpoChunk(env: Env, chunk: ExpoPushMessage[]): Promise<void> {
  const res = await fetch(EXPO_PUSH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(chunk),
  });
  if (!res.ok) throw new Error(`Expo push failed: ${res.status} ${await res.text()}`);

  // Remove tokens for uninstalled apps so we stop sending to them.
  const { data } = (await res.json()) as {
    data: { status: "ok" | "error"; details?: { error?: string } }[];
  };
  data.forEach((ticket, idx) => {
    if (ticket.status === "error") console.error("Expo push error", chunk[idx].to.slice(0, 30), JSON.stringify(ticket));
  });
  const dead = data
    .map((ticket, idx) => (ticket.details?.error === "DeviceNotRegistered" ? chunk[idx].to : null))
    .filter((t): t is string => t !== null);
  if (dead.length) {
    await env.DB.prepare(`DELETE FROM push_tokens WHERE token IN (${dead.map(() => "?").join(",")})`)
      .bind(...dead)
      .run();
  }
}

export async function handleNotifyBatch(batch: MessageBatch<NotifyJob | TriageQueueJob>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    if (msg.body.kind === "triage") {
      await runTriage(env, msg.body.incidentId); // never throws; a failed triage isn't retried
      msg.ack();
      continue;
    }
    const job = msg.body;
    try {
      const userIds = await recipientsFor(env, job);
      if (!userIds.length) {
        msg.ack();
        continue;
      }

      const tokens = await pushTokensFor(env, userIds);

      const alert = job.message.alert;
      let push: Omit<ExpoPushMessage, "to">;
      if (alert) {
        const urgent = alert.severity === "critical" || alert.severity === "warning";
        const prefix = job.reminder ? `Reminder ${job.reminder}: ` : "";
        push = {
          title: `${prefix}${SEVERITY_ICON[alert.severity]} ${alert.title}`.slice(0, 200),
          body: (job.message.text || `#${job.channelName} · ${alert.source}`).slice(0, 240),
          sound: "default",
          channelId: urgent ? "alerts" : "messages",
          priority: urgent ? "high" : "default",
          interruptionLevel: alert.severity === "critical" ? "time-sensitive" : "active",
          categoryId: urgent ? "alert" : undefined,
          data: { channelId: job.channelId, messageId: job.message.id, severity: alert.severity },
        };
      } else {
        push = {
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

      // Browsers (web push) and ntfy/Telegram routes: only on the first attempt, so a retried Expo
      // push doesn't send these twice.
      if (msg.attempts <= 1) await deliverPhone(env, job, userIds, push);
      await sendExpoPushes(env, tokens.map((t) => ({ to: t.token, ...push })));
      msg.ack();
    } catch (err) {
      console.error("Notification failed, will retry", err);
      msg.retry({ delaySeconds: 10 });
    }
  }
}

/**
 * Runs every minute: critical alerts nobody has acknowledged get pushed again every 5 minutes,
 * up to MAX_REMINDERS times. Acknowledging (or a RESOLVED alert from the same source) stops it.
 */
export async function runReminders(env: Env, now = Date.now()): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT p.message_id, p.channel_id, p.source_id, p.alert_key, p.title, p.text, p.source_name, p.created_at, p.repeats,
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
        alert: { severity: "critical", title: p.title, source: p.source_name, key: p.alert_key },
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
